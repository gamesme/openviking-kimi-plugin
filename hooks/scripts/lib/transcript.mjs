/**
 * Kimi Code wire.jsonl transcript locator + incremental parser.
 *
 * Kimi Code has no `transcript_path` field in hook payloads. Session wire logs
 * live at:
 *
 *   ~/.kimi-code/sessions/<wd_*>/session_<id>/agents/<agent>/wire.jsonl
 *
 * where `<wd_*>` is a per-working-directory bucket and `<agent>` is `main` for
 * the primary loop or the subagent name for subagents. The hook payload's
 * `session_id` is used to locate the session directory; both the bare id and
 * the `session_`-prefixed form are accepted.
 *
 * Wire format (protocol_version "1.5", one JSON record per line). The record
 * types this parser consumes:
 *
 *   metadata                    first line; skipped
 *   turn.prompt                 { input: [{type:"text", text}], origin:{kind} }
 *   context.append_message      { message:{ role, content:[{type,text}],
 *                                 origin:{kind}, id } }
 *   context.append_loop_event   { event:{ type, ... } } with event.type:
 *     content.part              assistant output: part.type "text" | "think"
 *     tool.call                 { toolCallId, name, args }
 *     tool.result               { toolCallId, result:{ output, ... } }
 *     step.begin / step.end     step boundaries (used to flush assistant turns)
 *
 * Everything else (llm.request, usage.record, interaction.*, plan_mode.*,
 * turn.steer injections, ...) is ignored. Unknown record types and malformed
 * lines are skipped, so newer protocol versions degrade gracefully.
 *
 * Capture dedup: user prompts appear twice on the wire — once as turn.prompt
 * and once as context.append_message(origin.kind="user"). We capture the
 * append_message copy and drop turn.prompt duplicates by text. Injections
 * (origin.kind "skill_activation" / "injection") and turn.steer records are
 * skipped so skill bodies and plugin-injected blocks never reach OV.
 *
 * Incremental reads: callers persist a byte offset per session; parsing
 * resumes from that offset. A trailing partial line (concurrent write) is
 * left unconsumed — the offset only advances past complete lines.
 */

