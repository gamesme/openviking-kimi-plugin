#!/usr/bin/env node

/**
 * Auto-Capture Hook Script for Kimi Code
 *
 * Triggered by the Stop hook.
 * Locates the session's wire.jsonl from the payload's session_id → extracts
 * INCREMENTAL new turns since last capture (byte-offset based) → pushes them
 * to a PERSISTENT per-Kimi-session OpenViking session.
 *
 * Unlike the previous one-shot model (create→add→extract→delete every Stop),
 * this keeps a stable ovSessionId derived from the Kimi session_id. OV's own
 * auto_commit_threshold (openviking/session/session.py) drives archive +
 * extract. This preserves cross-turn context for the memory extractor,
 * produces archives naturally, and lets resume / PreCompact / SessionEnd
 * reuse the same session.
 *
 * Incremental tracking: a state file per Kimi session_id records the byte
 * offset already consumed from wire.jsonl (~/.openviking/state/).
 *
 * Kimi output contract: Stop-hook stdout is appended to the conversation, so
 * this hook stays silent on stdout in every path (exit 0 = approve).
 *
 * Ported from openclaw-plugin/ context-engine.ts + text-utils.ts
 * (sanitize / MEMORY_TRIGGERS / extractNewTurnMessages).
 */

import { isPluginEnabled, loadConfig } from "./config.mjs";
import { createLogger } from "./debug-log.mjs";
import {
  commitSession,
  deriveOvSessionId,
  enqueuePendingDirectly,
  getSession,
  isBypassed,
  isRetryableFailure,
  makeFetchJSON,
} from "./lib/ov-session.mjs";
import { maybeDetach, readHookStdin } from "./lib/async-writer.mjs";
import { isMainModule } from "./lib/main-guard.mjs";
import { readJsonState, writeJsonState } from "./lib/state.mjs";
import { findWireTranscript, readTranscriptFromOffset } from "./lib/transcript.mjs";
import { sendSessionMessages } from "./shared/batch-send.mjs";

if (!isPluginEnabled()) {
  process.exit(0);
}

const cfg = loadConfig();
const { log, logError } = createLogger("auto-capture");
const fetchJSON = makeFetchJSON(cfg, "captureTimeoutMs");

function approve() {
  // Silent: any stdout would be injected into the conversation by Kimi.
}

