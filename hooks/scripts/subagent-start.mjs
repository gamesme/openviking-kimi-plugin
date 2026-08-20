#!/usr/bin/env node

/**
 * SubagentStart Hook for Kimi Code.
 *
 * Fires when the parent session spawns a subagent. The Kimi payload field for
 * the subagent name is not documented, so it is read defensively
 * (agent_id / agent_name / subagent_name); the hook `matcher` also carries it.
 *
 * We do two things:
 *   1. Derive a distinct ovSessionId for the subagent so its messages land
 *      in their own OV session (parent and subagent memories don't mix).
 *   2. Persist a small state record so SubagentStop can replay the subagent
 *      wire.jsonl into the correct ovSessionId.
 *
 * Regular in-subagent hooks (PreToolUse, UserPromptSubmit, Stop) do NOT
 * fire — SubagentStart/Stop are the only two events we see for subagents.
 */

import { fileURLToPath } from "node:url";
import { isPluginEnabled, loadConfig } from "./config.mjs";
import { createLogger } from "./debug-log.mjs";
import { deriveOvSessionId, isBypassed } from "./lib/ov-session.mjs";
import { writeJsonState } from "./lib/state.mjs";
import { getEffectivePeerId } from "./lib/workspace-peer.mjs";

// Lazy config/logger so importing this module (from subagent-stop.mjs) has no
// side effects; they are only initialized on direct execution.
let _cfg = null;
let _logger = null;
function cfg() {
  if (!_cfg) _cfg = loadConfig();
  return _cfg;
}
function logger() {
  if (!_logger) _logger = createLogger("subagent-start");
  return _logger;
}

function approve() {
  // Silent: stdout would be appended to the conversation context.
}

export function subagentStateName(subagentId) {
  const safe = String(subagentId).replace(/[^a-zA-Z0-9_-]/g, "_");
  return `subagent-${safe}.json`;
}

/** Defensive extraction of the subagent id/name from the hook payload. */
export function extractSubagentId(input = {}) {
  return input.agent_id
    || input.agent_name
    || input.subagent_name
    || input.subagent_id
    || input.agent
    || "";
}

async function main() {
  if (!isPluginEnabled()) {
    process.exit(0);
  }
  const config = cfg();
  const { log, logError } = logger();

  // Paired with subagent-stop.mjs (a write path): when capture is off the
  // stop hook will skip, so there's no point stashing start state either.
  if (!config.autoCapture) {
    log("skip", { reason: "autoCapture disabled" });
    approve();
    return;
  }

  let input = {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  } catch { /* best effort */ }

  if (config.debug) {
    log("stdin_keys", { keys: Object.keys(input || {}) });
  }
  const sessionId = input.session_id;
  const subagentId = extractSubagentId(input);
  const cwd = input.cwd;
  const effectivePeer = getEffectivePeerId(config, { sessionId, cwd });

  if (!sessionId || !subagentId) {
    log("skip", { reason: "missing session_id or subagent id" });
    approve();
    return;
  }

  if (isBypassed(config, { sessionId, cwd })) {
    log("skip", { reason: "bypass_session_pattern" });
    approve();
    return;
  }

  // Isolated ovSessionId: append the subagent id so the subagent has its
  // own OV session distinct from the parent.
  const ovSessionId = deriveOvSessionId(sessionId, `subagent:${subagentId}`);

  writeJsonState(subagentStateName(subagentId), {
    parentSessionId: sessionId,
    subagentId,
    ovSessionId,
    peerId: effectivePeer.peerId,
    peerSource: effectivePeer.source,
    startedAt: Date.now(),
  });

  log("start", { subagentId, ovSessionId, peerSource: effectivePeer.source });
  approve();
}

function runMain() {
  const { logError } = logger();
  main().catch((err) => { logError("uncaught", err); approve(); });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runMain();
}
