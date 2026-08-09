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
