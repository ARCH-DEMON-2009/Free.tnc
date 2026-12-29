import { Router, type Request, type Response } from "express";
import { logger } from "../lib/logger";
import { getCachedFirebaseVideoUrl, isFirebaseConfigured, isUserAuthConfigured, isServiceAccountConfigured, signInWithEmailPassword, streamFirebaseVideo } from "../lib/firebase-rest";
import { authenticateAppUser, createAppUser, findAppUser, listAppUsers } from "../lib/app-user-store";
import { getStats as getBotStats } from "../lib/user-store";
import { invalidateAdminDirectoryCache, listAdminDirectoryUsers } from "../lib/admin-directory";
import { TncApiError, TncLoginRequiredError, getSharedTncSessionStatus, loginSharedTncStudent, resetTncDeviceAndLogin, tncOptionalAuthRequest, tncProtectedRequest, tncPublicRequest } from "../lib/tnc-session";
import { getCourseCatalog } from "../lib/course-catalog";
import { requireBatchAccess, getBatchAccessForRequest } from "./site-access";
import { requireContentAccess } from "../lib/access-control";

const router = Router();

const CRM_BASE = (process.env.CRM_BASE_URL ?? "https://crm.tncnursing.in").replace(/\/+$/, "");
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";
const PROMO_EXPIRES_DAYS = 30;