import { open, stat } from "node:fs/promises";
import { readdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 1000000;

/**
 * Root of Kimi Code session storage. Honors KIMI_CODE_HOME (the CLI's data
 * dir, also passed to plugin hook processes) and OPENVIKING_KIMI_SESSIONS_DIR
 * (used by tests against synthetic fixtures).
 */
export function kimiSessionsDir() {
  const override = process.env.OPENVIKING_KIMI_SESSIONS_DIR;
  if (override && override.trim()) {
    return override.trim().replace(/^~(?=$|\/)/, homedir());
  }
  const kimiHome = process.env.KIMI_CODE_HOME;
  if (kimiHome && kimiHome.trim()) {
    return join(kimiHome.trim().replace(/^~(?=$|\/)/, homedir()), "sessions");
  }
  return join(homedir(), ".kimi-code", "sessions");
}

/**
 * Locate the wire.jsonl for a Kimi session. `sessionId` may be the bare UUID
 * or the `session_<uuid>` directory name; `agentName` is "main" or a subagent
 * name. Returns an absolute path or null.
 */
export function findWireTranscript({ sessionId, agentName = "main" } = {}) {
  if (!sessionId || typeof sessionId !== "string") return null;
  const bare = sessionId.replace(/^session_/, "");
  const dirNames = [`session_${bare}`, bare];
  const agent = String(agentName || "main").replace(/[^A-Za-z0-9._-]/g, "_") || "main";

  const root = kimiSessionsDir();
  let buckets;
  try {
    buckets = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue;
    for (const dirName of dirNames) {
      const candidate = join(root, bucket.name, dirName, "agents", agent, "wire.jsonl");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Record → turn extraction
// ---------------------------------------------------------------------------

function textPartsFromContent(content) {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      out.push({ type: "text", text: block.text });
    }
  }
  return out;
}

function truncateToolOutput(s, maxChars) {
  if (typeof s !== "string") s = String(s ?? "");
  const max = Math.max(200, Number(maxChars) || DEFAULT_TOOL_OUTPUT_MAX_CHARS);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n... [truncated, ${s.length - max} more chars]`;
}

function extractToolResultOutput(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result.output === "string") return result.output;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

/**
 * Parse wire.jsonl records into capture turns:
 *   { role: "user"|"assistant", text, toolNames, parts }
 * `parts` carries structured text + tool parts (same shape the Claude Code
 * plugin sends to OV); `text` is the concatenated plain text for heuristics.
 */
export function extractTurnsFromRecords(records, { toolMaxChars } = {}) {
  const turns = [];
  const seenUserTexts = new Set();
  const toolNameById = {};
  let currentAssistant = null;

  const flushAssistant = () => {
    if (currentAssistant && currentAssistant.parts.length > 0) {
      turns.push(currentAssistant);
    }
    currentAssistant = null;
  };

  const ensureAssistant = () => {
    if (!currentAssistant) {
      currentAssistant = { role: "assistant", text: "", toolNames: [], parts: [] };
    }
    return currentAssistant;
  };

  const pushUserText = (text) => {
    const clean = typeof text === "string" ? text : "";
    if (!clean.trim() || seenUserTexts.has(clean)) return;
    seenUserTexts.add(clean);
    flushAssistant();
    turns.push({ role: "user", text: clean.trim(), toolNames: [], parts: [{ type: "text", text: clean }] });
  };

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const type = rec.type;

    if (type === "turn.prompt") {
      // Duplicate of the context.append_message(user) record — only used when
      // the append_message copy is missing (older protocol versions).
      const input = Array.isArray(rec.input) ? rec.input : [];
      for (const block of textPartsFromContent(input)) {
        pushUserText(block.text);
      }
      continue;
    }

    if (type === "context.append_message") {
      const msg = rec.message;
      if (!msg || typeof msg !== "object") continue;
      const role = msg.role;
      const originKind = msg.origin?.kind || "";
      if (role === "user") {
        // Skip injected content: skill activations and plugin/system injections
        // are not user speech and would pollute the memory store.
        if (originKind && originKind !== "user") continue;
        for (const block of textPartsFromContent(msg.content)) {
          pushUserText(block.text);
        }
      } else if (role === "assistant") {
        const parts = textPartsFromContent(msg.content);
        // Some protocol versions inline tool calls on the message itself.
        const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
        for (const call of toolCalls) {
          if (!call || typeof call.name !== "string") continue;
          if (call.id) toolNameById[call.id] = call.name;
          parts.push({
            type: "tool",
            tool_id: typeof call.id === "string" ? call.id : undefined,
            tool_name: call.name,
            tool_input: call.arguments ?? call.args ?? call.input,
            tool_status: "running",
          });
        }
        if (parts.length === 0) continue;
        const turn = ensureAssistant();
        turn.parts.push(...parts);
      }
      continue;
    }

    if (type === "context.append_loop_event") {
      const ev = rec.event;
      if (!ev || typeof ev !== "object") continue;
      if (ev.type === "content.part") {
        const part = ev.part;
        // "think" parts are reasoning traces — never captured.
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
          ensureAssistant().parts.push({ type: "text", text: part.text });
        }
      } else if (ev.type === "tool.call") {
        if (typeof ev.name !== "string") continue;
        if (ev.toolCallId) toolNameById[ev.toolCallId] = ev.name;
        ensureAssistant().parts.push({
          type: "tool",
          tool_id: typeof ev.toolCallId === "string" ? ev.toolCallId : undefined,
          tool_name: ev.name,
          tool_input: ev.args && typeof ev.args === "object" ? ev.args : undefined,
          tool_status: "running",
        });
      } else if (ev.type === "tool.result") {
        const id = typeof ev.toolCallId === "string" ? ev.toolCallId : undefined;
        const isError = ev.result?.is_error === true || typeof ev.result?.error === "string";
        ensureAssistant().parts.push({
          type: "tool",
          tool_id: id,
          tool_name: id ? toolNameById[id] : undefined,
          tool_output: truncateToolOutput(extractToolResultOutput(ev.result), toolMaxChars),
          tool_status: isError ? "error" : "completed",
        });
      } else if (ev.type === "step.end") {
        // Step boundary: keep consecutive steps as separate assistant turns.
        flushAssistant();
      }
      continue;
    }
    // Unknown record type — skip.
  }

  flushAssistant();

  // Fill display text / tool name summary.
  for (const turn of turns) {
    const texts = [];
    const names = [];
    for (const part of turn.parts) {
      if (part.type === "text") texts.push(part.text);
      else if (part.type === "tool" && part.tool_name) names.push(part.tool_name);
    }
    if (!turn.text) turn.text = texts.join("\n\n").trim();
    turn.toolNames = Array.from(new Set(names));
  }
  return turns;
}

/**
 * Read a wire.jsonl transcript incrementally. Parses complete lines starting
 * at `byteOffset` and returns the extracted turns plus the offset of the
 * first unprocessed byte. If the file shrank since the last read (session
 * restarted in place), parsing restarts from 0.
 *
 * Returns { turns, byteOffset, size } — persist `byteOffset` and pass it back
 * on the next invocation.
 */
export async function readTranscriptFromOffset(filePath, byteOffset = 0, { toolMaxChars } = {}) {
  const st = await stat(filePath);
  const size = st.size;
  let offset = Number.isFinite(byteOffset) && byteOffset >= 0 ? byteOffset : 0;
  if (offset > size) offset = 0; // file was truncated/rotated — reparse
  if (offset === size) return { turns: [], byteOffset: offset, size };

  const fh = await open(filePath, "r");
  let buf;
  try {
    const length = size - offset;
    buf = Buffer.alloc(length);
    await fh.read(buf, 0, length, offset);
  } finally {
    await fh.close();
  }

  // Only consume complete lines; a trailing partial line belongs to the next read.
  let end = buf.length;
  if (end > 0 && buf[end - 1] !== 0x0a) {
    const lastNl = buf.lastIndexOf(0x0a);
    end = lastNl >= 0 ? lastNl + 1 : 0;
  }
  const newOffset = offset + end;

  const records = [];
  const chunk = buf.subarray(0, end).toString("utf-8");
  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Malformed line — skip, keep going.
    }
  }

  return { turns: extractTurnsFromRecords(records, { toolMaxChars }), byteOffset: newOffset, size };
}

/**
 * Convenience: parse an entire wire.jsonl file (used by SubagentStop, which
 * reads the subagent transcript once, after completion).
 */
export async function readFullTranscript(filePath, options = {}) {
  return readTranscriptFromOffset(filePath, 0, options);
}
