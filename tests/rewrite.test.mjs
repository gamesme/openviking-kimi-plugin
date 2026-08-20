/**
 * Tests for the 0.38.0 hook-layer rewrite (D-1 / D-2 / D-3 / D-5).
 *
 *   1. D-1: auto-capture pins peer_id to "kimi" under two different payload
 *      cwds and never writes ws-peer-*.json state.
 *   2. D-2/D-3: abend-capture.mjs (Interrupt / StopFailure) captures the
 *      turn, tags it with the termination reason, and records
 *      kimi-last-abend.json.
 *   3. D-5: legacy unprefixed state files migrate losslessly onto kimi-*
 *      names; retired ws-peer-*.json is parked in kimi-retired/; other
 *      hosts' files (grok-*) are untouched.
 *   4. D-5: auto-recall writes kimi-last-recall.json, never last-recall.json.
 *
 * Run: node --test tests/*.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(PLUGIN_ROOT, "hooks", "scripts");

function startRecordingServer() {
  return new Promise((resolve) => {
    const requests = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, requests, port: server.address().port });
    });
  });
}

function runHook(script, { stdin, env = {}, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPTS, script)], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      cwd,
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

function baseEnv(port, sandbox, extra = {}) {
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

/** Write a minimal synthetic wire.jsonl for `sessionId` with one user+assistant turn. */
function writeWire(sandbox, sessionId, userText, assistantText) {
  const dir = join(sandbox, "kimi-sessions", "wd_test", `session_${sessionId}`, "agents", "main");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "wire.jsonl"), [
    JSON.stringify({ type: "metadata", protocol_version: "1.5" }),
    JSON.stringify({ type: "context.append_message", message: { role: "user", content: [{ type: "text", text: userText }], origin: { kind: "user" }, id: "m1" } }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "content.part", part: { type: "text", text: assistantText } } }),
    JSON.stringify({ type: "context.append_loop_event", event: { type: "step.end" } }),
  ].join("\n") + "\n");
}

function batchMessageBodies(requests, sessionId) {
  const ovId = `kimi-${sessionId}`;
  return requests
    .filter((r) => r.method === "POST" && r.url === `/api/v1/sessions/${encodeURIComponent(ovId)}/messages/batch`)
    .flatMap((r) => JSON.parse(r.body).messages);
}

test("D-1: peer is pinned to kimi under two different payload cwds, no ws-peer state", async () => {
  const { server, requests, port } = await startRecordingServer();
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-peer-"));
  try {
    for (const [i, cwd] of ["/Users/gamesme", "/private/var/tmp/scratch"].entries()) {
      const sessionId = `peer-check-${i}`;
      writeWire(sandbox, sessionId, `question from ${cwd}`, "answer");
      const { code, stderr } = await runHook("auto-capture.mjs", {
        stdin: JSON.stringify({ hook_event_name: "Stop", session_id: sessionId, cwd }),
        env: baseEnv(port, sandbox),
      });
      assert.equal(code, 0, `exit code (cwd=${cwd}): ${stderr}`);
      const messages = batchMessageBodies(requests, sessionId);
      assert.ok(messages.length > 0, `turns captured (cwd=${cwd})`);
      for (const m of messages) {
        assert.equal(m.peer_id, "kimi", `peer_id pinned (cwd=${cwd})`);
      }
    }
    const stateFiles = readdirSync(join(sandbox, "state"));
    assert.ok(
      !stateFiles.some((f) => f.startsWith("ws-peer-")),
      `no ws-peer state file, got: ${stateFiles.join(", ")}`,
    );
  } finally {
    server.close();
  }
});

