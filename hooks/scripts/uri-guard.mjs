#!/usr/bin/env node

/**
 * UriGuard Hook for Kimi Code (PreToolUse, matcher: Read|Glob|Grep).
 *
 * Native filesystem tools cannot resolve viking:// URIs — they are virtual
 * OpenViking database paths. When a tool call targets one, deny it and point
 * the agent at the equivalent OpenViking MCP tool.
 *
 * Kimi blocking contract: print
 *   {"hookSpecificOutput": {"permissionDecision": "deny",
 *                           "permissionDecisionReason": "..."}}
 * on stdout and exit 0. (Exit 2 with a stderr reason also blocks, but the
 * JSON form keeps the reason structured.) Kimi's Read tool may name the path
 * field `path` instead of Claude's `file_path` — shared/uri-guard.mjs already
 * scans both.
 */

import { readFileSync } from "node:fs";
import { isMainModule } from "./lib/main-guard.mjs";
import { buildGuardMessage, findVikingUri, normalizeToolName } from "./shared/uri-guard.mjs";

const TOOL_HINTS = {
  read: {
    tool: "the OpenViking MCP read tool",
    example: (uri) => `read(uris="${uri}")`,
  },
  glob: {
    tool: "the OpenViking MCP glob or list tool",
    example: (uri, input = {}) => `glob(pattern="${String(input.pattern ?? "**/*").replaceAll('"', '\\"')}", uri="${uri}")`,
  },
  grep: {
    tool: "the OpenViking MCP grep or search tool",
    example: (uri, input = {}) => `grep(uri="${uri}", pattern="${String(input.pattern ?? "").replaceAll('"', '\\"')}")`,
  },
};

export function evaluatePreToolUse(input = {}) {
  const toolName = normalizeToolName(input.tool_name ?? input.toolName ?? input.name ?? input.tool);
  const hint = TOOL_HINTS[toolName];
  if (!hint) return {};

  const toolInput = input.tool_input ?? input.toolInput ?? input.input ?? {};
  const uri = findVikingUri(toolInput);
  if (!uri) return {};

  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: buildGuardMessage(uri, {
        tool: hint.tool,
        example: hint.example(uri, toolInput),
      }),
    },
  };
}

function main() {
  let payload = {};
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (raw) payload = JSON.parse(raw);
  } catch {
    payload = {};
  }

  const out = evaluatePreToolUse(payload);
  if (Object.keys(out).length > 0) {
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
