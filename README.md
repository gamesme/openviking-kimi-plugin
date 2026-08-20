# OpenViking Memory Plugin for Kimi Code CLI

Long-term semantic memory for [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code), powered by [OpenViking](https://github.com/volcengine/OpenViking). Recall happens automatically before every prompt, capture happens automatically after every turn — no MCP tool calls required from the model.

[中文文档](./README_CN.md)

## Quick Start

### 1. Have an OpenViking server reachable

Either run one locally or point at a remote one. Default port is `1933`; local mode runs without authentication.

```bash
curl http://localhost:1933/health   # or your remote URL
```

### 2. Tell the plugin where the server is

Easiest path — write `~/.openviking/ovcli.conf` (the same file the `ov` CLI uses):

```json
{
  "url": "https://your-openviking-server.example.com",
  "api_key": "<your-api-key>",
  "account": "my-team",
  "user": "alice"
}
```

For purely local mode (`http://127.0.0.1:1933` with no auth) you can skip this step entirely.

### 3. Install the plugin

From a local checkout or a GitHub URL, inside Kimi Code:

```
/plugins install /path/to/openviking-kimi-plugin
```

Restart Kimi Code afterwards so the hooks, MCP server, and session-start skill are picked up.

### 4. Verify

Run `/ov` (registered as `/openviking-memory:ov`) to print the plugin status: server health, identity, last recall/capture, toggles, and which config source is in play.

If hooks don't seem to fire, set `OPENVIKING_DEBUG=1` and check `~/.openviking/logs/kimi-hooks.log`.

## How it works

- **Recall** — every user prompt triggers a search against OpenViking; the best hits are injected as an `<openviking-context>` block (Kimi appends hook stdout to the conversation on exit 0).
- **Capture** — after each turn (Stop hook), the plugin incrementally parses the session's `wire.jsonl` (`~/.kimi-code/sessions/<wd_*>/session_<id>/agents/main/wire.jsonl`) and pushes new user/assistant turns to a persistent OV session `kimi-<session_id>`. Turns that never reach Stop — interrupted (Interrupt hook) or failed (StopFailure hook) — are captured the same way and tagged with the termination reason. When server-reported pending tokens cross `commitTokenThreshold` (default 20000), the session is committed and OV extracts long-term memories in the background.
- **MCP tools** — the manifest declares a local stdio MCP server (`servers/mcp-proxy.mjs`) that forwards JSON-RPC to the OpenViking server's native `/mcp` endpoint, so the model can call `find` / `search` / `read` / `remember` / `add_resource` / … on demand.

## Hook event map

| Kimi event         | Script                     | Timeout | Action |
|--------------------|----------------------------|---------|--------|
| `SessionStart`     | `session-start.mjs`        | 120s    | Inject user profile (+ archive overview on `resume`) |
| `UserPromptSubmit` | `auto-recall.mjs`          | 60s     | Search OV → rank → print `<openviking-context>` block within a token budget |
| `PreToolUse`       | `uri-guard.mjs`            | 5s      | Matcher `Read\|Glob\|Grep`: deny filesystem access to `viking://` URIs, point at the MCP tools |
| `Stop`             | `auto-capture.mjs`         | 45s     | Incrementally parse wire.jsonl → push new turns → commit over threshold (async-detached) |
| `Interrupt`        | `abend-capture.mjs`        | 45s     | `Stop` never fires on user interrupts — capture the broken turn, tagged `interrupt (<reason>)` |
| `StopFailure`      | `abend-capture.mjs`        | 45s     | Capture the errored turn, tagged `stop_failure (<error_type>)` |
| `PreCompact`       | `pre-compact.mjs`          | 30s     | Synchronous commit before Kimi rewrites the context |
| `SessionEnd`       | `session-end.mjs`          | 30s     | Final commit (async-detached) |
| `SubagentStart`    | `subagent-start.mjs`       | 10s     | Derive isolated OV session id for the subagent, persist start state |
| `SubagentStop`     | `subagent-stop.mjs`        | 45s     | Read subagent wire.jsonl → push to isolated session → commit (async-detached) |

### Full event coverage (Kimi Code 0.38.0)

The 0.38.0 runtime exposes 20 hook events (verified against the binary's
`HOOK_EVENT_TYPES` in `agent-core-v2` and the official docs). The plugin
hooks 10; the other 10 are deliberately not hooked:

| Event                 | Hooked | Why / why not |
|-----------------------|--------|---------------|
| `SessionStart`        | ✓ | Profile + archive injection |
| `UserPromptSubmit`    | ✓ | Auto-recall |
| `PreToolUse`          | ✓ | viking:// URI guard |
| `Stop`                | ✓ | Incremental capture |
| `Interrupt`           | ✓ | Interrupted turns never reach `Stop` (`runStop` starts with `throwIfAborted`) |
| `StopFailure`         | ✓ | Errored turns never reach `Stop` |
| `PreCompact`          | ✓ | Commit before context rewrite |
| `SessionEnd`          | ✓ | Final commit |
| `SubagentStart`       | ✓ | Subagent OV session setup |
| `SubagentStop`        | ✓ | Subagent transcript capture |
| `PostToolUse`         | — | Observation-only in Kimi (fired via `fireAndForget`, results discarded) — the Claude plugin's skill-experience injection has no channel to reach the context, so there is nothing useful to do here. See "Differences from the Claude Code plugin". |
| `PostToolUseFailure`  | — | Tool failures are already captured from `wire.jsonl` (`tool.result` with `is_error`); the hook would duplicate them |
| `PermissionRequest`   | — | Approval prompts are not conversation content; no memory value |
| `PermissionResult`    | — | Same as above |
| `UserPromptQueued`    | — | The queued prompt is captured from `wire.jsonl` when its turn runs; hooking it would duplicate the user message |
| `TurnStarted`         | — | Turn content is captured at turn end (`Stop`/`Interrupt`/`StopFailure`); a turn-start event adds nothing |
| `TaskStarted`         | — | Background-task lifecycle noise; task output enters the transcript and is captured normally |
| `SessionHeartbeat`    | — | 60s timer exists only when hooked; everything it could capture is already covered by turn-end events |
| `PostCompact`         | — | `PreCompact` already committed pending messages; nothing new exists between the two events |
| `Notification`        | — | Background-task status pings; no conversation content |

## Configuration

### Resolution priority

Every plugin field follows this chain (highest → lowest):

1. **Environment variables** (`OPENVIKING_*`)
2. **`ovcli.conf`** — CLI client config (`~/.openviking/ovcli.conf` or `OPENVIKING_CLI_CONFIG_FILE`); connection fields plus an optional `plugin` / `plugin.kimi` tuning section
3. **`ov.conf`** — server config (`~/.openviking/ov.conf` or `OPENVIKING_CONFIG_FILE`); reads `server.url`, `server.root_api_key`, and a legacy `kimi_code` block
4. **Built-in defaults** (`http://127.0.0.1:1933`, no auth)

The same chain drives the stdio MCP proxy.

### Main environment variables

#### Connection / identity

| Env Var                                          | Description                                        |
|--------------------------------------------------|----------------------------------------------------|
| `OPENVIKING_URL` / `OPENVIKING_BASE_URL`         | Full server URL                                    |
| `OPENVIKING_API_KEY` / `OPENVIKING_BEARER_TOKEN` | API key; sent as `Authorization: Bearer <key>`     |
| `OPENVIKING_ACCOUNT`                             | Multi-tenant account (`X-OpenViking-Account`)      |
| `OPENVIKING_USER`                                | Multi-tenant user (`X-OpenViking-User`)            |
| `OPENVIKING_PEER_ID`                             | Override the peer for recall and capture (default `kimi`) |

The peer identity is **pinned**: `OPENVIKING_PEER_ID` → `plugin.kimi.peerId` in `ovcli.conf` → built-in default `kimi`. It is never derived from the working directory — a cwd-derived fallback once wrote memories into a garbage peer (`-Users-gamesme`) and has been removed entirely. Hooks and the MCP proxy resolve the peer through the same config chain, so they cannot drift.

#### Recall tuning

| Env Var                              | Default | Description                                  |
|--------------------------------------|---------|----------------------------------------------|
| `OPENVIKING_AUTO_RECALL`             | `true`  | Enable auto-recall on every user prompt      |
| `OPENVIKING_RECALL_LIMIT`            | `10`    | Legacy quota-scaling input                   |
| `OPENVIKING_RECALL_TOKEN_BUDGET`     | `2000`  | Inline token budget for the raw-find fallback |
| `OPENVIKING_RECALL_MAX_TOKENS`       | `1600`  | Token budget for server-assembled context    |
| `OPENVIKING_RECALL_PEER_SCOPE`       | `all`   | `all` recalls other projects (penalized); `actor` isolates |
| `OPENVIKING_RECALL_COMPRESS`         | `auto`  | Digest compression: `off` / `client` (`kimi -p`) / `server` / `auto` |
| `OPENVIKING_SCORE_THRESHOLD`         | `0.35`  | Min relevance score (0–1)                    |
| `OPENVIKING_MIN_QUERY_LENGTH`        | `3`     | Skip recall for very short queries           |

#### Capture tuning

| Env Var                              | Default    | Description                                   |
|--------------------------------------|------------|-----------------------------------------------|
| `OPENVIKING_AUTO_CAPTURE`            | `true`     | Enable capture; also gates the write hooks (PreCompact / SessionEnd / SubagentStop) |
| `OPENVIKING_CAPTURE_MODE`            | `semantic` | `semantic` (always) or `keyword` (trigger-based) |
| `OPENVIKING_CAPTURE_ASSISTANT_TURNS` | `true`     | Include assistant turns; `0` for user-only    |
| `OPENVIKING_CAPTURE_TOOL_MAX_CHARS`  | `1000000`  | Guard cap on one tool part's output           |
| `OPENVIKING_COMMIT_TOKEN_THRESHOLD`  | `20000`    | Pending-token threshold for client-driven commit |
| `OPENVIKING_RESUME_CONTEXT_BUDGET`   | `32000`    | Token budget for archive overview on resume   |

#### Lifecycle / misc

| Env Var                              | Default | Description                                     |
|--------------------------------------|---------|-------------------------------------------------|
| `OPENVIKING_TIMEOUT_MS`              | `15000` | HTTP timeout for recall + general requests      |
| `OPENVIKING_CAPTURE_TIMEOUT_MS`      | `30000` | HTTP timeout for the capture path               |
| `OPENVIKING_WRITE_PATH_ASYNC`        | `true`  | Detach write hooks into a background worker     |
| `OPENVIKING_BYPASS_SESSION`          | `false` | `1`/`true` skips every hook in the process      |
| `OPENVIKING_BYPASS_SESSION_PATTERNS` | `""`    | CSV of glob patterns matched against session_id or cwd |
| `OPENVIKING_MEMORY_ENABLED`          | (auto)  | `0` forces off; `1` forces on                   |
| `OPENVIKING_NO_AUTO_INJECT`          | `false` | Disable the session-start profile injection     |
| `OPENVIKING_DEBUG`                   | `false` | Write hook logs to `~/.openviking/logs/kimi-hooks.log` |
| `OPENVIKING_DEBUG_LOG`               | see above | Override log path                             |
| `OPENVIKING_KIMI_SESSIONS_DIR`       | `~/.kimi-code/sessions` | Override session storage root (mainly for tests) |

### Enable / disable

1. `OPENVIKING_MEMORY_ENABLED` env var — `0`/`false`/`no` forces off; `1`/`true`/`yes` forces on
2. `kimi_code.enabled: false` in `ov.conf` disables
3. Fallback: enabled if `ov.conf` or `ovcli.conf` exists; otherwise silently disabled (hooks pass through)

### Bypass a session

```bash
# Persistent: any session whose session_id or cwd matches a pattern
export OPENVIKING_BYPASS_SESSION_PATTERNS='/tmp/**,**/scratch/**'

# Or one-shot:
OPENVIKING_BYPASS_SESSION=1 kimi
```

When bypass is active, every hook exits 0 immediately without contacting OpenViking.

## Differences from the Claude Code plugin

- **Injection contract** — Claude hooks return JSON `hookSpecificOutput.additionalContext`; Kimi appends the hook's stdout to the conversation on exit 0. The recall/session-start hooks therefore print plain text and stay completely silent when there is nothing to inject.
- **Transcript source** — Claude passes `transcript_path`; Kimi does not. Capture locates `~/.kimi-code/sessions/*/session_<id>/agents/<agent>/wire.jsonl` from the payload's `session_id` and parses it incrementally (byte-offset state in `~/.openviking/state/kimi-capture-<id>.json`).
- **Interrupted / failed turns** — Kimi's `Stop` hook never fires for interrupted or errored turns; the runtime fires `Interrupt` / `StopFailure` instead. Claude Code has no such events, so the Claude plugin silently loses those turns; this plugin captures them via `abend-capture.mjs` and tags them with the termination reason.
- **State isolation** — `~/.openviking/state/` is shared across harness plugins and Kimi provides no per-plugin data directory, so every state file this plugin writes carries a `kimi-` prefix (legacy unprefixed files are migrated losslessly on first run).
- **OV session prefix** — `kimi-<session_id>` (subagents: `kimi-<id>__subagent-<name>`) instead of `cc-<id>`.
- **Legacy config block** — `kimi_code` in `ov.conf` / `plugin.kimi` in `ovcli.conf` instead of `claude_code`.
- **Host compressor** — digest compression shells out to `kimi -p` instead of `claude -p`.
- **No statusline** — Kimi's TUI has no custom statusline API; `/ov` covers the same ground on demand.
- **Skill-experience hook** — the Claude plugin's PostToolUse `Read(SKILL.md)` experience injection is **not ported, by design**: Kimi's `PostToolUse` is observation-only (the runtime fires it via `fireAndForget` and discards the result, verified in the 0.38.0 binary), so injected context would never reach the conversation. Without a delivery channel the feature would be dead code.

## Debugging

Set `OPENVIKING_DEBUG=1` (or `kimi_code.debug: true` in `ov.conf`) to write JSONL hook logs to `~/.openviking/logs/kimi-hooks.log`. Each hook logs its start, skip reasons, push/commit results, and the payload's top-level keys (`stdin_keys` stage) — useful because Kimi's hook payload field names are not fully documented.

Tests:

```bash
npm test    # node --test tests/*.test.mjs — offline smoke tests, no server needed
```

## Troubleshooting

| Symptom                          | Cause                                             | Fix |
|----------------------------------|---------------------------------------------------|-----|
| Plugin not activating            | No `ov.conf` / `ovcli.conf` found                 | Create one, or set `OPENVIKING_MEMORY_ENABLED=1` plus `OPENVIKING_URL` / `OPENVIKING_API_KEY` |
| Hooks fire but recall is empty   | Server not running, or wrong URL                  | `curl <url>/health`; run `/ov` |
| Capture pushes 0 turns           | wire.jsonl not located (session_id mismatch)      | Enable `OPENVIKING_DEBUG=1`, check the `input_check` skip in `kimi-hooks.log` |
| Remote auth 401 / 403            | API key / account / user header mismatch          | Verify `OPENVIKING_API_KEY`, `OPENVIKING_ACCOUNT`, `OPENVIKING_USER` |
| `Stop` hook slow                 | Server slow + sync write path                     | Keep `OPENVIKING_WRITE_PATH_ASYNC=1` (default) |
| Old context re-appearing in OV   | Recall block captured back into OV                | Capture strips `<openviking-context>` / `<system-reminder>` / `<relevant-memories>` before pushing; update if you forked early |
| MCP tools missing                | Proxy not started or stale config                 | Restart Kimi Code after changing `ovcli.conf`; check `kimi-hooks.log` with `OPENVIKING_DEBUG=1` |

## Plugin structure

```
openviking-kimi-plugin/
├── kimi.plugin.json         # plugin manifest (hooks, MCP server, skill, command)
├── servers/
│   └── mcp-proxy.mjs        # stdio -> OpenViking /mcp bridge
├── hooks/scripts/
│   ├── config.mjs           # shared config loader (env > ovcli.conf > ov.conf)
│   ├── debug-log.mjs        # log helper for ~/.openviking/logs/kimi-hooks.log
│   ├── auto-recall.mjs      # UserPromptSubmit
│   ├── auto-capture.mjs     # Stop
│   ├── abend-capture.mjs    # Interrupt + StopFailure
│   ├── session-start.mjs    # SessionStart
│   ├── pre-compact.mjs      # PreCompact
│   ├── session-end.mjs      # SessionEnd
│   ├── subagent-start.mjs   # SubagentStart
│   ├── subagent-stop.mjs    # SubagentStop
│   ├── uri-guard.mjs        # PreToolUse viking:// guard
│   ├── ov-status.mjs        # /ov slash command backend
│   ├── lib/
│   │   ├── ov-session.mjs   # OV HTTP client + session helpers + bypass check
│   │   ├── transcript.mjs   # wire.jsonl locator + incremental parser
│   │   ├── host-compressor.mjs # kimi -p digest compressor
│   │   ├── main-guard.mjs   # realpath-based entry-point check
│   │   ├── async-writer.mjs # detached-worker helper (re-export)
│   │   ├── pending-queue.mjs / profile-inject.mjs / state.mjs (kimi-prefixed, self-migrating)
│   └── shared/              # harness-agnostic modules from OpenViking's memory-plugin-shared
├── skills/openviking-memory/SKILL.md  # sessionStart skill
├── commands/ov.md           # /openviking-memory:ov status command
├── tests/smoke.test.mjs     # offline smoke tests (node --test)
└── package.json             # type:module marker only — zero runtime deps
```

All code is Node.js 18+ native ESM with zero npm dependencies.

## License

Apache-2.0 — same as [OpenViking](https://github.com/volcengine/OpenViking).
