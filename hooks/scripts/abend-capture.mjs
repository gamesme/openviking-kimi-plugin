#!/usr/bin/env node

/**
 * Abend-Capture Hook for Kimi Code (Interrupt + StopFailure).
 *
 * Kimi's Stop hook starts with `ctx.signal.throwIfAborted()` (verified in the
 * 0.38.0 binary, agent-core-v2 AgentExternalHooksService.runStop), so a turn
 * that the user interrupts or that dies on an API error NEVER reaches Stop —
 * and a capture hooked only on Stop silently loses that turn. Kimi fires
 * Interrupt / StopFailure instead (both fire-and-forget, observation-only):
 *
 *   Interrupt:   { turn_id, reason: "cancelled" }   (user cancellation only)
 *   StopFailure: { error_type, error_message }      (turn ended with an error)
 *
 * This hook runs the exact same incremental wire.jsonl capture as the Stop
 * hook (auto-capture.mjs) and tags the captured turns with the termination
 * reason, so abnormally ended turns land in OV and stay distinguishable from
 * normal Stop captures. A kimi-last-abend.json state snapshot records the
 * event for the /ov status report and for debugging.
 *
 * Timing note: the hook fires the moment the turn ends; wire.jsonl may not
 * have the final partial line flushed yet. The byte-offset cursor only
 * advances past complete lines, so anything unread here is picked up by the
 * next capture (next Stop / PreCompact / SessionEnd-resume) — nothing is
 * skipped permanently.
 *
 * Silent on stdout in every path (exit 0 = approve; observation-only anyway).
 */

import { isPluginEnabled, loadConfig } from "./config.mjs";
import { createLogger } from "./debug-log.mjs";
import { maybeDetach, readHookStdin } from "./lib/async-writer.mjs";
import { isMainModule } from "./lib/main-guard.mjs";
import { writeJsonState } from "./lib/state.mjs";
import { captureIncrementalTurns } from "./auto-capture.mjs";

if (!isPluginEnabled()) {
  process.exit(0);
}

const cfg = loadConfig();
const { log, logError } = createLogger("abend-capture");

function approve() {
  // Silent: stdout would be appended to the conversation context.
}

/** Human-readable termination reason, stored with the captured turns. */
function describeTermination(input) {
  const event = String(input.hook_event_name || "");
  if (event === "StopFailure") {
    const type = String(input.error_type || "unknown_error");
    const message = String(input.error_message || "").trim();
    return `stop_failure (${type}${message ? `: ${message.slice(0, 200)}` : ""})`;
  }
  // Interrupt (and defensive default): reason is "cancelled" for user breaks.
  return `interrupt (${String(input.reason || "cancelled")})`;
}

async function main() {
  // Write-path hook: gated by autoCapture, same as the Stop capture.
  if (!cfg.autoCapture) {
    log("skip", { reason: "autoCapture disabled" });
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

  const event = String(input.hook_event_name || "unknown");
  const terminationReason = describeTermination(input);

  await captureIncrementalTurns(input, { terminationReason });

  writeJsonState("kimi-last-abend.json", {
    event,
    termination_reason: terminationReason,
    kimi_session_id: input.session_id || "unknown",
    error_type: typeof input.error_type === "string" ? input.error_type : undefined,
  });
  log("abend_captured", {
    event,
    terminationReason,
    sessionId: input.session_id || "unknown",
  });
  approve();
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => { logError("uncaught", err); approve(); });
}
