import { getSupabaseAdmin, isSupabaseConfigured } from "./supabase-server";
import { supabaseRequest } from "./supabase-rest";
import { getPeriodStart, getPeriodStartDateString, type LeaderboardPeriod } from "./leaderboard-period";

function ensureClient() {
  if (!isSupabaseConfigured()) throw new Error("Supabase not configured on server");
  return getSupabaseAdmin();
}

export interface StudySessionSummary {
  telegramId: string;
  firstName: string;
  username: string | null;
  avatarUrl: string | null;
  adminRole: "admin" | "super_admin" | null;
  seconds: number;
  sessions: number;
}

export interface WebsiteStudyHeartbeat {
  visitorId: string;
  visitorName: string;
  avatarUrl: string | null;
  sessionId: string;
  seconds: number;
}

interface RawLeaderboardRow {
  participant_id: number | string;
  first_name: string;
  username: string | null;
  avatar_url: string | null;
  seconds: number;
  sessions: number;
}

const GOOGLE_MARKER = "google_";
const SUPER_ADMIN_EMAIL = "shashanksv2009@gmail.com";
const DAILY_PAGE_SIZE = 1000;
const DAILY_MAX_ROWS = 50_000;

/**
 * Website participants are stored either as `google_<supabase user id>` or
 * `web_google_<supabase user id>` depending on the deployed schema, so both
 * prefixes are accepted here.
 */
function isGoogleParticipant(participantId: string): boolean {
  return participantId.includes(GOOGLE_MARKER);
}

function googleUserId(participantId: string): string | null {
  const index = participantId.indexOf(GOOGLE_MARKER);
  if (index < 0) return null;
  return participantId.slice(index + GOOGLE_MARKER.length) || null;
}

/**
 * The all-time leaderboard view prefixes website rows with `web_` and Telegram
 * rows with `telegram_`. Stripping that prefix gives the raw participant id
 * that the daily rollup stores, so the same person keeps one row key on every
 * leaderboard tab.
 */
function canonicalParticipantId(participantId: string): string {
  if (participantId.startsWith("web_")) return participantId.slice("web_".length);
  if (participantId.startsWith("telegram_")) return participantId.slice("telegram_".length);
  return participantId;
}

export async function recordStudyHeartbeat(input: {
  telegramId: number;
  sessionId: string;
  seconds: number;
}): Promise<void> {
  const seconds = Math.min(Math.max(Math.round(input.seconds), 0), 300);
  if (!seconds) return;
  const supabase = ensureClient();
  const { error } = await supabase.rpc("record_study_time", {
    p_telegram_id: input.telegramId,
    p_session_id: input.sessionId,
    p_seconds: seconds,
  });
  if (error) throw error;
  await recordDailyRollup({
    participantId: String(input.telegramId),
    firstName: null,
    username: null,
    avatarUrl: null,
    sessionId: input.sessionId,
    seconds,
    isTelegram: true,
  });
}

export async function recordWebsiteStudyHeartbeat(input: WebsiteStudyHeartbeat): Promise<void> {
  const seconds = Math.min(Math.max(Math.round(input.seconds), 0), 300);
  const visitorId = input.visitorId.trim().slice(0, 120);
  const visitorName = input.visitorName.trim().slice(0, 80);
  if (!seconds || !visitorId || !visitorName || !input.sessionId) return;
  await supabaseRequest("rpc/record_website_study_time", {
    method: "POST",
    body: JSON.stringify({
      p_visitor_id: visitorId,
      p_visitor_name: visitorName,
      p_avatar_url: input.avatarUrl,
      p_session_id: input.sessionId,
      p_seconds: seconds,
    }),
  });
  await recordDailyRollup({
    participantId: visitorId,
    firstName: visitorName,
    username: null,
    avatarUrl: input.avatarUrl,
    sessionId: input.sessionId,
    seconds,
    isTelegram: false,
  });
}

/**
 * Appends the heartbeat to the per-IST-day rollup table used by the daily,
 * weekly and monthly leaderboards. The helper is optional: when the table or
 * the RPC is not installed the leaderboard falls back to aggregating the raw
 * study sessions, so a missing migration never breaks study tracking.
 */
async function recordDailyRollup(input: {
  participantId: string;
  firstName: string | null;
  username: string | null;
  avatarUrl: string | null;
  sessionId: string;
  seconds: number;
  isTelegram: boolean;
}): Promise<void> {
  try {
    await supabaseRequest("rpc/record_study_daily", {
      method: "POST",
      body: JSON.stringify({
        p_participant_id: input.participantId,
        p_first_name: input.firstName,
        p_username: input.username,
        p_avatar_url: input.avatarUrl,
        p_session_id: input.sessionId,
        p_seconds: input.seconds,
        p_is_telegram: input.isTelegram,
      }),
    });
  } catch {
    // The daily rollup migration is optional.
  }
}