function requireAdmin(req: Request, res: Response): boolean {
  const token = req.header("x-admin-token") ?? req.query.adminToken;
  if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

function sendTncLoginRequired(res: Response, error: unknown): boolean {
  if (!(error instanceof TncLoginRequiredError)) return false;
  res.status(428).json({
    error: error.reason === "expired" ? "TNC session expired" : "TNC login required",
    code: "TNC_LOGIN_REQUIRED",
    reason: error.reason,
  });
  return true;
}

if (!ADMIN_PASSWORD) {
  console.warn("[proxy] ADMIN_PASSWORD env var not set — admin login disabled");
}
if (!ADMIN_TOKEN) {
  console.warn("[proxy] ADMIN_TOKEN env var not set — admin actions disabled");
}

let promoState = {
  enabled: true,
  expiresAt: new Date(Date.now() + PROMO_EXPIRES_DAYS * 24 * 60 * 60 * 1000).toISOString() as string | null,
};

async function crmQuery(payload: object): Promise<unknown> {
  const resp = await fetch(`${CRM_BASE}/common/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ payload: JSON.stringify(payload) }),
  });
  if (!resp.ok) throw new Error(`CRM error ${resp.status}`);
  return resp.json();
}

function buildMediaUrl(path: string | undefined | null): string | null {
  if (!path) return null;
  const normalized = path.replace(/\\\//g, "/").trim();
  if (/^https?:\/\//i.test(normalized)) return normalized;
  return `${CRM_BASE}/${normalized.replace(/^\/+/, "")}`;
}

function unwrapJson(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return unwrapJson(JSON.parse(trimmed));
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(unwrapJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrapJson(item)]));
  }
  return value;
}

function recordJson(value: unknown): Record<string, unknown> {
  const unwrapped = unwrapJson(value);
  return unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)
    ? unwrapped as Record<string, unknown>
    : {};
}

function tncRows(value: unknown): Record<string, unknown>[] {
  const unwrapped = unwrapJson(value);
  if (Array.isArray(unwrapped)) {
    return unwrapped.filter((row): row is Record<string, unknown> =>
      Boolean(row) && typeof row === "object" && !Array.isArray(row),
    );
  }
  if (!unwrapped || typeof unwrapped !== "object") return [];
  const response = unwrapped as Record<string, unknown>;
  for (const key of ["data", "rows", "records", "result", "items"]) {
    const rows = tncRows(response[key]);
    if (rows.length) return rows;
  }
  return [];
}

function loadPdfCandidates(json: Record<string, unknown>): string[] {
  const roots = [
    { value: recordJson(json._de)._no, pdfField: true },
    { value: json._no, pdfField: true },
    { value: json._no_ur, pdfField: true },
    { value: json.notes, pdfField: true },
    { value: json._pd, pdfField: true },
    { value: json._pd_ur, pdfField: true },
    { value: json.pdf, pdfField: true },
    { value: json.pdf_url, pdfField: true },
    { value: json._pdf_url, pdfField: true },
    { value: json._no_url, pdfField: true },
    { value: json.note_url, pdfField: true },
    { value: json.document_url, pdfField: true },
    { value: json.file_url, pdfField: true },
    { value: json._no_path, pdfField: true },
    { value: json._no_file, pdfField: true },
    { value: json._no_src, pdfField: true },
    { value: json._at, pdfField: false },
    { value: json.attachment, pdfField: false },
  ];
  const candidates: string[] = [];
  const visit = (value: unknown, pdfField: boolean): void => {
    const unwrapped = unwrapJson(value);
    if (Array.isArray(unwrapped)) {
      for (const item of unwrapped) visit(item, pdfField);
      return;
    }
    if (unwrapped && typeof unwrapped === "object") {
      for (const [key, item] of Object.entries(unwrapped)) {
        if (/^(url|uri|path|file|src|href|link|pdf_url|file_url|document_url|note_url|_url|_no_url)$/i.test(key)) visit(item, pdfField);
      }
      return;
    }
    if (typeof unwrapped !== "string") return;
    for (const part of unwrapped.split(",")) {
      const candidate = part.trim().replace(/\\\//g, "/");
      if (isPdfCandidate(candidate, pdfField)) candidates.push(candidate);
    }
  };
  for (const root of roots) visit(root.value, root.pdfField);
  return [...new Set(candidates)];
}

function pdfProxyUrl(candidate: string, courseId?: string | null): string {
  const resolved = new URL(candidate.replace(/\\\//g, "/"), `${CRM_BASE}/`);
  const courseParam = courseId ? `&courseId=${encodeURIComponent(courseId)}` : "";
  if (resolved.hostname === new URL(CRM_BASE).hostname && !resolved.search) {
    const rawPath = resolved.pathname.replace(/^\/+/, "");
    const path = rawPath.startsWith("uploads/") ? rawPath : `uploads/${rawPath}`;
    return `/api/pdf?path=${encodeURIComponent(path)}${courseParam}`;
  }
  return `/api/pdf?url=${encodeURIComponent(resolved.toString())}${courseParam}`;
}

const allowedPdfCache = new Map<string, { paths: Set<string>; cachedAt: number }>();
const ALLOWED_PDF_CACHE_MS = 10 * 60 * 1000;

async function getAllowedPdfPaths(req: Request): Promise<Set<string>> {
  const identity = req.res?.locals?.siteIdentity as { id?: string } | undefined;
  const cacheKey = identity?.id ?? "anonymous";
  const cached = allowedPdfCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < ALLOWED_PDF_CACHE_MS) return cached.paths;

  const batchAccess = await getBatchAccessForRequest(req);
  const paths = new Set<string>();
  for (const courseId of batchAccess.courseIds) {
    try {
      const { contentData } = await loadCourseContent(courseId);
      for (const row of contentData) {
        for (const candidate of loadPdfCandidates(recordJson(row.json))) {
          const raw = candidate.replace(/\\\//g, "/");
          if (/^https?:\/\//i.test(raw)) {
            try {
              paths.add(new URL(raw).pathname.replace(/^\/+/, ""));
            } catch {
              // ignore malformed URLs
            }
          } else {
            const normalized = raw.replace(/^\/+/, "");
            paths.add(normalized.startsWith("uploads/") ? normalized : `uploads/${normalized}`);
          }
        }
      }
    } catch {
      // A failing course must not grant or block the others.
    }
  }
  allowedPdfCache.set(cacheKey, { paths, cachedAt: Date.now() });
  return paths;
}

async function loadCourseContent(courseId: string): Promise<{
  subjectData: Record<string, unknown>[];
  contentData: Record<string, unknown>[];
}> {
  const batches = tncRows(await tncProtectedRequest("fe_co"));
  const batch = batches.find((row) => String(row.row_id ?? "") === courseId);
  const batchJson = recordJson(batch?.json);
  const subjectIds = Array.isArray(batchJson._su) ? [...new Set(batchJson._su.filter((id): id is string => typeof id === "string" && Boolean(id)))] : [];
  const chapterIds = Array.isArray(batchJson._ch) ? [...new Set(batchJson._ch.filter((id): id is string => typeof id === "string" && Boolean(id)))] : [];
  const parentCourseIds = Array.isArray(batchJson._co) ? batchJson._co.filter((id): id is string => typeof id === "string" && Boolean(id)) : [];
  const courseRefId = String(parentCourseIds[0] ?? batch?.course_id ?? batch?.wc_refid ?? batchJson.course_id ?? batchJson.wc_refid ?? courseId);

  let subjectData: Record<string, unknown>[] = [];
  if (subjectIds.length) {
    subjectData = tncRows(await tncProtectedRequest("fe", { json: "*" }, {
      sch: "t_su", cond: { "(row_id)": subjectIds }, limit: 1000,
    }));
  }
  if (subjectData.length === 0) {
    subjectData = tncRows(await tncProtectedRequest("fe", { json: "*" }, {
      sch: "t_su", cond: { co_refid: courseRefId }, limit: 1000,
    }));
  }

  const linkedSubjectIds = [...new Set(subjectData.map((row) => String(row.row_id ?? "").trim()).filter(Boolean))];
  const queries: Promise<unknown>[] = [
    tncProtectedRequest("fe", { json: "*" }, {
      sch: "t_ch", cond: { co_refid: courseRefId }, limit: 100_000,
    }),
  ];
  if (courseRefId !== courseId) {
    queries.push(tncProtectedRequest("fe", { json: "*" }, {
      sch: "t_ch", cond: { co_refid: courseId }, limit: 100_000,
    }));
  }
  for (let index = 0; index < chapterIds.length; index += 100) {
    queries.push(tncProtectedRequest("fe", { json: "*" }, {
      sch: "t_ch", cond: { "(row_id)": chapterIds.slice(index, index + 100) }, limit: 1000,
    }));
  }
  if (linkedSubjectIds.length) {
    queries.push(tncProtectedRequest("fe", { json: "*" }, {
      sch: "t_ch", cond: { "(su_refid)": linkedSubjectIds }, limit: 100_000,
    }));
  }
  const contentRows = (await Promise.all(queries)).flatMap(tncRows);
  const declaredChapterIds = new Set(chapterIds);
  const allowedCourseIds = new Set([courseId, courseRefId]);
  const contentData = [...new Map(contentRows
    .filter((row) => {
      const rowId = String(row.row_id ?? row.id ?? "").trim();
      const rowCourseId = String(row.co_refid ?? recordJson(row.json)._co ?? "").trim();
      return declaredChapterIds.has(rowId) || allowedCourseIds.has(rowCourseId);
    })
    .map((row) => [String(row.row_id ?? row.id ?? JSON.stringify(row)), row])).values()];
  return { subjectData, contentData };
}

function courseDescriptionText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\\x3c/gi, "<")
    .replace(/\\x3e/gi, ">")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:div|p|li|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;|&#x0*a0;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function parseCourse(row: Record<string, unknown>) {
  let json: Record<string, unknown> = {};
  if (typeof row.json === "string") {
    try {
      json = JSON.parse(row.json) as Record<string, unknown>;
    } catch {
      json = {};
    }
  } else if (row.json && typeof row.json === "object") {
    json = row.json as Record<string, unknown>;
  }
  const at = (json._at as Record<string, unknown>) ?? {};
  return {
    id: row.id,
    rowId: row.row_id,
    name: json._na ?? "",
    description: courseDescriptionText(json._de),
    price: String(json._pr ?? ""),
    serialNo: json._sno ?? "",
    imageUrl: buildMediaUrl(at.url as string),
    createdAt: row.cr_on as string,
    updatedAt: row.up_on,
  };
}

function deriveSubject(title: string): { rowId: string; name: string } {
  const normalized = title.trim().toLowerCase();
  const rules: Array<[RegExp, string, string]> = [
    [/^obg\b|\bobg\s*[-:]/i, "obg", "OBG"],
    [/^fon\b|nursing foundation/i, "nursing-foundation", "Nursing Foundation"],
    [/^blood\b/i, "blood", "Blood"],
    [/^psychology\b/i, "psychology", "Psychology"],
    [/^psychiatric\b|psychiatric nursing/i, "psychiatric-nursing", "Psychiatric Nursing"],
    [/^pediatric\b|^paediatric\b|pediatric nursing/i, "pediatric-nursing", "Pediatric Nursing"],
    [/^community\b|community health/i, "community-health", "Community Health Nursing"],
    [/^pharmacology\b/i, "pharmacology", "Pharmacology"],
    [/^anatomy\b/i, "anatomy", "Anatomy"],
    [/^physiology\b/i, "physiology", "Physiology"],
    [/^microbiology\b/i, "microbiology", "Microbiology"],
    [/^nutrition\b/i, "nutrition", "Nutrition"],
  ];
  for (const [pattern, rowId, name] of rules) {
    if (pattern.test(normalized)) return { rowId, name };
  }
  return { rowId: "uncategorized", name: "Uncategorized" };
}

function titleMatchesSubject(title: string, subjectName: string): boolean {
  const normalizedTitle = title.trim().replace(/^\d+\s*[.):\-]\s*/, "").toLowerCase();
  const normalizedSubject = subjectName.trim().toLowerCase();
  if (!normalizedTitle || !normalizedSubject || !normalizedTitle.startsWith(normalizedSubject)) return false;
  const remainder = normalizedTitle.slice(normalizedSubject.length);
  return remainder.length === 0 || /^[\s:/|()[\]-]/.test(remainder);
}

function findSubjectByTitle<T extends { name: string }>(title: string, subjects: T[]): T | undefined {
  return [...subjects]
    .sort((left, right) => right.name.trim().length - left.name.trim().length)
    .find((subject) => titleMatchesSubject(title, subject.name));
}

function resolveChapterSubject<T extends { rowId: string; name: string }>(
  row: Record<string, unknown>,
  subjects: T[],
): T | undefined {
  const json = recordJson(row.json);
  const subjectId = String(row.su_refid ?? json._su ?? "").trim();
  if (subjectId) return subjects.find((subject) => subject.rowId === subjectId);
  return findSubjectByTitle(String(json._na ?? ""), subjects);
}

function isYouTubeUrl(url: unknown): boolean {
  if (typeof url !== "string" || !url.startsWith("http")) return false;
  return url.includes("youtube.com") || url.includes("youtu.be");
}

function isPdfCandidate(url: unknown, pdfField = false): boolean {
  if (typeof url !== "string") return false;
  const value = url.trim();
  if (!value) return false;
  if (isYouTubeUrl(value)) return false;
  const path = value.split(/[?#]/, 1)[0];
  if (/\.(mp4|m3u8|webm|mov|avi|mkv)$/i.test(path)) return false;
  // More permissive PDF detection
  if (/\.pdf(\?|$)/i.test(value)) return true;
  if (value.includes("/pdf/") || value.includes("application/pdf")) return true;
  if (pdfField && /^https?:\/\//i.test(value)) return true;
  if (pdfField && /^\/?uploads\//i.test(value)) return true;
  if (/youtube|vimeo|bunny|video|stream|cloudfront|cdn/i.test(value)) return false;
  // Also accept common document paths
  if (value.includes("/uploads/") && (value.includes(".pdf") || value.includes("document") || value.includes("note"))) return true;
  if (value.includes("drive.google.com") || value.includes("docs.google.com")) return true;
  // If it's a URL that doesn't look like video, and has a file extension, allow it
  if (value.startsWith("http") && /\.(pdf|doc|docx|txt)(\?|$)/i.test(value)) return true;
  return false;
}

function isDirectVideoUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  if (!url.startsWith("http")) return false;
  return (
    url.includes(".mp4") ||
    url.includes(".m3u8") ||
    url.includes(".webm") ||
    url.includes(".mov") ||
    url.includes("video") ||
    url.includes("stream") ||
    url.includes("cloudfront") ||
    url.includes("vimeo") ||
    url.includes("bunny") ||
    url.includes("cdn")
  );
}

function isPlayableVideoUrl(url: unknown): url is string {
  return isYouTubeUrl(url) || isDirectVideoUrl(url);
}

function isFirebaseStorageUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  return url.includes("firebasestorage.googleapis.com") || url.startsWith("gs://");
}

function convertFirebaseStorageUrl(url: string): string {
  if (url.startsWith("gs://")) {
    const withoutGs = url.replace("gs://", "");
    const slashIdx = withoutGs.indexOf("/");
    const bucket = withoutGs.slice(0, slashIdx);
    const path = withoutGs.slice(slashIdx + 1);
    return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media`;
  }
  return url;
}

// FastStream, Vimeo and YouTube embeds are resolved on the client (see
// artifacts/tnc-web/src/lib/video-utils.ts) so the backend only needs to report
// the provider + id instead of wrapping URLs in videoplay.tncnursing.in.

function isVimeoUrl(url: unknown): boolean {
  return typeof url === "string" && /(?:^|\/\/|\.)vimeo\.com\//i.test(url);
}

function extractVimeoId(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const match = raw.match(/(\d{5,})/);
  return match ? match[1] : null;
}

function extractYouTubeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.match(
    /(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=))([\w-]{11})/,
  );
  return match ? match[1] : null;
}

