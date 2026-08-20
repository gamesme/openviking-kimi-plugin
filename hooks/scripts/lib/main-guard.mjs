/**
 * Robust "am I the entry point?" check for hook scripts.
 *
 * A plain `fileURLToPath(import.meta.url) === process.argv[1]` breaks when
 * the invocation path and the module path resolve through different symlink
 * spellings (macOS /tmp → /private/tmp, symlinked plugin roots). Comparing
 * realpaths instead keeps the guard correct in those cases.
 *
 * Scripts that export reusable logic (auto-capture.mjs) MUST guard their
 * main() with this so importing them has no side effects.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
