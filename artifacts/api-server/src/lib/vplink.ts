import { logger } from "./logger";

/**
 * VPLINK URL-shortening client.
 *
 * API: GET https://vplink.in/api?api=<key>&url=<destination>&alias=<alias>
 * JSON response: { "status": "success", "shortenedUrl": "https://vplink.in/xxxxx" }
 *
 * The API key is server-only. It is never sent to the browser and never
 * logged. All calls have a hard timeout and a single controlled retry.
 */

const VPLINK_BASE = "https://vplink.in/api";
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RETRIES = 1;

export interface ShortenResult {
  ok: boolean;
  shortenedUrl: string | null;
  error?: string;
}

function isVplinkConfigured(): boolean {
  return Boolean(process.env.VPLINK_API_KEY);
}

function isValidShortenedUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname === "vplink.in";
  } catch {
    return false;
  }
}

async function shortenOnce(destination: string, alias: string): Promise<string> {
  const url = new URL(VPLINK_BASE);
  url.searchParams.set("api", process.env.VPLINK_API_KEY!);
  url.searchParams.set("url", destination);
  url.searchParams.set("alias", alias);

  const response = await fetch(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`VPLINK HTTP ${response.status}`);
  }

  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("VPLINK returned a non-JSON response");
  }

  if (!payload || typeof payload !== "object") {
    throw new Error("VPLINK returned an unexpected payload");
  }

  const record = payload as Record<string, unknown>;
  if (record.status !== "success") {
    throw new Error(`VPLINK error: ${String(record.error ?? record.message ?? "unknown")}`);
  }

  const shortened = typeof record.shortenedUrl === "string" ? record.shortenedUrl : null;
  if (!shortened || !isValidShortenedUrl(shortened)) {
    throw new Error("VPLINK returned an invalid shortened URL");
  }

  return shortened;
}

/**
 * Shorten a destination URL. Returns { ok: false } when VPLINK is not
 * configured or every attempt fails, so callers can degrade gracefully.
 */
export async function shortenUrl(destination: string, alias: string): Promise<ShortenResult> {
  if (!isVplinkConfigured()) {
    return { ok: false, shortenedUrl: null, error: "VPLINK_API_KEY is not configured" };
  }

  let lastError = "";
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const shortened = await shortenOnce(destination, alias);
      return { ok: true, shortenedUrl: shortened };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "VPLINK request failed";
      if (attempt < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
  }

  logger.error({ err: lastError }, "VPLINK shortening failed");
  return { ok: false, shortenedUrl: null, error: lastError };
}

export function isVplinkReady(): boolean {
  return isVplinkConfigured();
}