function parseChapter(row: Record<string, unknown>) {
  const json = recordJson(row.json);
  const chapterCourseId = (row.co_refid ?? json._co ?? null) as string | null;
  const title = (json._na ?? "Untitled") as string;
  const derivedSubject = deriveSubject(title);
  const vi = recordJson(json._vi);
  const de = recordJson(json._de);
  const deVi = recordJson(de._vi);

  // FastStream ID for secured content (UUID style) - PRIORITY 1.
  // Both `fs_id` and `_fs_id` appear across schema versions.
  const fsIdRaw = vi.fs_id ?? vi._fs_id ?? deVi.fs_id ?? deVi._fs_id ?? "";
  const firebaseId = typeof fsIdRaw === "string"
    ? fsIdRaw.trim()
    : typeof fsIdRaw === "number" ? String(fsIdRaw) : "";
  const hasFirebaseId = firebaseId.length > 10;

  const vimeoRaw = vi.vimeo ?? vi._vim_id ?? deVi.vimeo ?? deVi._vim_id;

  type VideoProvider = "fs" | "vimeo" | "youtube" | "direct";
  let videoProvider: VideoProvider | null = null;
  let videoId = "";
  let videoUrl: string | null = null;
  let contentType: "youtube" | "firebase" | "pdf" | "none" = "none";

  if (hasFirebaseId) {
    contentType = "firebase";
    videoProvider = "fs";
    videoId = firebaseId;
  } else if (vimeoRaw !== undefined && vimeoRaw !== null && String(vimeoRaw).trim()) {
    const vimeoId = extractVimeoId(vimeoRaw);
    if (vimeoId) {
      videoProvider = "vimeo";
      videoId = vimeoId;
      videoUrl = `https://player.vimeo.com/video/${vimeoId}?app_id=58479`;
      // "youtube" is the playable-video content type; the frontend resolves the
      // real provider from `videoProvider`/`videoUrl`.
      contentType = "youtube";
    }
  }

  if (!videoUrl && !hasFirebaseId) {
    // Collect all possible video URL fields from both old and new schema
    const rawVideoUrls = [
      vi._vi_url,
      deVi.url,
      vi.url,
      json._vi_url,
      json.video_url,
      vi.video_url,
      deVi._vi_url,
      deVi.video_url,
      deVi._vi_url,
      deVi.url,
    ].filter(Boolean) as string[];

    for (const raw of rawVideoUrls) {
      if (!raw || typeof raw !== "string") continue;
      if (isFirebaseStorageUrl(raw)) {
        // Fallback: proxy Firebase Storage URL (no Range support)
        videoUrl = `/api/media-proxy?url=${encodeURIComponent(convertFirebaseStorageUrl(raw))}`;
        videoProvider = "direct";
        contentType = "youtube"; // treat as playable video
        break;
      }
      if (isVimeoUrl(raw)) {
        const vimeoId = extractVimeoId(raw);
        if (vimeoId) {
          videoProvider = "vimeo";
          videoId = vimeoId;
          videoUrl = `https://player.vimeo.com/video/${vimeoId}?app_id=58479`;
          contentType = "youtube";
          break;
        }
      }
      if (isYouTubeUrl(raw)) {
        videoUrl = raw;
        videoProvider = "youtube";
        videoId = extractYouTubeId(raw) ?? "";
        contentType = "youtube";
        break;
      }
      if (isDirectVideoUrl(raw)) {
        videoUrl = raw;
        videoProvider = "direct";
        contentType = "youtube";
        break;
      }
    }
  }

  // PDF handling — only trust real PDF-looking resources.
  const pdfCandidates = loadPdfCandidates(json);

  const pdfCandidate = pdfCandidates[0] ?? null;
  const rawPdfPath = (pdfCandidate ?? "").replace(/^\//, "");
  const isCrmHostedPdf = rawPdfPath.startsWith("uploads/");
  let pdfUrl: string | null = null;

  if (pdfCandidate && isCrmHostedPdf) {
    pdfUrl = pdfProxyUrl(pdfCandidate, chapterCourseId);
    if (!videoUrl && contentType !== "firebase") {
      contentType = "pdf";
    }
  }

  if (!videoUrl && !pdfUrl && pdfCandidate && /^https?:\/\//i.test(pdfCandidate)) {
    pdfUrl = pdfProxyUrl(pdfCandidate, chapterCourseId);
    if (contentType === "none") contentType = "pdf";
  }

  // FALLBACK: If we have a PDF candidate but it's not a recognized format,
  // try treating it as a CRM path anyway (relative path)
  if (!videoUrl && !pdfUrl && pdfCandidate && !/^https?:\/\//i.test(pdfCandidate)) {
    pdfUrl = pdfProxyUrl(pdfCandidate, chapterCourseId);
    if (contentType === "none") contentType = "pdf";
  }

  // Keep the first PDF available even when the same chapter also has video media.
  // The content type remains video in that case, while E-Notes can still expose the PDF.
  if (pdfCandidate && !pdfUrl) {
    pdfUrl = pdfProxyUrl(pdfCandidate, chapterCourseId);
  }

  // AGGRESSIVE: If no videoUrl but we have a pdfCandidate (even if not valid URL), treat as PDF
  // This handles cases where PDF data exists but isn't a proper URL yet
  const hasPdfData = pdfCandidates.length > 0;
  
  // Also update contentType if we have PDF data but no valid URL yet
  if (hasPdfData && !videoUrl && contentType === "none") {
    contentType = "pdf";
  }

  // Determine final type
  const finalType = videoUrl || hasFirebaseId
    ? "video"
    : pdfUrl || hasPdfData
      ? "pdf"
      : "content";

  return {
    id: row.id as number,
    rowId: row.row_id as string,
    title,
    description: "",
    videoUrl,
    pdfUrl,
    pdfUrls: pdfCandidates.map((candidate) => pdfProxyUrl(candidate, chapterCourseId)),
    firebaseId: hasFirebaseId ? firebaseId : null,
    videoProvider,
    videoId: videoId || null,
    contentType,
    type: finalType,
    courseId: (row.co_refid ?? json._co) as string | null,
    subjectId: String(row.su_refid ?? json._su ?? derivedSubject.rowId).trim() || derivedSubject.rowId,
    isPaid: (json._pr_ty as number) === 1,
    duration: null as string | null,
    thumbnailUrl: null as string | null,
    serialNo: String(json._sno ?? ""),
    createdAt: row.cr_on as string,
  };
}

function parseSlider(row: Record<string, unknown>) {
  const json = (row.json as Record<string, unknown>) ?? {};
  const at = (json._at as Record<string, unknown>) ?? {};
  return {
    id: row.id,
    rowId: row.row_id,
    imageUrl: buildMediaUrl(at.url as string) ?? "",
    name: (json._na ?? "") as string,
    description: (json._de ?? "") as string,
  };
}

function parseUserRow(row: Record<string, unknown>) {
  const json = (row.json as Record<string, unknown>) ?? {};
  return {
    userId: (json._us_id ?? row.row_id) as string,
    name: (json._us_na ?? "") as string,
    mobile: (json._mo ?? "") as string,
    email: (json._em as string) ?? null,
    college: (json._cl as string) ?? null,
    state: (json._st as string) ?? null,
    token: `usr_${json._us_id ?? row.row_id}`,
  };
}

function parseAdminUser(row: Record<string, unknown>) {
  const json = (row.json as Record<string, unknown>) ?? {};
  return {
    id: row.id,
    rowId: row.row_id,
    name: (json._us_na ?? "") as string,
    mobile: (json._mo ?? "") as string,
    email: (json._em as string) ?? null,
    college: (json._cl as string) ?? null,
    state: (json._st as string) ?? null,
    createdAt: row.cr_on,
  };
}

function parseExam(row: Record<string, unknown>) {
  const json = typeof row.json === "string" ? JSON.parse(row.json) as Record<string, unknown> : (row.json as Record<string, unknown>) ?? {};
  const quRefids = (row.qu_refid as string[]) ?? [];
  return {
    examId: row.row_id as string,
    examNo: (row.examno as number) ?? 0,
    name: (json._ex_na ?? "Quiz") as string,
    maxMarks: (json._ma_ma as number) ?? 0,
    negativeMarks: (json._ne_ma as number) ?? 0.25,
    durationMinutes: String(json._ex_du ?? "60"),
    questionCount: quRefids.length,
    validUntil: (json._va_ti as string) ?? null,
    allowForPremium: (json._al_fo_pr as number) === 1,
    startDate: (json._st_da as string) ?? null,
    endDate: (json._en_da as string) ?? null,
  };
}

function parseQuestion(row: Record<string, unknown>) {
  const json = typeof row.json === "string" ? JSON.parse(row.json) as Record<string, unknown> : (row.json as Record<string, unknown>) ?? {};
  const quObj = (json._qu as Record<string, unknown>) ?? {};
  const ops = (json._op as Record<string, Record<string, unknown>>) ?? {};
  const soObj = (json._so as Record<string, unknown>) ?? {};

  return {
    rowId: row.row_id as string,
    questionId: row.id as number,
    questionText: (quObj._qu ?? "") as string,
    optionA: ((ops._op_A ?? {})?._op_ti ?? "") as string,
    optionB: ((ops._op_B ?? {})?._op_ti ?? "") as string,
    optionC: ((ops._op_C ?? {})?._op_ti ?? "") as string,
    optionD: ((ops._op_D ?? {})?._op_ti ?? "") as string,
    correctAnswer: (json._an ?? "") as string,
    explanation: (soObj._ti ?? null) as string | null,
    questionNo: (json._qno as number) ?? null,
  };
}

// GET /api/courses — newest first, annotated with the caller's batch permission
router.get("/courses", async (req: Request, res: Response): Promise<void> => {
  try {
    const { rows, source } = await getCourseCatalog();
    const batchAccess = await getBatchAccessForRequest(req);
    const courses = rows.map(parseCourse).map((course) => ({
      ...course,
      allowed: !batchAccess.restricted || batchAccess.courseIds.includes(String(course.rowId ?? "")),
    }));
    res.setHeader("x-data-source", source);
    res.json(courses);
  } catch (err) {
    logger.error({ err }, "Failed to fetch courses");
    res.status(500).json({ error: "Failed to fetch courses" });
  }
});

// GET /api/note-courses — dedicated courses from t_co whose names identify them as notes
router.get("/note-courses", async (_req: Request, res: Response): Promise<void> => {
  try {
    const data = await tncProtectedRequest("fe", { json: "*" }, { sch: "t_co", cond: {}, limit: 1000 });
    const courses = tncRows(data)
      .map(parseCourse)
      .filter((course) => /\bnotes?\b/i.test(String(course.name)));
    courses.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    res.json(courses);
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Failed to fetch note courses");
    res.status(500).json({ error: "Failed to fetch note courses" });
  }
});

// GET /api/subjects — named subjects for a course
router.get("/subjects", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const { courseId } = req.query;
    if (!await requireBatchAccess(req, res, typeof courseId === "string" ? courseId : null)) return;
    const { subjectData, contentData } = await loadCourseContent(String(courseId ?? ""));
    const subjects: Array<Record<string, unknown> & { rowId: string; name: string; videoCount: number; pdfCount: number; totalCount: number }> = [];
    const subjectById = new Map<string, (typeof subjects)[number]>();
    if (Array.isArray(subjectData)) {
      for (const row of subjectData as Record<string, unknown>[]) {
        const json = recordJson(row.json);
        const rowId = String(row.row_id ?? "").trim();
        if (!rowId) continue;
        const subject = {
          id: row.id,
          rowId,
          courseId: typeof courseId === "string" ? courseId : row.co_refid ?? null,
          name: String(json._na ?? "Subject"),
          serialNo: String(json._sno ?? ""),
          videoCount: 0,
          pdfCount: 0,
          totalCount: 0,
        };
        subjects.push(subject);
        subjectById.set(rowId, subject);
      }
    }
    if (Array.isArray(contentData)) {
      for (const row of contentData as Record<string, unknown>[]) {
        const parsed = parseChapter(row);
        const subjectId = parsed.subjectId?.trim() || "uncategorized";
        let subject = resolveChapterSubject(row, subjects) ?? subjectById.get(subjectId);
        if (!subject) {
          const json = recordJson(row.json);
          const sourceSubjectId = String(row.su_refid ?? json._su ?? "").trim();
          if (sourceSubjectId) continue;
          const derived = deriveSubject(parsed.title);
          subject = {
            id: 0,
            rowId: subjectId,
            courseId: typeof courseId === "string" ? courseId : null,
            name: derived.name,
            serialNo: String(subjects.length).padStart(4, "0"),
            videoCount: 0,
            pdfCount: 0,
            totalCount: 0,
          };
          subjects.push(subject);
          subjectById.set(subject.rowId, subject);
        }
        subject.totalCount += 1;
        const pdfCount = Array.isArray(parsed.pdfUrls) ? parsed.pdfUrls.length : 0;
        const hasPdf = pdfCount > 0 || Boolean(parsed.pdfUrl) || parsed.contentType === "pdf";
        const hasVideo = parsed.contentType === "youtube" || parsed.contentType === "firebase" || Boolean(parsed.videoUrl);
        subject.pdfCount += pdfCount || Number(hasPdf);
        if (hasVideo || !hasPdf) subject.videoCount += 1;
      }
    }
    subjects.sort((a, b) => {
      const aNo = Number.isFinite(Number(a.serialNo)) ? Number(a.serialNo) : Number.MAX_SAFE_INTEGER;
      const bNo = Number.isFinite(Number(b.serialNo)) ? Number(b.serialNo) : Number.MAX_SAFE_INTEGER;
      return aNo - bNo || a.name.localeCompare(b.name);
    });
    res.json(subjects);
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Failed to fetch subjects");
    res.status(500).json({ error: "Failed to fetch subjects" });
  }
});

