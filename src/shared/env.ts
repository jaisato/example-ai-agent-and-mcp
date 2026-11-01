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

/**
 * Longest delay a Node timer holds: setTimeout, setInterval and
 * AbortSignal.timeout all store it as a signed 32-bit integer (about 24.8
 * days). Anything larger is not "a very long time" to them - it is replaced by
 * 1 ms, with nothing but a TimeoutOverflowWarning on stderr to say so.
 */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Like numberEnv, for a value that ends up as a timer delay in milliseconds.
 *
 * numberEnv lets any finite number through, and a timer turns one past
 * MAX_TIMER_MS into an immediate expiry: A2A_EXECUTOR_TIMEOUT_MS=3000000000,
 * written to mean "practically never", aborted every run a millisecond after it
 * started, and the same value on A2A_SHUTDOWN_TIMEOUT_MS forced the hard exit
 * before a single in-flight request could drain. The value is clamped instead,
 * which is the closest thing to what was asked for, and rounded to whole
 * milliseconds.
 */
export function durationEnv(raw: string | undefined, fallback: number, min = 1): number {
  return Math.min(Math.round(numberEnv(raw, fallback, min)), MAX_TIMER_MS);
}

/**
 * A TCP port from an environment variable: a whole number from 1 to 65535,
 * otherwise `fallback`. numberEnv alone accepted `4000.5` or `70000`, and the
 * agent then died at listen() with ERR_SOCKET_BAD_PORT - after it had already
 * spawned its MCP children and logged the bogus port in its public URL.
 */
export function portEnv(raw: string | undefined, fallback: number): number {
  const n = numberEnv(raw, fallback);
  return Number.isInteger(n) && n <= 65_535 ? n : fallback;
}
