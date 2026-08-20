#!/usr/bin/env node

/**
 * SubagentStop Hook for Kimi Code.
 *
 * Fires when a subagent finishes. Regular in-subagent hooks never fire, so
 * this is the only place we can capture the subagent's turns. We locate its
 * wire.jsonl (agents/<subagent>/wire.jsonl under the session directory),
 * extract tier-1 parts (text + tool parts), and push to the isolated
 * ovSessionId created in subagent-start.mjs. An immediate commit runs so the
 * subagent's context is archived before the parent continues.
 *
 * Each subagent is written to a distinct OpenViking session derived from the
 * parent session id and the subagent id.
 */

import { unlink } from "node:fs/promises";
import { isPluginEnabled, loadConfig } from "./config.mjs";
import { createLogger } from "./debug-log.mjs";
import {
  commitSession,
  deriveOvSessionId,
  enqueuePendingDirectly,
  isBypassed,
  isRetryableFailure,
  makeFetchJSON,
} from "./lib/ov-session.mjs";
import { maybeDetach, readHookStdin } from "./lib/async-writer.mjs";
import { readJsonState, statePath } from "./lib/state.mjs";
import { findWireTranscript, readFullTranscript } from "./lib/transcript.mjs";
import { getEffectivePeerId } from "./lib/workspace-peer.mjs";
import { sendSessionMessages } from "./shared/batch-send.mjs";
import { extractSubagentId, subagentStateName } from "./subagent-start.mjs";

if (!isPluginEnabled()) {
  process.exit(0);
}

const cfg = loadConfig();
const { log, logError } = createLogger("subagent-stop");

function approve() {
  // Silent: stdout would be appended to the conversation context.
}

function peerIdFromSubagent(subagentId, state, sessionId, cwd) {
  if (cfg.peerId) return cfg.peerId;
  if (state?.peerId) return state.peerId;
  const effectivePeer = getEffectivePeerId(cfg, { sessionId, cwd });
  if (effectivePeer.peerId) return effectivePeer.peerId;
  return String(subagentId || "").replace(/[^A-Za-z0-9._-]/g, "-") || null;
}

async function pushTurns(ovSessionId, turns, { peerId = null, enqueueOnly = false } = {}) {
  const fetchJSON = makeFetchJSON(cfg);
  let ok = 0;
  let queued = 0;
  let failed = 0;
  let enqueueFailed = 0;
  const payloads = [];
  for (const turn of turns) {
    // Send structured parts: tool calls/results are dedicated `tool` parts, not
    // inlined into content, so the server can process them separately.
    const parts = (turn.parts || []).filter(
      (p) => p.type !== "text" || (p.text && p.text.trim()),
    );
    if (parts.length === 0) continue;
    const payload = { role: turn.role, parts };
    if (peerId) payload.peer_id = peerId;
    if (enqueueOnly) {
      const res = await enqueuePendingDirectly("addMessage", ovSessionId, payload);
      if (res.ok) queued++;
      else enqueueFailed++;
    } else {
      payloads.push(payload);
    }
  }
  if (!enqueueOnly) {
    const res = await sendSessionMessages(fetchJSON, ovSessionId, payloads, {
      enqueueOnRetryable: true,
    });
    ok = res.sent;
    queued = res.queued;
    failed = res.failed;
    enqueueFailed = res.enqueueFailed;
  }
  // Commit once at the end; subagents are short-lived, so threshold tracking
  // adds little value.
  let committed = false;
  let commitQueued = false;
  let commitTraceId = "";
  if (ok + queued > 0) {
    const commitRes = enqueueOnly
      ? await enqueuePendingDirectly("commitSession", ovSessionId, {})
      : await commitSession(fetchJSON, ovSessionId);
    committed = !enqueueOnly && commitRes.ok;
    commitQueued = enqueueOnly ? Boolean(commitRes.ok) : Boolean(commitRes.pendingQueued);
    commitTraceId = enqueueOnly ? "" : commitRes.traceId || commitRes.result?.trace_id || "";
    if (enqueueOnly && !commitRes.ok) enqueueFailed++;
    else if (!enqueueOnly && commitRes.pendingEnqueueFailed) enqueueFailed++;
  }
  return {
    ok,
    queued,
    failed,
    enqueueFailed,
    committed,
    commitQueued,
    commit_trace_id: commitTraceId || undefined,
  };
}

async function main() {
  // Write-path hook: gated by autoCapture so that disabling capture also
  // suppresses the subagent transcript push + commit.
  if (!cfg.autoCapture) {
    log("skip", { reason: "autoCapture disabled" });
    approve();
    return;
  }

  if (await maybeDetach(cfg, { approve })) return;

  let input = {};
  try {
    input = JSON.parse((await readHookStdin()) || "{}");
  } catch { /* best effort */ }

  if (cfg.debug) {
    log("stdin_keys", { keys: Object.keys(input || {}) });
  }
  const sessionId = input.session_id;
  const cwd = input.cwd;
  const subagentId = extractSubagentId(input);
  // Honor an explicit transcript path if a future Kimi version provides one.
  const explicitPath = typeof input.agent_transcript_path === "string" && input.agent_transcript_path
    ? input.agent_transcript_path
    : (typeof input.transcript_path === "string" ? input.transcript_path : "");

  if (!sessionId || !subagentId) {
    log("skip", { reason: "missing session_id or subagent id" });
    approve();
    return;
  }

  if (isBypassed(cfg, { sessionId, cwd })) {
    log("skip", { reason: "bypass_session_pattern" });
    approve();
    return;
  }

  // Prefer state from SubagentStart (may carry ovSessionId from config snapshot);
  // fall back to live derivation if state file is missing.
  const state = readJsonState(subagentStateName(subagentId));
  const ovSessionId = state?.ovSessionId || deriveOvSessionId(sessionId, `subagent:${subagentId}`);

  const transcriptPath = explicitPath
    || findWireTranscript({ sessionId, agentName: subagentId });
  if (!transcriptPath) {
    log("skip", { reason: "subagent wire.jsonl not found", subagentId });
    await unlink(statePath(subagentStateName(subagentId))).catch(() => {});
    approve();
    return;
  }

  let parsed;
  try {
    parsed = await readFullTranscript(transcriptPath, { toolMaxChars: cfg.captureToolMaxChars });
  } catch (err) {
    logError("transcript_read", err);
    approve();
    return;
  }

  const turns = parsed.turns;
  log("transcript_parse", {
    subagentId,
    ovSessionId,
    totalTurns: turns.length,
  });

  if (turns.length === 0) {
    await unlink(statePath(subagentStateName(subagentId))).catch(() => {});
    approve();
    return;
  }

  const peerId = peerIdFromSubagent(subagentId, state, sessionId, cwd);
  const health = await makeFetchJSON(cfg)("/health");
  let result;
  if (health.ok) {
    result = await pushTurns(ovSessionId, turns, { peerId });
  } else if (isRetryableFailure(health)) {
    logError("health_check", "server unreachable; enqueuing subagent capture");
    result = await pushTurns(ovSessionId, turns, { peerId, enqueueOnly: true });
  } else {
    logError("health_check", `non-retryable status ${health.status || "unknown"}`);
    approve();
    return;
  }
  log("push_turns", { ovSessionId, ...result });

  if (result.enqueueFailed > 0) {
    logError("pending_enqueue", "some turns failed to enqueue; state file retained");
    approve();
    return;
  }

  await unlink(statePath(subagentStateName(subagentId))).catch(() => {});
  approve();
}

main().catch((err) => { logError("uncaught", err); approve(); });