async function loadAdminRoles(): Promise<{ profileById: Map<string, string>; adminIds: Set<string> }> {
  let profileById = new Map<string, string>();
  let adminIds = new Set<string>();
  try {
    const [profiles, admins] = await Promise.all([
      supabaseRequest<Array<{ user_id: string; email: string }>>("site_access?select=user_id,email&limit=1000"),
      supabaseRequest<Array<{ user_id: string }>>("site_admins?select=user_id&limit=1000"),
    ]);
    profileById = new Map(profiles.map((profile) => [profile.user_id, profile.email.toLowerCase()]));
    adminIds = new Set(admins.map((admin) => admin.user_id));
  } catch {
    // Leaderboard study data remains available if the optional role lookup fails.
  }
  return { profileById, adminIds };
}

function resolveAdminRole(
  participantId: string,
  profileById: Map<string, string>,
  adminIds: Set<string>,
): "admin" | "super_admin" | null {
  const userId = googleUserId(participantId);
  if (!userId) return null;
  const email = profileById.get(userId);
  return email === SUPER_ADMIN_EMAIL ? "super_admin" : adminIds.has(userId) ? "admin" : null;
}

function toSummaries(
  rows: RawLeaderboardRow[],
  googleOnly: boolean,
  profileById: Map<string, string>,
  adminIds: Set<string>,
): StudySessionSummary[] {
  const filtered = googleOnly
    ? rows.filter((row) => isGoogleParticipant(String(row.participant_id)))
    : rows;
  return filtered.map((row) => {
    const participantId = String(row.participant_id);
    return {
      telegramId: participantId,
      firstName: row.first_name,
      username: row.username,
      avatarUrl: row.avatar_url,
      adminRole: resolveAdminRole(participantId, profileById, adminIds),
      seconds: Number(row.seconds) || 0,
      sessions: Number(row.sessions) || 0,
    };
  });
}

async function getAllTimeLeaderboard(
  limit: number,
  googleOnly: boolean,
): Promise<StudySessionSummary[]> {
  const maxRows = Math.min(limit, 100);
  const queryLimit = googleOnly ? 1000 : maxRows;
  try {
    const queriedRows = await supabaseRequest<RawLeaderboardRow[]>(
      `study_leaderboard?select=participant_id,first_name,username,avatar_url,seconds,sessions&order=seconds.desc&limit=${queryLimit}`,
    );
    const rows = googleOnly
      ? queriedRows.filter((row) => isGoogleParticipant(String(row.participant_id))).slice(0, maxRows)
      : queriedRows;
    const { profileById, adminIds } = await loadAdminRoles();
    return toSummaries(rows, false, profileById, adminIds);
  } catch {
    if (googleOnly) return [];
    const [legacyRows, sessionRows] = await Promise.all([
      supabaseRequest<Array<{
        telegram_id: number | string;
        first_name: string;
        username: string | null;
        seconds: number;
      }>>(`study_leaderboard?select=telegram_id,first_name,username,seconds&order=seconds.desc&limit=${maxRows}`),
      supabaseRequest<Array<{ telegram_id: number | string }>>("study_sessions?select=telegram_id"),
    ]);
    const sessionCounts = new Map<string, number>();
    for (const session of sessionRows) {
      const telegramId = String(session.telegram_id);
      sessionCounts.set(telegramId, (sessionCounts.get(telegramId) ?? 0) + 1);
    }
    return legacyRows.map((row) => ({
      telegramId: `telegram_${row.telegram_id}`,
      firstName: row.first_name,
      username: row.username,
      avatarUrl: null,
      adminRole: null,
      seconds: Number(row.seconds),
      sessions: sessionCounts.get(String(row.telegram_id)) ?? 0,
    }));
  }
}

interface DailyRollupRow {
  participant_id: string;
  study_date: string;
  first_name: string;
  username: string | null;
  avatar_url: string | null;
  seconds: number;
  session_ids: string[] | null;
}

/**
 * Aggregates the per-IST-day rollup table for the requested window.
 */