test("D-2/D-3: Interrupt and StopFailure capture the turn with termination reason", async () => {
  const { server, requests, port } = await startRecordingServer();
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-abend-"));
  try {
    // Interrupt
    writeWire(sandbox, "int-1", "do something long", "working on it...");
    let res = await runHook("abend-capture.mjs", {
      stdin: JSON.stringify({
        hook_event_name: "Interrupt",
        session_id: "int-1",
        cwd: "/tmp",
        turn_id: "t1",
        reason: "cancelled",
      }),
      env: baseEnv(port, sandbox),
    });
    assert.equal(res.code, 0, res.stderr);
    let messages = batchMessageBodies(requests, "int-1");
    assert.ok(messages.length > 0, "interrupted turn captured");
    const lastParts = messages[messages.length - 1].parts;
    assert.ok(
      lastParts.some((p) => p.type === "text" && p.text.includes("[turn terminated: interrupt (cancelled)]")),
      `termination marker on last turn: ${JSON.stringify(lastParts)}`,
    );

    // StopFailure
    writeWire(sandbox, "fail-1", "trigger an api error", "partial answer");
    res = await runHook("abend-capture.mjs", {
      stdin: JSON.stringify({
        hook_event_name: "StopFailure",
        session_id: "fail-1",
        cwd: "/tmp",
        error_type: "RateLimitError",
        error_message: "quota exceeded",
      }),
      env: baseEnv(port, sandbox),
    });
    assert.equal(res.code, 0, res.stderr);
    messages = batchMessageBodies(requests, "fail-1");
    assert.ok(messages.length > 0, "failed turn captured");
    const failParts = messages[messages.length - 1].parts;
    assert.ok(
      failParts.some((p) => p.type === "text" && p.text.includes("[turn terminated: stop_failure (RateLimitError")),
      `stop_failure marker: ${JSON.stringify(failParts)}`,
    );

    const abend = JSON.parse(readFileSync(join(sandbox, "state", "kimi-last-abend.json"), "utf8"));
    assert.equal(abend.event, "StopFailure");
    assert.match(abend.termination_reason, /stop_failure \(RateLimitError/);
    assert.equal(abend.kimi_session_id, "fail-1");
  } finally {
    server.close();
  }
});

test("D-5: positively-owned legacy files migrate losslessly, prefixed foreign files untouched", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-migrate-"));
  const stateDir = join(sandbox, "state");
  mkdirSync(stateDir, { recursive: true });

  // Legacy files carrying positive kimi ownership evidence — claimed.
  const legacy = {
    "last-recall.json": { count: 3, kimi_session_id: "s-legacy", ts: 111 },
    "last-capture.json": { turns_captured: 2, kimi_session_id: "s-legacy", ov_session_id: "kimi-s-legacy", ts: 222 },
    "capture-session_abc.json": { byteOffset: 42 },
    "subagent-explore.json": { ovSessionId: "kimi-x__subagent-explore" },
    "ws-peer-session_old.json": { peerId: "-Users-gamesme", source: "workspace" },
  };
  for (const [name, data] of Object.entries(legacy)) {
    writeFileSync(join(stateDir, name), JSON.stringify(data));
  }
  // Unmarked files are never claimed (covered by the MEDIUM-1 test) — they stay put.
  writeFileSync(join(stateDir, "daily-stats.json"), JSON.stringify({ date: "2026-08-19", archives: 4 }));
  // Another host's prefixed files — must not be touched.
  writeFileSync(join(stateDir, "grok-capture-xyz.json"), JSON.stringify({ byteOffset: 7 }));

  // Importing state.mjs runs the migration. OPENVIKING_HOME must point at the
  // sandbox BEFORE the import — STATE_DIR is resolved at module load.
  process.env.OPENVIKING_HOME = sandbox;
  await import(join(SCRIPTS, "lib", "state.mjs") + `?t=${Date.now()}`);

  const read = (name) => JSON.parse(readFileSync(join(stateDir, name), "utf8"));
  assert.deepEqual(read("kimi-last-recall.json"), { count: 3, kimi_session_id: "s-legacy", ts: 111 });
  assert.deepEqual(read("kimi-last-capture.json"), { turns_captured: 2, kimi_session_id: "s-legacy", ov_session_id: "kimi-s-legacy", ts: 222 });
  assert.deepEqual(read("kimi-capture-session_abc.json"), { byteOffset: 42 });
  assert.deepEqual(read("kimi-subagent-explore.json"), { ovSessionId: "kimi-x__subagent-explore" });
  assert.deepEqual(read("daily-stats.json"), { date: "2026-08-19", archives: 4 });
  assert.deepEqual(read(join("kimi-retired", "ws-peer-session_old.json")), { peerId: "-Users-gamesme", source: "workspace" });
  assert.deepEqual(read("grok-capture-xyz.json"), { byteOffset: 7 });

  const remaining = readdirSync(stateDir);
  for (const name of Object.keys(legacy)) {
    assert.ok(!remaining.includes(name), `legacy ${name} moved out`);
  }
  assert.ok(remaining.includes("daily-stats.json"), "unmarked daily-stats stays in place");
  assert.ok(remaining.includes("grok-capture-xyz.json"), "grok file untouched");

  // Idempotent: a second import changes nothing.
  await import(join(SCRIPTS, "lib", "state.mjs") + `?t=${Date.now()}-2`);
  assert.deepEqual(read("kimi-last-recall.json"), { count: 3, kimi_session_id: "s-legacy", ts: 111 });
});

