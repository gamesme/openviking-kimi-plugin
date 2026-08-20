/**
 * Shared configuration loader for the Kimi Code OpenViking memory plugin.
 *
 * Resolution priority (highest → lowest):
 *   1. Environment variables (OPENVIKING_*)
 *   2. ovcli.conf (CLI client config: url, api_key, account, user) — connection only
 *   3. ov.conf fields (server section + kimi_code section) — legacy; new deployments should
 *      prefer env vars. Tuning fields under kimi_code.* are still honored for backward compat.
 *   4. Built-in defaults
 *
 * Enable/disable:
 *   - OPENVIKING_MEMORY_ENABLED env var (0/false/no = off, 1/true/yes = on)
 *   - kimi_code.enabled field in ov.conf (false = off)
 *   - Fallback: enabled when ov.conf or ovcli.conf exists, disabled otherwise
 *
 * Env vars covered (full list):
 *   Connection / identity:
 *     OPENVIKING_URL / OPENVIKING_BASE_URL, OPENVIKING_API_KEY / OPENVIKING_BEARER_TOKEN,
 *     OPENVIKING_ACCOUNT, OPENVIKING_USER, OPENVIKING_PEER_ID
 *   Recall tuning:
 *     OPENVIKING_AUTO_RECALL, OPENVIKING_RECALL_LIMIT, OPENVIKING_RECALL_TOKEN_BUDGET,
 *     OPENVIKING_RECALL_MAX_CONTENT_CHARS, OPENVIKING_RECALL_PREFER_ABSTRACT,
 *     OPENVIKING_SCORE_THRESHOLD, OPENVIKING_MIN_QUERY_LENGTH, OPENVIKING_LOG_RANKING_DETAILS,
 *     OPENVIKING_RECALL_PEER_SCOPE, OPENVIKING_RECALL_COMPRESS
 *   Capture tuning:
 *     OPENVIKING_AUTO_CAPTURE, OPENVIKING_CAPTURE_MODE, OPENVIKING_CAPTURE_MAX_LENGTH,
 *     OPENVIKING_CAPTURE_ASSISTANT_TURNS, OPENVIKING_COMMIT_TOKEN_THRESHOLD,
 *     OPENVIKING_RESUME_CONTEXT_BUDGET
 *   Lifecycle / behavior:
 *     OPENVIKING_TIMEOUT_MS, OPENVIKING_CAPTURE_TIMEOUT_MS, OPENVIKING_WRITE_PATH_ASYNC,
 *     OPENVIKING_BYPASS_SESSION, OPENVIKING_BYPASS_SESSION_PATTERNS (CSV)
 *   Profile injection (session_start):
 *     OPENVIKING_NO_AUTO_INJECT, OPENVIKING_PROFILE_TOKEN_BUDGET
 *   Misc:
 *     OPENVIKING_MEMORY_ENABLED, OPENVIKING_DEBUG, OPENVIKING_DEBUG_LOG,
 *     OPENVIKING_CONFIG_FILE, OPENVIKING_CLI_CONFIG_FILE
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import { buildUserAgent, readManifestVersion } from "./shared/credentials.mjs";
import { HARNESS_KEYS, loadPluginSettings, normalizeRewriteMode } from "./shared/plugin-config.mjs";

const DEFAULT_OV_CONF_PATH = join(homedir(), ".openviking", "ov.conf");
const DEFAULT_OVCLI_CONF_PATH = join(homedir(), ".openviking", "ovcli.conf");

/**
 * This plugin's peer identity is pinned: it always writes to and reads from
 * peers/kimi/. Resolution order: OPENVIKING_PEER_ID env → ovcli.conf
 * plugin.kimi.peerId (merged into the kimi_code settings) → this default.
 * There is deliberately NO cwd-derived fallback — deriving the peer from the
 * working directory once wrote memories into a garbage peer ("-Users-gamesme",
 * 2026-08-20) and is banned outright.
 */
