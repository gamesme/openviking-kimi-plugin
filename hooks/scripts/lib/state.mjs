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
 * Pre-isolation legacy names fall into three ownership classes:
 *
 *   1. CLAIM BY PREFIX — "capture-" / "subagent-": verifiably kimi-only.
 *      Claude's per-session cursors live in tmpdir()/openviking-cc-capture-state
 *      (not this shared dir) and Grok's carry a grok- prefix, so anything in
 *      these families here was written by this plugin.
 *
 *   2. CLAIM ONLY WITH POSITIVE PROOF — the shared "last-*.json" snapshots:
 *      the Claude plugin writes the very same names, so the filename alone
 *      proves nothing (on 2026-08-20 a by-name claim moved Claude's
 *      last-capture.json / last-recall.json — cc_session_id and all — into
 *      the kimi- namespace). These are claimed only when the payload itself
 *      carries kimi ownership evidence (looksLikeKimiPayload).
 *
 *   3. NEVER CLAIM — daily-stats.json / context-face.json /
 *      recall-digest.json: no ownership markers exist in their payloads, so
 *      there is no way to prove who wrote them. Left in place; this plugin
 *      rebuilds its own kimi-prefixed copies on the next run. Losing one
 *      snapshot is harmless, claiming someone else's is not.
 */
const LEGACY_PREFIXES = ["capture-", "subagent-"];
const LEGACY_SNIFFED_NAMES = [
  "last-recall.json",
  "last-capture.json",
  "last-session-event.json",
];
/** The cwd-derived workspace-peer mechanism was abolished (D-1); its state is retired, not migrated. */
const RETIRED_PREFIXES = ["ws-peer-"];

/**
 * Positive proof that a JSON state payload belongs to this plugin:
 * a kimi_session_id field, or an ov_session_id with the kimi- session prefix.
 */
export function looksLikeKimiPayload(parsed) {
  if (!parsed || typeof parsed !== "object") return false;
  if (typeof parsed.kimi_session_id === "string" && parsed.kimi_session_id) return true;
  const ovId = parsed.ov_session_id || parsed.ovSessionId || "";
  return typeof ovId === "string" && ovId.startsWith(HOST_PREFIX);
}

/**
 * Positive proof that a JSON state payload belongs to ANOTHER harness:
 * a foreign `*_session_id` field (cc_session_id, grok_session_id, ...), or
 * an ov_session_id with a non-kimi prefix. Used on the read path so a file
 * that was mis-claimed in the past reads as absent instead of leaking
 * another host's snapshot into our status views.
 *
 * ov_session_id / ovSessionId are EXCLUDED from the generic `*_session_id`
 * scan: they match the suffix too, but the dedicated prefix check below is
 * their proper judge — our own payloads always carry ov_session_id with the
 * kimi- prefix, and scanning them generically misjudges every own snapshot
 * as foreign (HIGH-1).
 */
export function looksLikeForeignPayload(parsed) {
  if (!parsed || typeof parsed !== "object") return false;
  for (const key of Object.keys(parsed)) {
    if (key === "ov_session_id" || key === "ovSessionId") continue;
    if (key.endsWith("_session_id") && key !== "kimi_session_id") return true;
  }
  const ovId = parsed.ov_session_id || parsed.ovSessionId || "";
  return typeof ovId === "string" && ovId !== "" && !ovId.startsWith(HOST_PREFIX);
}

/** Names whose payloads are ownership-sniffed on both migrate and read. */
const SNIFFED_STATE_NAMES = new Set(
  LEGACY_SNIFFED_NAMES.map((name) => HOST_PREFIX + name),
);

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
 *   - ws-peer-*.json (retired)                     → park in kimi-retired/
 *   - capture- / subagent- families                → claim (kimi-only, see above)
 *   - last-*.json with positive kimi payload proof → claim
 *   - last-*.json without it                       → leave in place, untouched
 *   - anything else                                → leave in place, untouched
 * When the prefixed target already exists, the proven-kimi legacy copy is
 * parked in kimi-retired/ instead of overwriting (POSIX rename clobbers).
 * Nothing is ever deleted, and nothing is claimed without proof.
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

  const claim = (name) => {
    const target = join(STATE_DIR, HOST_PREFIX + name);
    if (existsSync(target)) {
      retire(name);
      return;
    }
    try {
      renameSync(join(STATE_DIR, name), target);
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
      if (LEGACY_PREFIXES.some((p) => name.startsWith(p))) {
        claim(name);
        continue;
      }
      if (LEGACY_SNIFFED_NAMES.includes(name)) {
        let parsed;
        try {
          parsed = JSON.parse(readFileSync(join(STATE_DIR, name), "utf-8"));
        } catch {
          continue; // unreadable — no proof, leave it alone
        }
        if (looksLikeKimiPayload(parsed)) claim(name);
        // No positive proof either way → not ours to touch. Leave in place.
      }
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
  // A mis-claimed snapshot holding another host's data reads as absent —
  // better to show "none yet" than someone else's numbers under our name.
  if (SNIFFED_STATE_NAMES.has(name) && looksLikeForeignPayload(parsed)) {
    return null;
  }
  return parsed;
}