test("payload: auto-recall extracts prompt text from 0.38.0 parts array", async () => {
  const { server, requests, port } = await startRecordingServer();
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-prompt-"));
  try {
    const marker = "unique prompt marker zebra-4281";
    const { code } = await runHook("auto-recall.mjs", {
      stdin: JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "s-parts",
        cwd: "/tmp",
        // 0.38.0 shape: prompt is a content parts array, not a string.
        prompt: [{ type: "text", text: marker }],
        is_steer: false,
      }),
      env: baseEnv(port, sandbox),
    });
    assert.equal(code, 0);
    const hits = requests.filter((r) => r.body.includes(marker));
    assert.ok(hits.length > 0, "search request carries the real prompt text, not '[object Object]'");
    assert.ok(
      !requests.some((r) => r.body.includes("[object Object]")),
      "no stringified-object query leaks into requests",
    );
  } finally {
    server.close();
  }
});

test("D-5: auto-recall writes kimi-prefixed state only", async () => {
  const { server, port } = await startRecordingServer();
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-recall-state-"));
  try {
    const { code } = await runHook("auto-recall.mjs", {
      stdin: JSON.stringify({ session_id: "s1", cwd: "/tmp", prompt: "hi" }),
      env: baseEnv(port, sandbox),
    });
    assert.equal(code, 0);
    const stateDir = join(sandbox, "state");
    const files = existsSync(stateDir) ? readdirSync(stateDir) : [];
    assert.ok(files.includes("kimi-last-recall.json"), `got: ${files.join(", ")}`);
    assert.ok(!files.includes("last-recall.json"), "unprefixed name must not be written");
  } finally {
    server.close();
  }
});

test("MEDIUM-1: migration never claims another host's unprefixed files", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-claim-"));
  const stateDir = join(sandbox, "state");
  mkdirSync(stateDir, { recursive: true });

  const write = (name, data) => writeFileSync(join(stateDir, name), JSON.stringify(data));

  // Claude Code's snapshots — same unprefixed names we used to write, but
  // carrying Claude's identity markers (observed live on 2026-08-20).
  write("last-capture.json", { ov_session_id: "cc-9750e370-d1ab", cc_session_id: "9750e370-d1ab", turns_captured: 9 });
  write("last-recall.json", { cc_session_id: "9750e370-d1ab", count: 4 });
  write("last-session-event.json", { cc_session_id: "9750e370-d1ab", source: "resume" });
  // Unmarked files carry no ownership evidence either way — must be left
  // alone to rebuild naturally, not claimed.
  write("daily-stats.json", { date: "2026-08-19", archives: 4 });
  write("context-face.json", { legacy: true });
  write("recall-digest.json", { hash: "abc" });
  // Positively kimi-owned legacy files — these SHOULD still be claimed.
  write("capture-session_abc.json", { byteOffset: 42 });
  write("subagent-explore.json", { ovSessionId: "kimi-x__subagent-explore" });

  process.env.OPENVIKING_HOME = sandbox;
  await import(join(SCRIPTS, "lib", "state.mjs") + `?t=${Date.now()}`);

  const remaining = readdirSync(stateDir);
  // Foreign unprefixed files stay exactly where they were.
  for (const name of ["last-capture.json", "last-recall.json", "last-session-event.json"]) {
    assert.ok(remaining.includes(name), `foreign ${name} must stay in place`);
    assert.ok(
      !remaining.includes(`kimi-${name}`),
      `foreign ${name} must NOT be claimed as kimi-${name}`,
    );
  }
  // Unmarked files are not claimed either — no positive ownership evidence.
  for (const name of ["daily-stats.json", "context-face.json", "recall-digest.json"]) {
    assert.ok(remaining.includes(name), `unmarked ${name} must stay in place`);
    assert.ok(!remaining.includes(`kimi-${name}`), `unmarked ${name} must NOT be claimed`);
  }
  // Sanity: the positively-owned families still migrate.
  assert.ok(remaining.includes("kimi-capture-session_abc.json"), "kimi capture cursor claimed");
  assert.ok(remaining.includes("kimi-subagent-explore.json"), "kimi subagent state claimed");
});

