/**
 * Plugin state files under ~/.openviking/state/.
 *
 * Hooks (auto-recall, auto-capture) write small JSON snapshots here so the
 * /ov status report can render up-to-date info without making network calls
 * for things only the hook knows (last recall stats, pending capture count).
 *
 * Host isolation: ~/.openviking/state/ is shared with the Claude / Grok /
 * Codex OpenViking plugins, and Kimi Code does NOT provide a per-plugin data
 * directory (verified against the 0.38.0 binary: hook processes only get
 * KIMI_CODE_HOME and KIMI_PLUGIN_ROOT in env). Every file this plugin writes
 * therefore carries the "kimi-" host prefix (the Grok plugin's grok-* files
 * set the precedent). migrateLegacyState() below moves the pre-isolation
 * unprefixed files onto their prefixed names, losslessly, on first run.
 *
 * Atomic write: temp file + rename, so readers never see a half-written
 * file. Stale entries (older than maxAgeMs) read as null.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const OV_HOME = process.env.OPENVIKING_HOME && process.env.OPENVIKING_HOME.trim()
  ? process.env.OPENVIKING_HOME.replace(/^~(?=$|\/)/, homedir())
  : join(homedir(), ".openviking");
export const STATE_DIR = join(OV_HOME, "state");

/** Host prefix every state file of this plugin must carry. */
export const HOST_PREFIX = "kimi-";

/** Retired files (e.g. the abolished ws-peer mechanism) are parked here. */
const RETIRED_DIR = "kimi-retired";

/**
 * Pre-isolation files this plugin used to write without a host prefix.
 * Exact names map to `${HOST_PREFIX}<name>`; prefixes cover the per-session
 * and per-subagent families. Anything matched here was unambiguously written
 * by this plugin (the Claude plugin writes the same names — it recreates its
 * own on its next run, so claiming them loses nothing).
 */
const LEGACY_EXACT_NAMES = [
  "last-recall.json",
  "last-capture.json",
  "last-session-event.json",
  "daily-stats.json",
  "context-face.json",
  "recall-digest.json",
];
const LEGACY_PREFIXES = ["capture-", "subagent-"];
/** The cwd-derived workspace-peer mechanism was abolished (D-1); its state is retired, not migrated. */
const RETIRED_PREFIXES = ["ws-peer-"];

function ensureDir() {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
  } catch { /* best effort — caller will see write failure */ }
}

/**
 * One-shot, idempotent, fail-open migration of pre-isolation state files.
 * Runs at module load; rename(2) is atomic, so a crash mid-migration leaves
 * every file intact under either its old or its new name.
 *
 * Rules per legacy file:
 *   - prefixed target missing        → rename legacy onto the target
 *   - prefixed target already exists → park the legacy copy in kimi-retired/
 *   - ws-peer-*.json (retired)       → park in kimi-retired/
 * Nothing is ever deleted.
 */
export function migrateLegacyState() {
  let entries;
  try {
    entries = readdirSync(STATE_DIR, { withFileTypes: true });
  } catch {
    return; // no state dir yet — nothing to migrate
  }

  const retire = (name) => {
    try {
      mkdirSync(join(STATE_DIR, RETIRED_DIR), { recursive: true });
      renameSync(join(STATE_DIR, name), join(STATE_DIR, RETIRED_DIR, name));
    } catch { /* best effort */ }
  };

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    try {
      if (RETIRED_PREFIXES.some((p) => name.startsWith(p))) {
        retire(name);
        continue;
      }
      const isLegacy = LEGACY_EXACT_NAMES.includes(name)
        || LEGACY_PREFIXES.some((p) => name.startsWith(p));
      if (!isLegacy) continue;
      const target = join(STATE_DIR, HOST_PREFIX + name);
      if (existsSync(target)) {
        // Prefixed target already has data — park the legacy copy instead of
        // overwriting (POSIX rename would silently clobber the target).
        retire(name);
        continue;
      }
      renameSync(join(STATE_DIR, name), target);
    } catch { /* best effort per file */ }
  }
}

migrateLegacyState();

export function statePath(name) {
  return join(STATE_DIR, name);
}

export function writeJsonState(name, payload) {
  ensureDir();
  const target = statePath(name);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ ...payload, ts: payload?.ts ?? Date.now() }));
    renameSync(tmp, target);
  } catch { /* best effort: statusline tolerates missing files */ }
}

export function readJsonState(name, { maxAgeMs } = {}) {
  let raw;
  try {
    raw = readFileSync(statePath(name), "utf-8");
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (maxAgeMs && typeof parsed?.ts === "number" && Date.now() - parsed.ts > maxAgeMs) {
    return null;
  }
  return parsed;
}
