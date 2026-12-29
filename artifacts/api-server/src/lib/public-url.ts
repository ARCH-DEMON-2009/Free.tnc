const CANONICAL_PUBLIC_URL = "https://tncc.sunlo.xyz";

const BLOCKED_HOST_SUFFIXES = ["onrender.com"];
const BLOCKED_EXACT_HOSTS = new Set(["courses.tncnursing.site", "tnc.zxkai.xyz"]);

function isBlockedHost(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    if (BLOCKED_EXACT_HOSTS.has(host)) return true;
    return BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return true;
  }
}

function normalizeCandidate(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (isBlockedHost(withScheme)) return null;
  return withScheme.replace(/\/+$/, "");
}

/**
 * Resolve the public base URL used for links shown to users (verification
 * short links, bot buttons, redirects). Deliberately ignores RENDER_URL so a
 * stale onrender.com host can never leak back into user-facing links.
 */
export function resolvePublicBaseUrl(): string {
  const candidates = [
    process.env.PUBLIC_BASE_URL,
    process.env.PUBLIC_APP_URL,
    process.env.APP_URL,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeCandidate(candidate);
    if (normalized) return normalized;
  }
  return CANONICAL_PUBLIC_URL;
}

export { CANONICAL_PUBLIC_URL };
