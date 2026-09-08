import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Whether `moduleUrl` is the script Node was asked to run, as opposed to a
 * module imported by it - or by a test. Entrypoints use it to keep their side
 * effects (process handlers, listening, exiting) out of plain imports, which
 * is what lets the bootstrap code be exercised under test.
 */
export function isDirectRun(moduleUrl: string, argv: readonly string[] = process.argv): boolean {
  const entry = argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(moduleUrl) === resolve(entry);
  } catch {
    return false;
  }
}