// GET /api/pdf?path=... — proxy PDFs from CRM (uploads/ paths)
router.get("/pdf", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const { path: pdfPath, url: pdfUrl, courseId: requestedCourseId } = req.query;

    // Batch enforcement: a restricted user may only read PDFs from their batches.
    const batchAccess = await getBatchAccessForRequest(req);
    if (batchAccess.restricted) {
      if (typeof requestedCourseId === "string" && requestedCourseId) {
        if (!await requireBatchAccess(req, res, requestedCourseId)) return;
      } else {
        const allowedPaths = await getAllowedPdfPaths(req);
        const requested = typeof pdfPath === "string" ? pdfPath : "";
        const normalized = requested.replace(/^\/+/, "");
        const candidatePaths = [normalized, `uploads/${normalized}`];
        const permitted = candidatePaths.some((candidate) => allowedPaths.has(candidate))
          || (typeof pdfUrl === "string" && [...allowedPaths].some((allowed) => pdfUrl.endsWith(allowed)));
        if (!permitted) {
          res.status(403).json({ error: "You are not approved for this batch", code: "SITE_BATCH_NOT_APPROVED" });
          return;
        }
      }
    }

    if (!pdfPath && !pdfUrl) {
      res.status(400).json({ error: "Missing path or url" });
      return;
    }
    const targetUrl = typeof pdfUrl === "string" && pdfUrl.startsWith("http")
      ? pdfUrl
      : `${CRM_BASE}/${String(pdfPath).replace(/^\/+/, "")}`;
    const upstream = await fetch(targetUrl);
    if (!upstream.ok) {
      // Try alternative: if path was given, try with uploads/ prefix
      if (pdfPath && !String(pdfPath).startsWith("uploads/")) {
        const altUrl = `${CRM_BASE}/uploads/${String(pdfPath).replace(/^\/+/, "")}`;
        const altUpstream = await fetch(altUrl);
        if (altUpstream.ok) {
          const ct = altUpstream.headers.get("content-type") ?? "application/pdf";
          res.setHeader("Content-Type", ct);
          res.setHeader("Content-Disposition", "inline");
          res.setHeader("Cache-Control", "public, max-age=86400");
          res.setHeader("Access-Control-Allow-Origin", "*");
          const buf = await altUpstream.arrayBuffer();
          res.end(Buffer.from(buf));
          return;
        }
      }
      res.status(upstream.status).json({ error: "PDF not found" });
      return;
    }
    const ct = upstream.headers.get("content-type") ?? "application/pdf";
    // Be more permissive - allow any content type for PDF proxy, just serve it
    res.setHeader("Content-Type", ct);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("Access-Control-Allow-Origin", "*");
    const buf = await upstream.arrayBuffer();
    res.end(Buffer.from(buf));
  } catch (err) {
    logger.error({ err }, "Failed to proxy PDF");
    res.status(500).json({ error: "Failed to load PDF" });
  }
});