export const DEFAULT_PEER_ID = "kimi";
const USER_AGENT = buildUserAgent(
  "kimi-code",
  readManifestVersion(new URL("../../kimi.plugin.json", import.meta.url)),
);

function num(val, fallback) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function str(val, fallback) {
  if (typeof val === "string" && val.trim()) return val.trim();
  return fallback;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function envBool(name) {
  const v = process.env[name];
  if (v == null || v === "") return undefined;
  const lower = v.trim().toLowerCase();
  if (lower === "0" || lower === "false" || lower === "no") return false;
  if (lower === "1" || lower === "true" || lower === "yes") return true;
  return undefined;
}

/**
 * Try to load and parse a JSON config file. Returns parsed object or null.
 */
function tryLoadJsonFile(envVar, defaultPath) {
  const configPath = resolvePath(
    (process.env[envVar] || defaultPath).replace(/^~/, homedir()),
  );

  let raw;
  try {
    raw = readFileSync(configPath, "utf-8");
  } catch {
    return null;
  }

  try {
    return { configPath, file: JSON.parse(raw) };
  } catch {
    return null;
  }
}

/**
 * Determine whether the plugin is enabled.
 *
 * Priority:
 *   1. OPENVIKING_MEMORY_ENABLED env var
 *   2. kimi_code.enabled in ov.conf
 *   3. Whether ov.conf or ovcli.conf exists and is parseable
 *
 * When force-enabled via env var (=1) without config files, the caller must
 * provide connection info via other env vars (OPENVIKING_URL, etc.).
 */
export function isPluginEnabled() {
  const envEnabled = envBool("OPENVIKING_MEMORY_ENABLED");
  if (envEnabled !== undefined) return envEnabled;

  const ovConf = tryLoadJsonFile("OPENVIKING_CONFIG_FILE", DEFAULT_OV_CONF_PATH);
  if (ovConf) {
    const kc = ovConf.file.kimi_code || {};
    if (kc.enabled === false) return false;
    return true;
  }

  // No ov.conf — check if ovcli.conf exists (sufficient for connection info)
  const cliConf = tryLoadJsonFile("OPENVIKING_CLI_CONFIG_FILE", DEFAULT_OVCLI_CONF_PATH);
  if (cliConf) return true;

  return false;
}

/**
 * Load the full plugin configuration.
 *
 * Resolution: env vars → ovcli.conf → ov.conf → defaults.
 */
export function loadConfig() {
  const ovConf = tryLoadJsonFile("OPENVIKING_CONFIG_FILE", DEFAULT_OV_CONF_PATH);
  const cliConf = tryLoadJsonFile("OPENVIKING_CLI_CONFIG_FILE", DEFAULT_OVCLI_CONF_PATH);

  const ovFile = ovConf?.file || {};
  const cliFile = cliConf?.file || {};
  const configPath = ovConf?.configPath || cliConf?.configPath || null;

  const server = ovFile.server || {};
  // ovcli.conf plugin.<harness> overrides plugin.* which overrides ov.conf's
  // kimi_code section, so client-side tuning no longer needs a server config.
  const pluginSettings = loadPluginSettings(HARNESS_KEYS.kimi);
  const kc = { ...(ovFile.kimi_code || {}), ...pluginSettings };

  // baseUrl: env → ovcli.url → ov.server.url → http://{host}:{port}
  const envUrl = str(process.env.OPENVIKING_URL, null) || str(process.env.OPENVIKING_BASE_URL, null);
  let baseUrl;
  if (envUrl) {
    baseUrl = envUrl.replace(/\/+$/, "");
  } else if (cliFile.url) {
    baseUrl = str(cliFile.url, "").replace(/\/+$/, "");
  } else if (server.url) {
    baseUrl = str(server.url, "").replace(/\/+$/, "");
  } else {
    const host = str(server.host, "127.0.0.1").replace("0.0.0.0", "127.0.0.1");
    const port = Math.floor(num(server.port, 1933));
    baseUrl = `http://${host}:${port}`;
  }

  // apiKey: env → ovcli.api_key → kc.apiKey → server.root_api_key
  // Accepts OPENVIKING_BEARER_TOKEN or OPENVIKING_API_KEY (sent as Bearer either way).
  const apiKey = str(process.env.OPENVIKING_BEARER_TOKEN, null)
    || str(process.env.OPENVIKING_API_KEY, null)
    || str(cliFile.api_key, null)
    || str(kc.apiKey, null)
    || str(server.root_api_key, "");

  // accountId: env → ovcli.account → kc.accountId → ""
  const accountId = str(process.env.OPENVIKING_ACCOUNT, null)
    || str(cliFile.account, null)
    || str(kc.accountId, "");

  // userId: env → ovcli.user → kc.userId → ""
  const userId = str(process.env.OPENVIKING_USER, null)
    || str(cliFile.user, null)
    || str(kc.userId, "");

  const peerId = str(process.env.OPENVIKING_PEER_ID, null)
    || str(kc.peerId, null)
    || str(kc.peer_id, null)
    || DEFAULT_PEER_ID;
  const recallPeerScopeRaw = str(
    process.env.OPENVIKING_RECALL_PEER_SCOPE,
    str(kc.recallPeerScope, "all"),
  );
  const recallPeerScope = recallPeerScopeRaw === "actor" ? "actor" : "all";

  // Each tuning field follows env > ovcli.conf is N/A (CLI doesn't carry tuning) >
  // ov.conf kc.* > built-in default. Env var names are flat OPENVIKING_* (no Kimi
  // namespace) to match the existing connection-field convention; they are only
  // read by this plugin's hooks.

  const debug = envBool("OPENVIKING_DEBUG") ?? (kc.debug === true);
  const defaultLogPath = join(homedir(), ".openviking", "logs", "kimi-hooks.log");
  const debugLogPath = str(process.env.OPENVIKING_DEBUG_LOG, defaultLogPath);

  const timeoutMs = Math.max(1000, Math.floor(num(
    process.env.OPENVIKING_TIMEOUT_MS,
    num(kc.timeoutMs, 15000),
  )));
  const captureTimeoutMs = Math.max(1000, Math.floor(num(
    process.env.OPENVIKING_CAPTURE_TIMEOUT_MS,
    num(kc.captureTimeoutMs, Math.max(timeoutMs * 2, 30000)),
  )));

  // captureMode whitelist: env or kc, only "keyword" flips it; anything else → "semantic"
  const captureModeRaw = str(process.env.OPENVIKING_CAPTURE_MODE, str(kc.captureMode, "semantic"));
  const captureMode = captureModeRaw === "keyword" ? "keyword" : "semantic";

  // bypassSessionPatterns: env CSV overrides ov.conf array entirely
  const envPatterns = str(process.env.OPENVIKING_BYPASS_SESSION_PATTERNS, null);
  const bypassSessionPatterns = envPatterns
    ? envPatterns.split(",").map((s) => s.trim()).filter(Boolean)
    : (Array.isArray(kc.bypassSessionPatterns)
        ? kc.bypassSessionPatterns.filter((p) => typeof p === "string" && p.trim())
        : []);

  return {
    configPath,
    baseUrl,
    apiKey,
    accountId,
    userId,
    peerId,
    timeoutMs,
    userAgent: USER_AGENT,

    // Recall
    autoRecall: envBool("OPENVIKING_AUTO_RECALL") ?? (kc.autoRecall !== false),
    recallLimit: Math.max(1, Math.floor(num(
      process.env.OPENVIKING_RECALL_LIMIT,
      num(kc.recallLimit, 10),
    ))),
    recallLimitConfigured: Boolean(process.env.OPENVIKING_RECALL_LIMIT) ||
      hasOwn(kc, "recallLimit"),
    scoreThreshold: Math.min(1, Math.max(0, num(
      process.env.OPENVIKING_SCORE_THRESHOLD,
      num(kc.scoreThreshold, 0.35),
    ))),
    minQueryLength: Math.max(1, Math.floor(num(
      process.env.OPENVIKING_MIN_QUERY_LENGTH,
      num(kc.minQueryLength, 3),
    ))),
    logRankingDetails: envBool("OPENVIKING_LOG_RANKING_DETAILS") ?? (kc.logRankingDetails === true),
    // Ported from openclaw DEFAULT_RECALL_MAX_CONTENT_CHARS / DEFAULT_RECALL_TOKEN_BUDGET /
    // DEFAULT_RECALL_PREFER_ABSTRACT (openclaw-plugin/config.ts:44-47).
    recallMaxContentChars: Math.max(50, Math.floor(num(
      process.env.OPENVIKING_RECALL_MAX_CONTENT_CHARS,
      num(kc.recallMaxContentChars, 500),
    ))),
    recallTokenBudget: Math.max(200, Math.floor(num(
      process.env.OPENVIKING_RECALL_TOKEN_BUDGET,
      num(kc.recallTokenBudget, 2000),
    ))),
    recallPreferAbstract: envBool("OPENVIKING_RECALL_PREFER_ABSTRACT") ?? (kc.recallPreferAbstract !== false),
    recallPeerScope,

    // Server-side context assembly (/search mode="context").
    recallMaxTokens: Math.max(64, Math.floor(num(
      process.env.OPENVIKING_RECALL_MAX_TOKENS,
      num(kc.recallMaxTokens, 1600),
    ))),
    recallMaxTokensConfigured: Boolean(process.env.OPENVIKING_RECALL_MAX_TOKENS) ||
      hasOwn(kc, "recallMaxTokens"),
    recallDedupTurns: Math.max(0, Math.floor(num(
      process.env.OPENVIKING_RECALL_DEDUP_TURNS,
      num(kc.recallDedupTurns, 5),
    ))),
    recallQueryExpansion: str(
      process.env.OPENVIKING_RECALL_QUERY_EXPANSION,
      str(kc.recallQueryExpansion, "auto"),
    ) === "off" ? "off" : "auto",
    recallQueryExpansionConfigured: Boolean(process.env.OPENVIKING_RECALL_QUERY_EXPANSION) ||
      hasOwn(kc, "recallQueryExpansion"),
    // Digest compression defaults to auto: prefer the local host CLI and fall
    // back to the server when it is unavailable. A failed digest still falls
    // back to the uncompressed context block.
    // OPENVIKING_RECALL_REWRITE / recallRewrite are legacy aliases. Keep the
    // internal field name because the shared core maps this mode to the
    // server's `rewrite` request field.
    recallRewrite: normalizeRewriteMode(
      process.env.OPENVIKING_RECALL_COMPRESS
        ?? process.env.OPENVIKING_RECALL_REWRITE
        ?? kc.recallCompress
        ?? kc.recallRewrite,
      "auto",
    ),
    // 0 keeps the built-in default, which outlasts the server's rewrite fuse.
    recallContextTimeoutMs: Math.max(0, Math.floor(num(
      process.env.OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS,
      num(kc.recallContextTimeoutMs, 0),
    ))),
    recallCompressMinInputChars: Math.max(0, Math.floor(num(
      process.env.OPENVIKING_RECALL_COMPRESS_MIN_INPUT_CHARS,
      num(kc.recallCompressMinInputChars, 1500),
    ))),
    recallCompressMaxInputChars: Math.max(1000, Math.floor(num(
      process.env.OPENVIKING_RECALL_COMPRESS_MAX_INPUT_CHARS,
      num(kc.recallCompressMaxInputChars, 18000),
    ))),
    recallCompressMaxBullets: Math.max(1, Math.floor(num(
      process.env.OPENVIKING_RECALL_COMPRESS_MAX_BULLETS,
      num(kc.recallCompressMaxBullets, 6),
    ))),
    recallCompressMaxBulletsConfigured:
      Boolean(process.env.OPENVIKING_RECALL_COMPRESS_MAX_BULLETS) ||
      hasOwn(kc, "recallCompressMaxBullets"),

    // Capture
    autoCapture: envBool("OPENVIKING_AUTO_CAPTURE") ?? (kc.autoCapture !== false),
    captureMode,
    captureMaxLength: Math.max(200, Math.floor(num(
      process.env.OPENVIKING_CAPTURE_MAX_LENGTH,
      num(kc.captureMaxLength, 24000),
    ))),
    // Tool output is reported verbatim; the server owns truncation via
    // tool_output_externalization (threshold_chars, default 20000). This cap only
    // guards against pathological payloads.
    captureToolMaxChars: Math.max(200, Math.floor(num(
      process.env.OPENVIKING_CAPTURE_TOOL_MAX_CHARS,
      num(kc.captureToolMaxChars, 1000000),
    ))),
    captureTimeoutMs,
    // Default true: a "memory plugin" without assistant-side capture only sees half the
    // conversation, which makes extraction noticeably worse. Operators who want the old
    // user-only behavior can set OPENVIKING_CAPTURE_ASSISTANT_TURNS=0 or
    // kimi_code.captureAssistantTurns=false.
    captureAssistantTurns: envBool("OPENVIKING_CAPTURE_ASSISTANT_TURNS") ?? (kc.captureAssistantTurns !== false),
    // P0-2: client-driven commit threshold (ported from openclaw afterTurn).
    // Default 20000 aligns with openclaw; lower values produce archives faster.
    commitTokenThreshold: Math.max(1000, Math.floor(num(
      process.env.OPENVIKING_COMMIT_TOKEN_THRESHOLD,
      num(kc.commitTokenThreshold, 20000),
    ))),
    commitKeepRecentCount: Math.max(0, Math.floor(num(
      process.env.OPENVIKING_COMMIT_KEEP_RECENT_COUNT,
      num(kc.commitKeepRecentCount, 10),
    ))),

    // P0-3b: token budget for session-start archive-overview fetch
    resumeContextBudget: Math.max(1024, Math.floor(num(
      process.env.OPENVIKING_RESUME_CONTEXT_BUDGET,
      num(kc.resumeContextBudget, 32000),
    ))),

    // Session-start profile injection: pull profile.md + ls of preferences/
    // and entities/ on every session_start (startup/resume), independent of
    // UserPromptSubmit auto-recall. Subagents skip entirely (handled by
    // subagent-start.mjs not invoking buildProfileBlock).
    noAutoInject: envBool("OPENVIKING_NO_AUTO_INJECT") ?? (kc.noAutoInject === true),
    profileTokenBudget: Math.max(500, Math.floor(num(
      process.env.OPENVIKING_PROFILE_TOKEN_BUDGET,
      num(kc.profileTokenBudget, 10000),
    ))),

    // P1-15: bypass patterns (glob) — when the Kimi session_id or cwd matches,
    // skip capture/recall entirely. Useful for one-off scratch sessions that
    // should not contaminate OV.
    bypassSessionPatterns,
    bypassSession: envBool("OPENVIKING_BYPASS_SESSION") ?? false,

    // Write-path async: auto-capture / session-end / subagent-stop fire-and-
    // forget via a detached child process, so the hook returns to Kimi instantly.
    // pre-compact stays sync regardless (Kimi rewrites context right after).
    // Default on — OV commit is already half-async server-side, so eventual
    // consistency matches the sync path.
    writePathAsync: envBool("OPENVIKING_WRITE_PATH_ASYNC") ?? (kc.writePathAsync !== false),

    // Debug
    debug,
    debugLogPath,
  };
}