test("MEDIUM-1: readJsonState treats a mis-claimed foreign snapshot as absent", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-readsniff-"));
  const stateDir = join(sandbox, "state");
  mkdirSync(stateDir, { recursive: true });
  // Simulates the bad by-name claim that happened on 2026-08-20: a kimi-*
  // file whose content is actually Claude's.
  writeFileSync(join(stateDir, "kimi-last-capture.json"),
    JSON.stringify({ ov_session_id: "cc-9750e370", cc_session_id: "9750e370", turns_captured: 9 }));
  // Own payload in the real write-path shape (both session fields present) —
  // the shape that HIGH-1 proved the guard must not trip over.
  const ownRecall = { count: 2, kimi_session_id: "s-real", ov_session_id: "kimi-s-real" };
  writeFileSync(join(stateDir, "kimi-last-recall.json"), JSON.stringify(ownRecall));

  process.env.OPENVIKING_HOME = sandbox;
  const state = await import(join(SCRIPTS, "lib", "state.mjs") + `?t=${Date.now()}`);

  assert.equal(state.readJsonState("kimi-last-capture.json"), null,
    "foreign payload under a kimi-* name must read as absent");
  assert.deepEqual(state.readJsonState("kimi-last-recall.json"), ownRecall,
    "own payload still reads normally");
});

test("HIGH-1: own last-capture payload (real write-path shape) reads back, never null", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-ownpayload-"));
  const stateDir = join(sandbox, "state");
  mkdirSync(stateDir, { recursive: true });
  // Exact shape auto-capture.mjs writes at all three sites: BOTH ov_session_id
  // (kimi- prefixed) AND kimi_session_id present.
  const own = {
    turns_captured: 2,
    turns_queued: 0,
    turns_failed: 0,
    pending_tokens: 0,
    commit_threshold: 20000,
    committed: false,
    commit_count: 0,
    total_message_count: 0,
    ov_session_id: "kimi-session_real-1",
    kimi_session_id: "session_real-1",
    ts: Date.now(),
  };
  writeFileSync(join(stateDir, "kimi-last-capture.json"), JSON.stringify(own));
  const ownEvent = { source: "resume", kimi_session_id: "session_real-1", ov_session_id: "kimi-session_real-1", had_context: true };
  writeFileSync(join(stateDir, "kimi-last-session-event.json"), JSON.stringify(ownEvent));

  process.env.OPENVIKING_HOME = sandbox;
  const state = await import(join(SCRIPTS, "lib", "state.mjs") + `?t=${Date.now()}`);

  assert.deepEqual(state.readJsonState("kimi-last-capture.json"), own,
    "own capture snapshot must NOT be misjudged as foreign");
  assert.deepEqual(state.readJsonState("kimi-last-session-event.json"), ownEvent,
    "own session-event snapshot must NOT be misjudged as foreign");
});

test("HIGH-1: reconcileKnownFailedCapture rewinds after a failed capture", async () => {
  const { server, requests, port } = await startRecordingServer();
  const sandbox = mkdtempSync(join(tmpdir(), "ov-kimi-reconcile-"));
  try {
    const sessionId = "reconcile-1";
    writeWire(sandbox, sessionId, "first attempt content", "first answer");
    const wirePath = join(sandbox, "kimi-sessions", "wd_test", `session_${sessionId}`, "agents", "main", "wire.jsonl");
    const wireSize = readFileSync(wirePath).length;

    // Seed the exact on-disk state a failed capture leaves behind: cursor
    // fully advanced, and last-capture saying every turn failed to send.
    const stateDir = join(sandbox, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, `kimi-capture-${sessionId}.json`), JSON.stringify({ byteOffset: wireSize }));
    writeFileSync(join(stateDir, "kimi-last-capture.json"), JSON.stringify({
      turns_captured: 0,
      turns_queued: 0,
      turns_failed: 2,
      ov_session_id: `kimi-${sessionId}`,
      kimi_session_id: sessionId,
    }));

    const { code, stderr } = await runHook("auto-capture.mjs", {
      stdin: JSON.stringify({ hook_event_name: "Stop", session_id: sessionId, cwd: "/tmp" }),
      env: baseEnv(port, sandbox),
    });
    assert.equal(code, 0, stderr);
    const messages = batchMessageBodies(requests, sessionId);
    assert.ok(messages.length > 0,
      "reconcile must rewind the cursor and re-send the turns the failed capture lost");
  } finally {
    server.close();
  }
});