async function getPeriodLeaderboardFromDailyRollup(
  limit: number,
  period: LeaderboardPeriod,
  googleOnly: boolean,
): Promise<StudySessionSummary[]> {
  const start = getPeriodStart(period);
  if (!start) return [];
  const startDate = getPeriodStartDateString(period);
  if (!startDate) return [];

  const rows = await supabaseRequest<DailyRollupRow[]>(
    `study_daily_totals?select=participant_id,study_date,first_name,username,avatar_url,seconds,session_ids&study_date=gte.${startDate}&order=seconds.desc&limit=${DAILY_MAX_ROWS}`,
  );
  if (!Array.isArray(rows) || rows.length === 0) return [];

  interface Bucket {
    participantId: string;
    firstName: string;
    username: string | null;
    avatarUrl: string | null;
    seconds: number;
    sessionIds: Set<string>;
    latestDate: number;
  }

  const buckets = new Map<string, Bucket>();
  for (const row of rows) {
    const participantId = String(row.participant_id);
    const seconds = Number(row.seconds) || 0;
    if (!seconds) continue;
    const dateValue = Date.parse(`${row.study_date}T00:00:00Z`) || 0;
    let bucket = buckets.get(participantId);
    if (!bucket) {
      bucket = {
        participantId,
        firstName: row.first_name || "Student",
        username: row.username ?? null,
        avatarUrl: row.avatar_url ?? null,
        seconds: 0,
        sessionIds: new Set<string>(),
        latestDate: 0,
      };
      buckets.set(participantId, bucket);
    }
    bucket.seconds += seconds;
    for (const sessionId of row.session_ids ?? []) {
      if (sessionId) bucket.sessionIds.add(sessionId);
    }
    if (dateValue >= bucket.latestDate) {
      bucket.latestDate = dateValue;
      if (row.first_name) bucket.firstName = row.first_name;
      if (row.username) bucket.username = row.username;
      if (row.avatar_url) bucket.avatarUrl = row.avatar_url;
    }
  }

  const summaries: RawLeaderboardRow[] = [...buckets.values()]
    .map((bucket) => ({
      participant_id: bucket.participantId,
      first_name: bucket.firstName || "Student",
      username: bucket.username,
      avatar_url: bucket.avatarUrl,
      seconds: bucket.seconds,
      sessions: bucket.sessionIds.size,
    }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, Math.min(limit, 100));

  const { profileById, adminIds } = await loadAdminRoles();
  return toSummaries(summaries, googleOnly, profileById, adminIds);
}

interface StudySessionRow {
  participant_id: string;
  first_name: string;
  username: string | null;
  avatar_url: string | null;
  seconds: number;
  session_id: string;
  created_at: string;
}

/**
 * Fallback aggregation straight from the raw study sessions when the daily
 * rollup table is not installed. Sessions are attributed to the IST day they
 * were started on.
 */
async function getPeriodLeaderboardFromSessions(
  limit: number,
  period: LeaderboardPeriod,
  googleOnly: boolean,
): Promise<StudySessionSummary[]> {
  const start = getPeriodStart(period);
  if (!start) return [];
  const startIso = start.toISOString();

  const rows: StudySessionRow[] = [];
  let offset = 0;
  while (rows.length < DAILY_MAX_ROWS) {
    const page = await supabaseRequest<StudySessionRow[]>(
      `study_sessions?select=participant_id,first_name,username,avatar_url,seconds,session_id,created_at&created_at=gte.${encodeURIComponent(startIso)}&order=created_at.desc&limit=${DAILY_PAGE_SIZE}&offset=${offset}`,
    );
    if (!Array.isArray(page) || page.length === 0) break;
    rows.push(...page);
    if (page.length < DAILY_PAGE_SIZE) break;
    offset += DAILY_PAGE_SIZE;
  }

  interface Bucket {
    participantId: string;
    firstName: string;
    username: string | null;
    avatarUrl: string | null;
    seconds: number;
    sessionIds: Set<string>;
    latestAt: number;
  }

  const buckets = new Map<string, Bucket>();
  for (const row of rows) {
    const participantId = String(row.participant_id);
    const seconds = Number(row.seconds) || 0;
    if (!seconds) continue;
    const createdAt = Date.parse(row.created_at) || 0;
    let bucket = buckets.get(participantId);
    if (!bucket) {
      bucket = {
        participantId,
        firstName: row.first_name,
        username: row.username,
        avatarUrl: row.avatar_url,
        seconds: 0,
        sessionIds: new Set<string>(),
        latestAt: createdAt,
      };
      buckets.set(participantId, bucket);
    }
    bucket.seconds += seconds;
    if (row.session_id) bucket.sessionIds.add(row.session_id);
    if (createdAt >= bucket.latestAt) {
      bucket.latestAt = createdAt;
      if (row.first_name) bucket.firstName = row.first_name;
      if (row.username) bucket.username = row.username;
      if (row.avatar_url) bucket.avatarUrl = row.avatar_url;
    }
  }

  const summaries: RawLeaderboardRow[] = [...buckets.values()]
    .map((bucket) => ({
      participant_id: bucket.participantId,
      first_name: bucket.firstName || "Student",
      username: bucket.username,
      avatar_url: bucket.avatarUrl,
      seconds: bucket.seconds,
      sessions: bucket.sessionIds.size,
    }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, Math.min(limit, 100));

  const { profileById, adminIds } = await loadAdminRoles();
  return toSummaries(summaries, googleOnly, profileById, adminIds);
}

async function getPeriodLeaderboardLegacy(
  limit: number,
  period: LeaderboardPeriod,
  googleOnly: boolean,
): Promise<StudySessionSummary[]> {
  const start = getPeriodStart(period);
  if (!start) return [];
  const startDate = getPeriodStartDateString(period);
  if (!startDate) return [];

  interface LegacySession {
    telegram_id?: number | string;
    first_name?: string | null;
    username?: string | null;
    seconds?: number;
    session_id?: string | null;
  }
  interface LegacyWebsiteSession {
    visitor_id?: string | null;
    visitor_name?: string | null;
    avatar_url?: string | null;
    seconds?: number;
    session_id?: string | null;
  }

  const [telegramRows, websiteRows] = await Promise.all([
    supabaseRequest<LegacySession[]>(
      `study_sessions?select=telegram_id,first_name,username,seconds,session_id&study_date=gte.${startDate}`,
    ),
    supabaseRequest<LegacyWebsiteSession[]>(
      `website_study_sessions?select=visitor_id,visitor_name,avatar_url,seconds,session_id&study_date=gte.${startDate}`,
    ),
  ]);

  interface Bucket {
    participantId: string;
    firstName: string;
    username: string | null;
    avatarUrl: string | null;
    seconds: number;
    sessionIds: Set<string>;
  }
  const buckets = new Map<string, Bucket>();
  const upsert = (
    participantId: string,
    firstName: string,
    username: string | null,
    avatarUrl: string | null,
    seconds: number,
    sessionId: string | null,
  ) => {
    let bucket = buckets.get(participantId);
    if (!bucket) {
      bucket = {
        participantId,
        firstName,
        username,
        avatarUrl,
        seconds: 0,
        sessionIds: new Set<string>(),
      };
      buckets.set(participantId, bucket);
    }
    bucket.seconds += seconds;
    if (sessionId) bucket.sessionIds.add(sessionId);
    if (firstName) bucket.firstName = firstName;
    if (username) bucket.username = username;
    if (avatarUrl) bucket.avatarUrl = avatarUrl;
  };

  for (const row of telegramRows ?? []) {
    const seconds = Number(row.seconds) || 0;
    if (!seconds) continue;
    upsert(
      `telegram_${row.telegram_id}`,
      row.first_name || "Student",
      row.username ?? null,
      null,
      seconds,
      row.session_id ?? null,
    );
  }
  for (const row of websiteRows ?? []) {
    const seconds = Number(row.seconds) || 0;
    if (!seconds || !row.visitor_id) continue;
    upsert(
      `web_${row.visitor_id}`,
      row.visitor_name || "Website Student",
      null,
      row.avatar_url ?? null,
      seconds,
      row.session_id ?? null,
    );
  }

  const summaries: RawLeaderboardRow[] = [...buckets.values()]
    .map((bucket) => ({
      participant_id: bucket.participantId,
      first_name: bucket.firstName || "Student",
      username: bucket.username,
      avatar_url: bucket.avatarUrl,
      seconds: bucket.seconds,
      sessions: bucket.sessionIds.size,
    }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, Math.min(limit, 100));

  const { profileById, adminIds } = await loadAdminRoles();
  return toSummaries(summaries, googleOnly, profileById, adminIds);
}

async function getPeriodLeaderboard(
  limit: number,
  period: LeaderboardPeriod,
  googleOnly: boolean,
): Promise<StudySessionSummary[]> {
  let lastError: unknown = null;

  try {
    const rows = await getPeriodLeaderboardFromDailyRollup(limit, period, googleOnly);
    return rows;
  } catch (err) {
    // The daily rollup table is not installed; fall back to raw sessions.
    lastError = err;
  }

  try {
    const rows = await getPeriodLeaderboardFromSessions(limit, period, googleOnly);
    return rows;
  } catch (err) {
    lastError = err;
  }

  try {
    return await getPeriodLeaderboardLegacy(limit, period, googleOnly);
  } catch (err) {
    lastError = err;
  }

  if (googleOnly) return [];
  throw lastError instanceof Error ? lastError : new Error("Failed to fetch leaderboard");
}

export async function getLeaderboard(
  limit = 20,
  options: { googleOnly?: boolean; period?: LeaderboardPeriod } = {},
): Promise<StudySessionSummary[]> {
  const period: LeaderboardPeriod = options.period ?? "alltime";
  if (period === "alltime") return getAllTimeLeaderboard(limit, options.googleOnly === true);
  return getPeriodLeaderboard(limit, period, options.googleOnly === true);
}