// GET /api/media-proxy?url=... — generic media proxy for Firebase Storage / CORS-blocked URLs
router.get("/media-proxy", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const { url } = req.query;
    if (!url || typeof url !== "string") {
      res.status(400).json({ error: "Missing url" });
      return;
    }
    // Only allow known trusted domains
    const allowedDomains = [
      "firebasestorage.googleapis.com",
      "crm.tncnursing.in",
      "storage.googleapis.com",
      "e2b.app",
    // Added by Ideavo to allow proxying from e2b.app
    ];
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      res.status(400).json({ error: "Invalid URL" });
      return;
    }
    if (!allowedDomains.some((d) => parsedUrl.hostname.endsWith(d))) {
      res.status(403).json({ error: "Domain not allowed" });
      return;
    }

    const upstreamHeaders: Record<string, string> = { Accept: "*/*" };
    const range = req.headers.range;
    if (range) upstreamHeaders.Range = range;

    const upstream = await fetch(url, { headers: upstreamHeaders });

    if (!upstream.ok && upstream.status !== 206) {
      res.status(upstream.status).json({ error: `Upstream error ${upstream.status}` });
      return;
    }

    const ct = upstream.headers.get("content-type") ?? "application/octet-stream";
    res.status(upstream.status);
    res.setHeader("Content-Type", ct);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "public, max-age=3600");
    for (const header of ["content-length", "content-range", "etag", "last-modified"]) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }

    if (!upstream.body) {
      res.end();
      return;
    }

    const { Readable } = await import("stream");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nodeStream = Readable.fromWeb(upstream.body as any);
    nodeStream.on("error", () => res.end());
    nodeStream.pipe(res);
  } catch (err) {
    logger.error({ err }, "Media proxy failed");
    res.status(500).json({ error: "Media proxy failed" });
  }
});

// GET /api/notes — PDF-only sessions per course (or newest 60 across all courses)
router.get("/notes", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const { courseId, limit: limitParam } = req.query;
    if (!await requireBatchAccess(req, res, typeof courseId === "string" ? courseId : null)) return;
    let courseSubjects: Array<{ rowId: string; name: string }> = [];
    let data: unknown;
    if (typeof courseId === "string") {
      const courseContent = await loadCourseContent(courseId);
      courseSubjects = courseContent.subjectData.map((row) => ({
        rowId: String(row.row_id ?? "").trim(),
        name: String(recordJson(row.json)._na ?? "").trim(),
      })).filter((subject) => subject.rowId && subject.name);
      data = courseContent.contentData;
    } else {
      data = await tncProtectedRequest("fe", { json: "*" }, { sch: "t_ch", cond: {}, limit: 1000 });
    }

    const notes = tncRows(data)
      .map((row) => {
        const session = parseChapter(row);
        const subject = resolveChapterSubject(row, courseSubjects);
        return subject ? { ...session, subjectId: subject.rowId } : session;
      })
      .filter((s) => s.pdfUrl || s.pdfUrls.length > 0 || s.contentType === "pdf");

    // When browsing without a course, restrict to the batches this user may access.
    let sessions = notes;
    if (!courseId) {
      const batchAccess = await getBatchAccessForRequest(req);
      if (batchAccess.restricted) {
        sessions = notes.filter((session) => batchAccess.courseIds.includes(String(session.courseId ?? "")));
      }
    }

    // Sort by serial number within a course, newest first globally
    sessions.sort((a, b) => {
      if (courseId) {
        const aNo = parseFloat(String(a.serialNo)) || 0;
        const bNo = parseFloat(String(b.serialNo)) || 0;
        return aNo - bNo;
      }
      return String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? ""));
    });

    const limit = courseId ? sessions.length : Math.min(parseInt(String(limitParam ?? "60")), 200);
    res.json(sessions.slice(0, limit));
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Failed to fetch notes");
    res.status(500).json({ error: "Failed to fetch notes" });
  }
});