function captureStateName(sessionId) {
  const safe = String(sessionId || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `kimi-capture-${safe}.json`;
}

function loadState(sessionId) {
  const state = readJsonState(captureStateName(sessionId));
  return { byteOffset: 0, ...(state || {}) };
}

function saveState(sessionId, state) {
  writeJsonState(captureStateName(sessionId), state);
}

async function reconcileKnownFailedCapture(sessionId, ovSessionId, state) {
  if (
    state.byteOffset <= 0
    || cfg.captureMode !== "semantic"
    || !cfg.captureAssistantTurns
  ) {
    return;
  }

  const lastCapture = readJsonState("kimi-last-capture.json");
  if (
    lastCapture?.kimi_session_id !== sessionId
    || lastCapture?.ov_session_id !== ovSessionId
    || Number(lastCapture.turns_failed || 0) <= 0
    || Number(lastCapture.turns_captured || 0) > 0
    || Number(lastCapture.turns_queued || 0) > 0
  ) {
    return;
  }

  const res = await fetchJSON(`/api/v1/sessions/${encodeURIComponent(ovSessionId)}`);
  if (!res.ok && res.status !== 404) {
    log("capture_state_verification_deferred", {
      sessionId,
      ovSessionId,
      status: res.status || 0,
    });
    return;
  }

  const meta = res.ok ? (res.result || {}) : {};
  const hasDurableCapture = Number(meta.message_count || 0) > 0
    || Number(meta.total_message_count || 0) > 0
    || Number(meta.commit_count || 0) > 0;
  if (!hasDurableCapture) {
    log("capture_state_rewound", {
      sessionId,
      ovSessionId,
      previousByteOffset: state.byteOffset,
      status: res.status || 200,
    });
    state.byteOffset = 0;
    saveState(sessionId, state);
  }
}

// ---------------------------------------------------------------------------
// Text processing (ported from openclaw-plugin/text-utils.ts)
// ---------------------------------------------------------------------------

const MEMORY_TRIGGERS = [
  /remember|preference|prefer|important|decision|decided|always|never/i,
  /记住|偏好|喜欢|喜爱|崇拜|讨厌|害怕|重要|决定|总是|永远|优先|习惯|爱好|擅长|最爱|不喜欢/i,
  /[\w.-]+@[\w.-]+\.\w+/,
  /\+\d{10,}/,
  /(?:我|my)\s*(?:是|叫|名字|name|住在|live|来自|from|生日|birthday|电话|phone|邮箱|email)/i,
  /(?:我|i)\s*(?:喜欢|崇拜|讨厌|害怕|擅长|不会|爱|恨|想要|需要|希望|觉得|认为|相信)/i,
  /(?:favorite|favourite|love|hate|enjoy|dislike|admire|idol|fan of)/i,
];

const RELEVANT_MEMORIES_BLOCK_RE = /<relevant-memories>[\s\S]*?<\/relevant-memories>/gi;
const OPENVIKING_CTX_BLOCK_RE = /<openviking-context>[\s\S]*?<\/openviking-context>/gi;
const SYSTEM_REMINDER_BLOCK_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const SUBAGENT_CONTEXT_LINE_RE = /^\[Subagent Context\][^\n]*$/gmi;
const NON_CONTENT_TEXT_RE = /^[\p{P}\p{S}\s]+$/u;

// Strip plugin-injected blocks (auto-recall context, system reminders,
// subagent context, relevant-memories) without collapsing whitespace —
// preserves the user's original formatting (newlines, code blocks) for
// storage in OV. Without this, the auto-recall block we inject this turn
// would be captured back into OV next turn, causing a self-referential
// pollution loop.
function stripInjectedBlocks(text) {
  return text
    .replace(RELEVANT_MEMORIES_BLOCK_RE, "")
    .replace(OPENVIKING_CTX_BLOCK_RE, "")
    .replace(SYSTEM_REMINDER_BLOCK_RE, "")
    .replace(SUBAGENT_CONTEXT_LINE_RE, "")
    .replace(/\x00/g, "");
}

function sanitize(text) {
  return stripInjectedBlocks(text)
    .replace(/\s+/g, " ")
    .trim();
}

function formatTurnsAsText(turns) {
  const lines = [];
  for (const t of turns) {
    if (t.role === "assistant" && t.toolNames.length > 0) {
      const uniq = Array.from(new Set(t.toolNames)).join(", ");
      if (t.text) lines.push(`[assistant]: ${t.text}`);
      lines.push(`[assistant used tools: ${uniq}]`);
    } else if (t.text) {
      lines.push(`[${t.role}]: ${t.text}`);
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Persistent-session capture
// ---------------------------------------------------------------------------

// Strip plugin-injected blocks from text parts (tool parts pass through), and
// drop parts that become empty. Mirrors the stripInjectedBlocks + trim, but
// per text part so tool I/O is never collapsed.
function sanitizePartsForSend(parts) {
  const out = [];
  for (const p of parts || []) {
    if (p.type === "text") {
      const t = stripInjectedBlocks(p.text).trim();
      if (t) out.push({ type: "text", text: t });
    } else {
      out.push(p);
    }
  }
  return out;
}

async function pushTurnsToOv(ovSessionId, turns, peerId = "") {
  const payloads = [];
  for (const turn of turns) {
    // Send structured parts: tool calls/results are dedicated `tool` parts, not
    // inlined into content, so the server can process them separately.
    const parts = sanitizePartsForSend(turn.parts);
    if (parts.length === 0) continue;

    const payload = { role: turn.role, parts };
    if (peerId) payload.peer_id = peerId;
    payloads.push(payload);
  }
  const res = await sendSessionMessages(fetchJSON, ovSessionId, payloads, {
    enqueueOnRetryable: true,
  });
  return {
    ok: res.sent,
    queued: res.queued,
    failed: res.failed,
    enqueueFailed: res.enqueueFailed,
    lastError: res.lastError,
  };
}

async function enqueueTurnsToPending(ovSessionId, turns, peerId = "") {
  let queued = 0;
  let failed = 0;
  for (const turn of turns) {
    const parts = sanitizePartsForSend(turn.parts);
    if (parts.length === 0) continue;

    const payload = { role: turn.role, parts };
    if (peerId) payload.peer_id = peerId;
    const res = await enqueuePendingDirectly("addMessage", ovSessionId, payload);
    if (res.ok) queued++;
    else failed++;
  }
  return { ok: 0, queued, failed, enqueueFailed: failed };
}

function isMissingSessionState(error) {
  const code = String(error?.code || "").toUpperCase();
  return code === "NOT_FOUND";
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (!cfg.autoCapture) {
    log("skip", { stage: "init", reason: "autoCapture disabled" });
    approve();
    return;
  }

  // Async write path: parent detaches and returns, worker continues below.
  if (await maybeDetach(cfg, { approve })) return;

  let input;
  try {
    input = JSON.parse(await readHookStdin());
  } catch {
    log("skip", { stage: "stdin_parse", reason: "invalid input" });
    approve();
    return;
  }

  if (cfg.debug) {
    log("stdin_keys", { keys: Object.keys(input || {}) });
  }
  await captureIncrementalTurns(input);
}

/**
 * Incrementally capture new wire.jsonl turns into the persistent OV session.
 *
 * Exported so abend-capture.mjs (Interrupt / StopFailure) can run the exact
 * same capture for turns that never reached a Stop hook. `terminationReason`,
 * when set, is appended as a marker text part on the last captured turn and
 * recorded in the capture state, so abnormally ended turns are
 * distinguishable from normal Stop captures in OV.
 */
export async function captureIncrementalTurns(input, { terminationReason = "" } = {}) {
  const sessionId = input.session_id || "unknown";
  const cwd = input.cwd;
  const ovSessionId = sessionId !== "unknown" ? deriveOvSessionId(sessionId) : null;

  if (isBypassed(cfg, { sessionId, cwd })) {
    log("skip", { reason: "bypass_session_pattern" });
    approve();
    return;
  }

  // Kimi has no transcript_path in the payload — but honor one if a future
  // version adds it, and otherwise locate wire.jsonl from the session_id.
  const transcriptPath = (typeof input.transcript_path === "string" && input.transcript_path)
    || findWireTranscript({ sessionId, agentName: "main" });
  log("start", { sessionId, ovSessionId, transcriptPath, peerId: cfg.peerId });

  if (!transcriptPath || !ovSessionId) {
    log("skip", { stage: "input_check", reason: "no wire.jsonl or session_id" });
    approve();
    return;
  }

  const state = loadState(sessionId);
  await reconcileKnownFailedCapture(sessionId, ovSessionId, state);

  let parsed;
  try {
    parsed = await readTranscriptFromOffset(transcriptPath, state.byteOffset, {
      toolMaxChars: cfg.captureToolMaxChars,
    });
  } catch (err) {
    logError("transcript_read", err);
    approve();
    return;
  }

  const newTurns = parsed.turns;
  const captureTurns = cfg.captureAssistantTurns
    ? newTurns
    : newTurns.filter(turn => turn.role === "user");
  log("transcript_parse", {
    previousByteOffset: state.byteOffset,
    newByteOffset: parsed.byteOffset,
    newTurns: newTurns.length,
    captureTurns: captureTurns.length,
    assistantTurnsSkipped: newTurns.length - captureTurns.length,
  });

  if (newTurns.length === 0) {
    if (parsed.byteOffset !== state.byteOffset) {
      saveState(sessionId, { ...state, byteOffset: parsed.byteOffset });
    }
    log("skip", { stage: "incremental_check", reason: "no new turns" });
    approve();
    return;
  }

  if (captureTurns.length === 0) {
    saveState(sessionId, { ...state, byteOffset: parsed.byteOffset });
    log("state_update", { newByteOffset: parsed.byteOffset, reason: "assistant_only_increment" });
    approve();
    return;
  }

  // Batch-level capture decision. shouldCapture()-style single-message
  // heuristics (length bounds, command/punctuation/question-only filters,
  // keyword trigger) misfire on a multi-turn batch, so for batches we only
  // skip empty batches, and (keyword mode) require *some* user turn to carry
  // a trigger phrase.
  const combined = formatTurnsAsText(captureTurns);
  if (!sanitize(combined)) {
    log("skip", { stage: "batch_empty" });
    saveState(sessionId, { ...state, byteOffset: parsed.byteOffset });
    approve();
    return;
  }

  if (combined.length > cfg.captureMaxLength * 10) {
    // Pathological batch (e.g. first capture of a huge existing session) —
    // push anyway; the server owns chunking. Logged for diagnosis only.
    log("batch_oversized", { combinedLength: combined.length });
  }

  if (cfg.captureMode === "keyword") {
    const hasTrigger = captureTurns.some(
      (t) =>
        t.role === "user" &&
        MEMORY_TRIGGERS.some((re) => re.test(sanitize(t.text))),
    );
    if (!hasTrigger) {
      log("skip", { stage: "keyword_mode_no_trigger", turns: captureTurns.length });
      saveState(sessionId, { ...state, byteOffset: parsed.byteOffset });
      approve();
      return;
    }
  }

  log("should_capture", {
    capture: true,
    reason: cfg.captureMode === "keyword" ? "keyword_trigger_matched" : "semantic",
    combinedLength: combined.length,
  });

  // Abend path (Interrupt / StopFailure): tag the last captured turn so the
  // abnormally ended turn is distinguishable from a normal Stop capture.
  if (terminationReason && captureTurns.length > 0) {
    const last = captureTurns[captureTurns.length - 1];
    last.parts.push({ type: "text", text: `[turn terminated: ${terminationReason}]` });
  }

  const health = await fetchJSON("/health");
  let result;
  if (health.ok) {
    result = await pushTurnsToOv(ovSessionId, captureTurns, cfg.peerId);
  } else if (isRetryableFailure(health)) {
    logError("health_check", "server unreachable or unhealthy; enqueuing capture");
    result = await enqueueTurnsToPending(ovSessionId, captureTurns, cfg.peerId);
    log("push_turns", {
      ovSessionId,
      ok: result.ok,
      queued: result.queued,
      failed: result.failed,
    });
    if (result.failed > 0) {
      logError("pending_enqueue", "some turns failed to enqueue; state not advanced");
      approve();
      return;
    }
    saveState(sessionId, { ...state, byteOffset: parsed.byteOffset });
    log("state_update", { newByteOffset: parsed.byteOffset, reason: "pending_queued" });
    writeJsonState("kimi-last-capture.json", {
      turns_captured: 0,
      turns_queued: result.queued,
      turns_failed: 0,
      pending_tokens: 0,
      commit_threshold: cfg.commitTokenThreshold,
      committed: false,
      commit_count: 0,
      total_message_count: 0,
      ov_session_id: ovSessionId,
      kimi_session_id: sessionId,
      termination_reason: terminationReason || undefined,
    });
    approve();
    return;
  } else {
    logError("health_check", `non-retryable status ${health.status || "unknown"}`);
    approve();
    return;
  }
  log("push_turns", {
    ovSessionId,
    ok: result.ok,
    queued: result.queued,
    failed: result.failed,
    enqueueFailed: result.enqueueFailed,
  });

  if (result.enqueueFailed > 0 || (
    result.failed > 0
    && result.ok === 0
    && result.queued === 0
    && isMissingSessionState(result.lastError)
  )) {
    logError(
      "capture_write",
      "some turns were neither sent nor queued; state not advanced",
    );
    writeJsonState("kimi-last-capture.json", {
      turns_captured: result.ok,
      turns_queued: result.queued,
      turns_failed: result.failed + result.enqueueFailed,
      pending_tokens: 0,
      commit_threshold: cfg.commitTokenThreshold,
      committed: false,
      commit_count: 0,
      total_message_count: 0,
      ov_session_id: ovSessionId,
      kimi_session_id: sessionId,
      termination_reason: terminationReason || undefined,
    });
    approve();
    return;
  }

  // A missing live-message file is recoverable after the server is fixed, so
  // retain the cursor for that failure. Other non-retryable 4xx responses keep
  // the historical terminal behavior instead of retrying invalid payloads.
  saveState(sessionId, { ...state, byteOffset: parsed.byteOffset });
  log("state_update", { newByteOffset: parsed.byteOffset });

  // Client-driven commit (ported from openclaw-plugin/context-engine.ts:afterTurn).
  // OV's Session._auto_commit_threshold is not consumed by addMessage, so we
  // poll pending_tokens ourselves and commit when the threshold is crossed.
  let committed = false;
  let commitTraceId = "";
  let pendingTokens = 0;
  let commitCount = 0;
  let totalMessageCount = 0;
  if (result.ok > 0) {
    const meta = await getSession(fetchJSON, ovSessionId);
    pendingTokens = Number(meta?.pending_tokens || 0);
    commitCount = Number(meta?.commit_count || 0);
    totalMessageCount = Number(meta?.total_message_count || 0);
    log("pending_tokens", { ovSessionId, pending: pendingTokens, threshold: cfg.commitTokenThreshold });
    if (pendingTokens >= cfg.commitTokenThreshold) {
      const commitRes = await commitSession(fetchJSON, ovSessionId, {
        keep_recent_count: cfg.commitKeepRecentCount,
      });
      committed = commitRes.ok;
      commitTraceId = commitRes.traceId || commitRes.result?.trace_id || "";
      if (committed) commitCount += 1;
      log("commit", {
        ovSessionId,
        ok: commitRes.ok,
        trace_id: commitTraceId || undefined,
        pending: pendingTokens,
        keepRecentCount: cfg.commitKeepRecentCount,
      });
    }
  }

  // Snapshot for the /ov status command. Lives across sessions; the status
  // report reads it alongside kimi-last-recall.json to show pending/committed
  // counts. commit_count is the running total of archives this session has
  // produced — distinct from `committed` (whether THIS turn triggered one).
  writeJsonState("kimi-last-capture.json", {
    turns_captured: result.ok,
    turns_queued: result.queued,
    turns_failed: result.failed,
    pending_tokens: pendingTokens,
    commit_threshold: cfg.commitTokenThreshold,
    committed,
    commit_count: commitCount,
    total_message_count: totalMessageCount,
    ov_session_id: ovSessionId,
    kimi_session_id: sessionId,
    termination_reason: terminationReason || undefined,
  });

  // Cross-session daily counter — number of archives produced today across
  // all Kimi sessions. Cheap proxy for "how much OV digested today" without
  // hitting the server again. Resets on date rollover.
  if (committed) {
    const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD, UTC
    const prior = readJsonState("kimi-daily-stats.json") || {};
    const archives = prior.date === today ? Number(prior.archives || 0) + 1 : 1;
    writeJsonState("kimi-daily-stats.json", { date: today, archives });
  }

  approve();
}

// Guarded so abend-capture.mjs can import captureIncrementalTurns without
// running the Stop-hook flow.
if (isMainModule(import.meta.url)) {
  main().catch((err) => { logError("uncaught", err); approve(); });
}
