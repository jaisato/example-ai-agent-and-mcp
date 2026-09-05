/**
 * Parse a numeric environment variable, falling back to `fallback` when the
 * value is missing, blank, non-numeric, or below `min`. This keeps `NaN` from
 * leaking into config — e.g. `AbortSignal.timeout(NaN)` throwing, `max_tokens:
 * NaN` failing at the API, or `userText.length > NaN` silently disabling a limit.
 */
export function numberEnv(raw: string | undefined, fallback: number, min = 1): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * Parse Express's `trust proxy` setting from an environment variable: `true`
 * or `false`, a hop count (`1`), or anything else verbatim - a subnet list or
 * keyword such as `loopback, 10.0.0.0/8`. Unset or blank means "leave the
 * Express default" (off), which is right when nothing sits in front of the
 * agent: trusting X-Forwarded-For there lets any caller pick its own rate-limit
 * bucket.
 */
export function trustProxyEnv(raw: string | undefined): boolean | number | string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value === "") return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}
