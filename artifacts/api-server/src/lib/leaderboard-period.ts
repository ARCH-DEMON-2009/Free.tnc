export type LeaderboardPeriod = "daily" | "weekly" | "monthly" | "alltime";

export const LEADERBOARD_PERIODS: LeaderboardPeriod[] = ["daily", "weekly", "monthly", "alltime"];

const IST_OFFSET_MINUTES = 330;

export function parseLeaderboardPeriod(value: unknown): LeaderboardPeriod | null {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "day" || normalized === "daily") return "daily";
  if (normalized === "week" || normalized === "weekly") return "weekly";
  if (normalized === "month" || normalized === "monthly") return "monthly";
  if (normalized === "all" || normalized === "alltime" || normalized === "all_time") return "alltime";
  return null;
}

function istDateParts(date: Date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MINUTES * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  };
}

/**
 * Start of the current leaderboard window in UTC, using Indian Standard Time
 * (UTC+05:30) boundaries. Daily resets at 00:00 IST, weekly starts Monday
 * 00:00 IST, monthly starts on the 1st at 00:00 IST.
 */
export function getPeriodStart(period: LeaderboardPeriod, now: Date = new Date()): Date | null {
  if (period === "alltime") return null;
  const { year, month, day, weekday } = istDateParts(now);
  if (period === "daily") {
    return new Date(Date.UTC(year, month, day) - IST_OFFSET_MINUTES * 60_000);
  }
  if (period === "weekly") {
    const daysSinceMonday = (weekday + 6) % 7;
    return new Date(Date.UTC(year, month, day - daysSinceMonday) - IST_OFFSET_MINUTES * 60_000);
  }
  if (period === "monthly") {
    return new Date(Date.UTC(year, month, 1) - IST_OFFSET_MINUTES * 60_000);
  }
  return null;
}

/**
 * IST calendar date (YYYY-MM-DD) of the start of the given window. Used for
 * legacy `study_date` columns which are plain dates.
 */
export function getPeriodStartDateString(period: LeaderboardPeriod, now: Date = new Date()): string | null {
  const start = getPeriodStart(period, now);
  if (!start) return null;
  const shifted = new Date(start.getTime() + IST_OFFSET_MINUTES * 60_000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function getPeriodResetAt(period: LeaderboardPeriod, now: Date = new Date()): Date | null {
  if (period === "alltime") return null;
  const { year, month, day, weekday } = istDateParts(now);
  if (period === "daily") {
    return new Date(Date.UTC(year, month, day + 1) - IST_OFFSET_MINUTES * 60_000);
  }
  if (period === "weekly") {
    const daysSinceMonday = (weekday + 6) % 7;
    return new Date(Date.UTC(year, month, day - daysSinceMonday + 7) - IST_OFFSET_MINUTES * 60_000);
  }
  if (period === "monthly") {
    return new Date(Date.UTC(year, month + 1, 1) - IST_OFFSET_MINUTES * 60_000);
  }
  return null;
}