// GET /api/sessions — queries t_ch (real video sessions) with pagination + sort
router.get("/sessions", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const { courseId, subjectId, limit: limitParam, type, sort, page: pageParam, search } = req.query;
    if (!await requireBatchAccess(req, res, typeof courseId === "string" ? courseId : null)) return;
    let subjectData: unknown = [];
    let data: unknown;
    if (typeof courseId === "string") {
      const courseContent = await loadCourseContent(courseId);
      subjectData = courseContent.subjectData;
      data = courseContent.contentData;
    } else {
      data = await tncProtectedRequest("fe", { json: "*" }, { sch: "t_ch", cond: {}, limit: 1000 });
    }
    const requestedSubjectId = typeof subjectId === "string" ? subjectId.trim() : "";

    const courseSubjects = tncRows(subjectData).map((row) => ({
      rowId: String(row.row_id ?? "").trim(),
      name: String(recordJson(row.json)._na ?? "").trim(),
    })).filter((subject) => subject.rowId && subject.name);
    let sessions = tncRows(data).map((row) => {
      const session = parseChapter(row);
      const subject = resolveChapterSubject(row, courseSubjects);
      return subject ? { ...session, subjectId: subject.rowId } : session;
    });
    if (requestedSubjectId) {
      sessions = sessions.filter((session) => session.subjectId === requestedSubjectId);
    }

    // When browsing without a course, restrict to the batches this user may access.
    if (!courseId) {
      const batchAccess = await getBatchAccessForRequest(req);
      if (batchAccess.restricted) {
        sessions = sessions.filter((session) => batchAccess.courseIds.includes(String(session.courseId ?? "")));
      }
    }

    // Filter by search query if provided
    if (search && typeof search === "string" && search.trim().length > 0) {
      const searchLower = search.trim().toLowerCase();
      sessions = sessions.filter((s) => 
        String(s.title ?? "").toLowerCase().includes(searchLower)
      );
    }

    // Filter by content type if requested
    if (type === "video") {
      sessions = sessions.filter((s) => s.contentType === "youtube" || s.contentType === "firebase" || s.videoUrl);
    } else if (type === "pdf") {
      sessions = sessions.filter((s) => s.contentType === "pdf" || s.pdfUrl);
    }

    // Sort
    if (sort === "newest") {
      sessions.sort((a, b) => {
        const aTime = String(a.createdAt ?? "");
        const bTime = String(b.createdAt ?? "");
        return bTime.localeCompare(aTime);
      });
    } else {
      // Default: sort by serial number ascending (lesson order within a course)
      sessions.sort((a, b) => {
        const aNo = parseFloat(String(a.serialNo)) || 0;
        const bNo = parseFloat(String(b.serialNo)) || 0;
        return aNo - bNo;
      });
    }

    // Paginated response when page param given
    if (pageParam) {
      const page = Math.max(1, parseInt(String(pageParam)));
      const limit = Math.min(parseInt(String(limitParam ?? "30")), 100);
      const total = sessions.length;
      const paged = sessions.slice((page - 1) * limit, page * limit);
      res.json({ sessions: paged, total, page, limit });
      return;
    }

    // Limit when no courseId to avoid huge payloads
    if (!courseId) {
      const limit = Math.min(parseInt(String(limitParam ?? "200")), 500);
      sessions = sessions.slice(0, limit);
    }

    res.json(sessions);
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Failed to fetch sessions");
    res.status(500).json({ error: "Failed to fetch sessions" });
  }
});

// GET /api/sessions/:rowId — fetch a single session by rowId
router.get("/sessions/:rowId", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const { rowId } = req.params;
    const data = tncRows(await tncProtectedRequest("fe", { json: "*" }, { sch: "t_ch", cond: { "(row_id)": [rowId] } }));
    if (data.length === 0) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const session = parseChapter(data[0]);
    if (!await requireBatchAccess(req, res, session.courseId ? String(session.courseId) : null)) return;
    res.json(session);
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Failed to fetch session");
    res.status(500).json({ error: "Failed to fetch session" });
  }
});

// GET /api/search?q=... — global search across courses, sessions, quizzes
router.get("/search", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const q = ((req.query.q as string) ?? "").trim().toLowerCase();
    if (!q || q.length < 2) {
      res.json({ courses: [], sessions: [], quizzes: [] });
      return;
    }

    const [coursesData, quizzesData] = await Promise.all([
      tncProtectedRequest("fe_co"),
      tncProtectedRequest("fe_ex"),
    ]);

    const courses = tncRows(coursesData)
      .map(parseCourse)
      .filter((c) => String(c.name).toLowerCase().includes(q))
      .slice(0, 10);

    const quizzes = tncRows(quizzesData)
      .filter((row) => {
        const json = typeof row.json === "string" ? JSON.parse(row.json) as Record<string, unknown> : (row.json as Record<string, unknown>) ?? {};
        return String(json._ex_na ?? "").toLowerCase().includes(q);
      })
      .map(parseExam)
      .slice(0, 10);

    res.json({ courses, sessions: [], quizzes });
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Search failed");
    res.status(500).json({ error: "Search failed" });
  }
});

// GET /api/sliders
router.get("/sliders", async (_req: Request, res: Response): Promise<void> => {
  try {
    const data = await crmQuery({
      fn: "common_fn", se: "fe", sch: "t_sl",
      data: { json: "*" }, cond: {},
    });
    res.json(tncRows(data).map(parseSlider));
  } catch (err) {
    logger.error({ err }, "Failed to fetch sliders");
    res.status(500).json({ error: "Failed to fetch sliders" });
  }
});

// POST /api/auth/login
router.post("/auth/login", async (req: Request, res: Response): Promise<void> => {
  try {
    const { mobile, password } = req.body as { mobile: string; password: string };
    if (!mobile || !password) {
      res.status(400).json({ error: "Mobile and password required" });
      return;
    }
    const user = await authenticateAppUser(mobile, password);
    if (!user) {
      res.status(401).json({ error: "Invalid mobile number or password" });
      return;
    }
    res.json(user);
  } catch (err) {
    logger.error({ err }, "Login failed");
    res.status(500).json({ error: "Login failed" });
  }
});

// Shared upstream TNC student session used by course and test-series requests.
router.get("/tnc/auth/session", async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json(await getSharedTncSessionStatus());
  } catch (err) {
    logger.error({ err }, "Failed to read shared TNC session");
    res.status(503).json({ error: "TNC session storage is unavailable" });
  }
});

