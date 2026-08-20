/**
 * Smoke tests for the OpenViking Kimi Code plugin hooks.
 *
 *   1. OPENVIKING_BYPASS_SESSION=1 → every hook exits 0 immediately, prints
 *      nothing, and makes zero network requests (asserted against a local
 *      recording HTTP server set as OPENVIKING_URL).
 *   2. auto-recall with a too-short prompt → exit 0, no output, no requests.
 *   3. uri-guard → denies Read/Glob/Grep on viking:// URIs (both `path` and
 *      `file_path` field names), ignores everything else.
 *   4. transcript.mjs → locates a synthetic wire.jsonl and incrementally
 *      parses turns from it.
 *
 * Run: node --test tests/*.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(PLUGIN_ROOT, "hooks", "scripts");

const HOOKS = [
  "auto-recall.mjs",
  "auto-capture.mjs",
  "abend-capture.mjs",
  "session-start.mjs",
  "pre-compact.mjs",
  "session-end.mjs",
  "subagent-start.mjs",
  "subagent-stop.mjs",
];

function startRecordingServer() {
  return new Promise((resolve) => {
    const requests = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, requests, port: server.address().port });
    });
  });
}

function runHook(script, { stdin, env = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPTS, script)], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${script} timed out`));
    }, 20000);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdin ?? "");
  });
}

function baseEnv(port, extra = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-test-"));
  return {
    OPENVIKING_MEMORY_ENABLED: "1",
    // Seal against the operator shell: an exported peer override must not leak in.
    OPENVIKING_PEER_ID: "",
    OPENVIKING_URL: `http://127.0.0.1:${port}`,
    OPENVIKING_CONFIG_FILE: join(sandbox, "no-ov.conf"),
    OPENVIKING_CLI_CONFIG_FILE: join(sandbox, "no-ovcli.conf"),
    OPENVIKING_HOME: sandbox,
    OPENVIKING_PENDING_DIR: join(sandbox, "pending"),
    OPENVIKING_WRITE_PATH_ASYNC: "0",
    OPENVIKING_KIMI_SESSIONS_DIR: join(sandbox, "kimi-sessions"),
    ...extra,
  };
}

test("bypass: every hook exits 0 silently with zero network requests", async () => {
  const { server, requests, port } = await startRecordingServer();
  try {
    const payload = JSON.stringify({
      hook_event_name: "Test",
      session_id: "smoke-bypass-session",
      cwd: "/tmp",
      prompt: "a long enough prompt to pass the length check",
      source: "resume",
      agent_id: "smoke-subagent",
    });
    for (const hook of HOOKS) {
      const before = requests.length;
      const { code, stdout } = await runHook(hook, {
        stdin: payload,
        env: baseEnv(port, { OPENVIKING_BYPASS_SESSION: "1" }),
      });
      assert.equal(code, 0, `${hook} exit code`);
      assert.equal(stdout.trim(), "", `${hook} stdout must be empty under bypass`);
      assert.equal(requests.length, before, `${hook} made network requests under bypass`);
    }
  } finally {
    server.close();
  }
});

test("auto-recall: too-short prompt exits 0 with no output and no requests", async () => {
  const { server, requests, port } = await startRecordingServer();
  try {
    const { code, stdout } = await runHook("auto-recall.mjs", {
      stdin: JSON.stringify({ session_id: "s1", cwd: "/tmp", prompt: "hi" }),
      env: baseEnv(port),
    });
    assert.equal(code, 0);
    assert.equal(stdout.trim(), "");
    assert.equal(requests.length, 0);
  } finally {
    server.close();
  }
});

test("uri-guard: denies viking:// URIs for Read/Glob/Grep, allows others", async () => {
  const deny = await runHook("uri-guard.mjs", {
    stdin: JSON.stringify({
      tool_name: "Read",
      tool_input: { path: "viking://user/memories/foo.md" },
    }),
    env: baseEnv(1),
  });
  assert.equal(deny.code, 0);
  const out = JSON.parse(deny.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /viking:\/\//);

  // Claude-style field name must also be caught.
  const deny2 = await runHook("uri-guard.mjs", {
    stdin: JSON.stringify({
      tool_name: "Grep",
      tool_input: { file_path: "viking://user/memories", pattern: "x" },
    }),
    env: baseEnv(1),
  });
  assert.equal(JSON.parse(deny2.stdout).hookSpecificOutput.permissionDecision, "deny");

  const allow = await runHook("uri-guard.mjs", {
    stdin: JSON.stringify({ tool_name: "Read", tool_input: { path: "/etc/hosts" } }),
    env: baseEnv(1),
  });
  assert.equal(allow.code, 0);
  assert.equal(allow.stdout.trim(), "");
});

test("transcript: locates and incrementally parses a synthetic wire.jsonl", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-wire-"));
  const sessionsRoot = join(sandbox, "sessions");
  const wireDir = join(sessionsRoot, "wd_proj_abcd", "session_1111-2222", "agents", "main");
  mkdirSync(wireDir, { recursive: true });
  const wirePath = join(wireDir, "wire.jsonl");

  const { findWireTranscript, readTranscriptFromOffset } =
    await import(join(SCRIPTS, "lib", "transcript.mjs"));

  process.env.OPENVIKING_KIMI_SESSIONS_DIR = sessionsRoot;

  writeFileSync(wirePath, [
    JSON.stringify({ type: "metadata", protocol_version: "1.5", created_at: 1 }),
    JSON.stringify({ type: "turn.prompt", input: [{ type: "text", text: "记住我喜欢深色主题" }], origin: { kind: "user" }, time: 2 }),
    JSON.stringify({ type: "context.append_message", message: { role: "user", content: [{ type: "text", text: "记住我喜欢深色主题" }], toolCalls: [], origin: { kind: "user" }, id: "msg_1" }, time: 3 }),
    JSON.stringify({ type: "context.append_message", message: { role: "user", content: [{ type: "text", text: "<skill-loaded>noise</skill-loaded>" }], toolCalls: [], origin: { kind: "skill_activation" }, id: "msg_2" }, time: 4 }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "step.begin", uuid: "s1", turnId: "0", step: 1 }, time: 5 }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "content.part", uuid: "p1", turnId: "0", step: 1, part: { type: "think", think: "hidden reasoning" } }, time: 6 }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "content.part", uuid: "p2", turnId: "0", step: 1, part: { type: "text", text: "好的，已记住你的偏好。" } }, time: 7 }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "tool.call", uuid: "t1", turnId: "0", step: 1, toolCallId: "tool_1", name: "Bash", args: { command: "ls" } }, time: 8 }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "tool.result", toolCallId: "tool_1", result: { output: "file.txt" } }, time: 9 }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end", uuid: "s1", turnId: "0", step: 1, finishReason: "stop" }, time: 10 }),
    JSON.stringify({ type: "turn.ended", turnId: 0, reason: "completed", time: 11 }),
    "this is not json",
  ].join("\n") + "\n");

  assert.equal(
    findWireTranscript({ sessionId: "1111-2222" }),
    wirePath,
    "bare id resolves",
  );
  assert.equal(
    findWireTranscript({ sessionId: "session_1111-2222" }),
    wirePath,
    "prefixed id resolves",
  );

  const first = await readTranscriptFromOffset(wirePath, 0);
  assert.ok(first.byteOffset > 0);
  // user turn (deduped against turn.prompt) + one assistant turn
  assert.equal(first.turns.length, 2);
  assert.equal(first.turns[0].role, "user");
  assert.equal(first.turns[0].text, "记住我喜欢深色主题");
  const assistant = first.turns[1];
  assert.equal(assistant.role, "assistant");
  const texts = assistant.parts.filter((p) => p.type === "text").map((p) => p.text);
  assert.deepEqual(texts, ["好的，已记住你的偏好。"]);
  const tools = assistant.parts.filter((p) => p.type === "tool");
  assert.equal(tools.length, 2);
  assert.equal(tools[1].tool_name, "Bash");
  assert.equal(tools[1].tool_output, "file.txt");

  // Incremental: same offset → no turns; appended records → only new turns.
  const second = await readTranscriptFromOffset(wirePath, first.byteOffset);
  assert.equal(second.turns.length, 0);
  assert.equal(second.byteOffset, first.byteOffset);

  appendFileSync(
    wirePath,
    JSON.stringify({ type: "context.append_message", message: { role: "user", content: [{ type: "text", text: "再记一条：我喜欢简洁的回答" }], toolCalls: [], origin: { kind: "user" }, id: "msg_3" }, time: 12 }) + "\n",
  );
  const third = await readTranscriptFromOffset(wirePath, second.byteOffset);
  assert.equal(third.turns.length, 1);
  assert.equal(third.turns[0].text, "再记一条：我喜欢简洁的回答");
  assert.ok(third.byteOffset > second.byteOffset);
});