router.post("/tnc/auth/login", async (req: Request, res: Response): Promise<void> => {
  const { mobile, password } = req.body as { mobile?: string; password?: string };
  if (!mobile || !password) {
    res.status(400).json({ error: "Mobile and password required" });
    return;
  }
  try {
    await loginSharedTncStudent(mobile, password);
    invalidateAdminDirectoryCache();
    res.json({ available: true });
  } catch (err) {
    if (err instanceof TncApiError && err.message === "Already Logged In") {
      res.status(409).json({ error: err.message, code: "TNC_DEVICE_CONFLICT" });
      return;
    }
    if (err instanceof TncApiError && /invalid credentials/i.test(err.message)) {
      res.status(401).json({ error: "Invalid TNC mobile number or password" });
      return;
    }
    logger.error({ err }, "TNC student login failed");
    res.status(502).json({ error: err instanceof Error ? err.message : "TNC login failed" });
  }
});

router.post("/tnc/auth/send-otp", async (req: Request, res: Response): Promise<void> => {
  const { mobile } = req.body as { mobile?: string };
  if (!mobile) {
    res.status(400).json({ error: "Mobile required" });
    return;
  }
  try {
    res.json(await tncPublicRequest("se_ot", { mob: mobile }));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Could not send OTP" });
  }
});

router.post("/tnc/auth/reset-device", async (req: Request, res: Response): Promise<void> => {
  const { mobile, password, otp } = req.body as { mobile?: string; password?: string; otp?: string };
  if (!mobile || !password || !otp) {
    res.status(400).json({ error: "Mobile, password, and OTP required" });
    return;
  }
  try {
    await resetTncDeviceAndLogin(mobile, password, otp);
    invalidateAdminDirectoryCache();
    res.json({ available: true });
  } catch (err) {
    logger.warn({ err }, "TNC device reset failed");
    res.status(400).json({ error: err instanceof Error ? err.message : "Could not reset TNC device" });
  }
});

// POST /api/auth/register
router.post("/auth/register", async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, mobile, password, email, college, state, city, gender, dob } = req.body as Record<string, string>;
    if (!name || !mobile || !password) {
      res.status(400).json({ error: "Name, mobile, and password are required" });
      return;
    }
    const existing = await findAppUser(mobile);
    if (existing) {
      res.status(409).json({ error: "Mobile number already registered" });
      return;
    }
    const user = await createAppUser({ name, mobile, password, email, college, state });
    res.status(201).json(user);
  } catch (err) {
    logger.error({ err }, "Registration failed");
    res.status(500).json({ error: "Registration failed" });
  }
});

// GET /api/purchases/:userId
router.get("/purchases/:userId", async (req: Request, res: Response): Promise<void> => {
  try {
    const data = await crmQuery({
      fn: "common_fn", se: "fe", sch: "t_cu",
      data: { json: "*" }, cond: { us_refid: req.params.userId },
    });
    res.json(
      tncRows(data).map((row) => {
        const json = (row.json as Record<string, unknown>) ?? {};
        return {
          id: row.id, rowId: row.row_id, userId: row.us_refid,
          courseId: (json._co_id as string) ?? "",
          courseName: (json._co_na ?? json._na ?? "") as string,
          amount: (json._am as number) ?? null,
          paymentId: (json._pa_id as string) ?? null,
          createdAt: row.cr_on,
        };
      })
    );
  } catch (err) {
    logger.error({ err }, "Failed to fetch purchases");
    res.status(500).json({ error: "Failed to fetch purchases" });
  }
});

// POST /api/purchases
router.post("/purchases", async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId, courseId, courseName, amount, paymentId } = req.body as Record<string, unknown>;
    if (!userId || !courseId || !courseName) {
      res.status(400).json({ error: "userId, courseId, and courseName are required" });
      return;
    }
    const rowId = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await crmQuery({
      fn: "common_fn", se: "in", sch: "t_cu",
      data: {
        row_id: rowId, us_refid: userId,
        json: { _co_id: courseId, _co_na: courseName, _am: amount ?? 0, _pa_id: paymentId ?? "" },
      },
      cond: {},
    });
    res.status(201).json({
      id: Date.now(), rowId, userId, courseId, courseName,
      amount: (amount as number) ?? null, paymentId: (paymentId as string) ?? null,
      createdAt: new Date().toISOString(),
    });

    try {
      const { grantReferralReward } = await import("../lib/referral");
      const reward = await grantReferralReward(userId as string);
      if (reward.granted) {
        logger.info({ userId, rewardType: reward.rewardType }, "Referral reward granted after purchase");
      }
    } catch (rewardErr) {
      logger.error({ err: rewardErr, userId }, "Referral reward grant after purchase failed");
    }
  } catch (err) {
    logger.error({ err }, "Failed to create purchase");
    res.status(500).json({ error: "Failed to create purchase" });
  }
});

// POST /api/admin/login
router.post("/admin/login", (req: Request, res: Response): void => {
  const { password } = req.body as { password: string };
  if (password !== ADMIN_PASSWORD) {
    res.status(401).json({ error: "Invalid admin password" });
    return;
  }
  res.json({ token: ADMIN_TOKEN, message: "Admin logged in successfully" });
});

// GET /api/admin/users — List registered app students without credential data
router.get("/admin/users", async (req: Request, res: Response): Promise<void> => {
  if (!requireAdmin(req, res)) return;
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const { users: allUsers, unavailableSources } = await listAdminDirectoryUsers();
    const filtered = search
      ? allUsers.filter((user) => JSON.stringify(user).toLowerCase().includes(search))
      : allUsers;
    const start = (page - 1) * limit;
    res.json({
      users: filtered.slice(start, start + limit),
      total: filtered.length,
      page,
      limit,
      sources: { app: "Registered accounts", telegram: "Telegram users", mobile: "Mobile installs", crm: "CRM users" },
      unavailableSources,
      redactedFields: ["passwords", "tokens", "secrets", "credentials", "API keys", "OTPs"],
    });
  } catch (err) {
    logger.error({ err }, "Failed to fetch app students");
    res.status(500).json({ error: "Failed to fetch students" });
  }
});

// GET /api/admin/stats
router.get("/admin/stats", async (_req: Request, res: Response): Promise<void> => {
  try {
    const [coursesData, purchasesData, botStats] = await Promise.all([
      crmQuery({ fn: "common_fn", se: "fe", sch: "t_co", data: { json: "*" }, cond: {} }),
      crmQuery({ fn: "common_fn", se: "fe", sch: "t_cu", data: { json: "*" }, cond: {} }),
      getBotStats(),
    ]);
    const courses = tncRows(coursesData);
    const purchases = tncRows(purchasesData);

    res.json({
      totalUsers: botStats.total,
      totalCourses: courses.length,
      totalSessions: 59806,
      totalPurchases: purchases.length,
      recentUsers: [],
      bannedUsers: botStats.banned,
    });
  } catch (err) {
    logger.error({ err }, "Failed to fetch admin stats");
    res.status(500).json({ error: "Failed to fetch admin stats" });
  }
});

// GET /api/promo/status
router.get("/promo/status", (_req: Request, res: Response): void => {
  const now = new Date();
  if (promoState.expiresAt && new Date(promoState.expiresAt) < now) {
    promoState.enabled = false;
    promoState.expiresAt = null;
  }
  res.json({
    enabled: promoState.enabled,
    expiresAt: promoState.expiresAt,
    message: promoState.enabled
      ? `Promo active — all content unlocked until ${new Date(promoState.expiresAt!).toLocaleDateString("en-IN")}`
      : "Promotional mode is inactive",
  });
});

// POST /api/promo/toggle
router.post("/promo/toggle", (req: Request, res: Response): void => {
  const { enabled, durationDays, adminToken } = req.body as { enabled: boolean; durationDays?: number; adminToken: string };
  if (adminToken !== ADMIN_TOKEN) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  promoState.enabled = Boolean(enabled);
  if (promoState.enabled) {
    const days = durationDays ?? PROMO_EXPIRES_DAYS;
    promoState.expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  } else {
    promoState.expiresAt = null;
  }
  res.json({
    enabled: promoState.enabled,
    expiresAt: promoState.expiresAt,
    message: promoState.enabled
      ? `Promotional mode enabled for ${durationDays ?? PROMO_EXPIRES_DAYS} days`
      : "Promotional mode disabled",
  });
});

// POST /api/promo/extend
router.post("/promo/extend", (req: Request, res: Response): void => {
  const { durationDays, adminToken } = req.body as { durationDays: number; adminToken: string };
  if (adminToken !== ADMIN_TOKEN) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (!durationDays || durationDays < 1) {
    res.status(400).json({ error: "Invalid durationDays" });
    return;
  }
  const base = promoState.expiresAt && new Date(promoState.expiresAt) > new Date()
    ? new Date(promoState.expiresAt)
    : new Date();
  promoState.enabled = true;
  promoState.expiresAt = new Date(base.getTime() + durationDays * 24 * 60 * 60 * 1000).toISOString();
  res.json({
    enabled: promoState.enabled,
    expiresAt: promoState.expiresAt,
    message: `Free period extended by ${durationDays} days — now active until ${new Date(promoState.expiresAt).toLocaleDateString("en-IN")}`,
  });
});

// GET /api/quizzes — list exam sets from t_ex, newest first
router.get("/quizzes", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const search = ((req.query.search as string) ?? "").toLowerCase();

    const data = await tncProtectedRequest("fe_ex");

    let valid = tncRows(data).filter((row) => {
      const ids = (row.qu_refid as string[]) ?? [];
      return ids.length > 0;
    });

    if (search) {
      valid = valid.filter((row) => {
        const json = (row.json as Record<string, unknown>) ?? {};
        return String(json._ex_na ?? "").toLowerCase().includes(search);
      });
    }

    // Sort newest first (examno descending)
    const sorted = [...valid].sort((a, b) =>
      ((b.examno as number) ?? 0) - ((a.examno as number) ?? 0)
    );

    const total = sorted.length;
    const paged = sorted.slice((page - 1) * limit, page * limit);

    res.json({ quizzes: paged.map(parseExam), total, page, limit });
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Failed to fetch quizzes");
    res.status(500).json({ error: "Failed to fetch quizzes" });
  }
});

// GET /api/quiz/:examId — fetch exam with ALL questions (actual count, no hardcode)
router.get("/quiz/:examId", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  try {
    const { examId } = req.params;

    const data = tncRows(await tncProtectedRequest("fe_ex", { examids: [examId], type: "with_label" }));

    if (data.length === 0) {
      res.status(404).json({ error: "Quiz not found" });
      return;
    }

    const exam = data[0];
    const quRefids = (exam.qu_refid as string[]) ?? [];
    const actualQuestionCount = quRefids.length;

    // Fetch ALL questions in parallel batches of 50 (no hardcoded cap)
    const BATCH_SIZE = 50;
    const batches: string[][] = [];
    for (let i = 0; i < actualQuestionCount; i += BATCH_SIZE) {
      batches.push(quRefids.slice(i, i + BATCH_SIZE));
    }

    const batchResults = await Promise.all(
      batches.map((ids) =>
        tncProtectedRequest("fe", { json: "*" }, { sch: "t_qu", cond: { "(row_id)": ids } })
      )
    );

    const questions = batchResults
      .flatMap((r) => (Array.isArray(r) ? (r as Record<string, unknown>[]) : []))
      .map(parseQuestion)
      .filter((q) => q.questionText.trim().length > 0);

    // Sort by questionNo if available, else preserve CRM order
    questions.sort((a, b) => {
      if (a.questionNo !== null && b.questionNo !== null) return a.questionNo - b.questionNo;
      return 0;
    });

    const examMeta = parseExam(exam);
    res.json({
      ...examMeta,
      questionCount: actualQuestionCount,
      questions,
    });
  } catch (err) {
    if (sendTncLoginRequired(res, err)) return;
    logger.error({ err }, "Failed to fetch quiz");
    res.status(500).json({ error: "Failed to fetch quiz" });
  }
});

// GET /api/firebase-stream/:fsId — proxy-stream a Firebase secured video to the browser
// Works with user email/password auth OR service account (no service account needed if email/pass set)
router.get("/firebase-stream/:fsId", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  const fsId = String(req.params.fsId);

  if (!isFirebaseConfigured()) {
    res.status(503).json({
      error: "Firebase not configured",
      options: {
        easy: "Set FIREBASE_USER_EMAIL + FIREBASE_USER_PASSWORD env vars (any TNC account)",
        advanced: "Set FIREBASE_SERVICE_ACCOUNT env var (service account JSON from Firebase Console)",
      },
    });
    return;
  }

  try {
    await streamFirebaseVideo(fsId, req.headers.range, res);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg === "no_auth") {
      res.status(503).json({ error: "Firebase auth failed — check credentials" });
    } else if (msg === "not_found") {
      res.status(404).json({ error: "Video not found in Firebase Storage" });
    } else if (msg.startsWith("upstream_")) {
      const status = Number(msg.slice("upstream_".length));
      res.status(Number.isInteger(status) && status >= 400 && status < 600 ? status : 502).json({
        error: "Firebase video request failed",
      });
    } else {
      logger.error({ err, fsId }, "Firebase stream failed");
      res.status(500).json({ error: "Stream failed" });
    }
  }
});

// GET /api/firebase-video/:fsId — get a direct download URL (service account only)
router.get("/firebase-video/:fsId", requireContentAccess, async (req: Request, res: Response): Promise<void> => {
  const fsId = String(req.params.fsId);
  if (!isServiceAccountConfigured()) {
    res.status(503).json({ error: "Requires FIREBASE_SERVICE_ACCOUNT. Use /api/firebase-stream/:fsId for email/password auth." });
    return;
  }
  try {
    const result = await getCachedFirebaseVideoUrl(fsId);
    if (!result) { res.status(404).json({ error: "Video not found" }); return; }
    res.json({ url: result.url, path: result.path });
  } catch (err) {
    logger.error({ err, fsId }, "Firebase video URL resolution failed");
    res.status(500).json({ error: "Failed to resolve Firebase video" });
  }
});

// POST /api/firebase-auth — test Firebase email/password sign-in
router.post("/firebase-auth", async (req: Request, res: Response): Promise<void> => {
  const { email, password } = req.body as { email?: string; password?: string };
  if (!email || !password) {
    res.status(400).json({ error: "email and password required" });
    return;
  }
  try {
    const tokens = await signInWithEmailPassword(email, password);
    res.json({ success: true, expiresAt: new Date(tokens.expiresAt).toISOString() });
  } catch (err) {
    res.status(401).json({ error: (err as Error).message });
  }
});

// GET /api/firebase-status — check what Firebase auth is configured
router.get("/firebase-status", (_req: Request, res: Response): void => {
  res.json({
    configured: isFirebaseConfigured(),
    method: isUserAuthConfigured() ? "email_password" : isServiceAccountConfigured() ? "service_account" : null,
    projectId: "team-nursing-classes-818e5",
    bucket: "team-nursing-classes-818e5.appspot.com",
    setup: isFirebaseConfigured() ? null : {
      option1: "Set FIREBASE_USER_EMAIL + FIREBASE_USER_PASSWORD (any TNC account email+password)",
      option2: "Set FIREBASE_SERVICE_ACCOUNT (service account JSON from Firebase Console)",
    },
  });
});

export default router;
