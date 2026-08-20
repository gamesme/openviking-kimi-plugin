#!/usr/bin/env node

/**
 * stdio -> streamable-HTTP MCP proxy for the OpenViking Kimi Code plugin.
 *
 * Kimi Code starts this process as a local stdio MCP server (declared via the
 * `mcpServers` field of kimi.plugin.json). The proxy reads the same
 * OpenViking credential sources as the lifecycle hooks, forwards JSON-RPC
 * requests to the server's /mcp endpoint, and keeps stdout protocol-clean.
 */

import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../hooks/scripts/config.mjs";
import { createLogger } from "../hooks/scripts/debug-log.mjs";
import { buildMcpProxyConfig } from "../hooks/scripts/shared/mcp-proxy-config.mjs";
import { createOpenVikingMcpProxy } from "../hooks/scripts/shared/mcp-proxy-core.mjs";

function readProxyConfig() {
  const cfg = loadConfig();
  // Peer identity comes from the same pinned config the hooks use (env →
  // ovcli.conf plugin.kimi.peerId → "kimi") — never derived from cwd, so the
  // proxy and the hooks cannot drift onto different peers.
  return buildMcpProxyConfig({
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    account: cfg.accountId,
    user: cfg.userId,
    peerId: cfg.peerId,
    userAgent: cfg.userAgent,
    timeoutMs: cfg.timeoutMs,
    debug: cfg.debug,
    debugLogPath: cfg.debugLogPath,
    credentialSource: cfg.configPath?.endsWith("ovcli.conf") ? "ovcli" : "auto",
    credentialPath: cfg.configPath,
    watchedPaths: [cfg.configPath],
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  createOpenVikingMcpProxy({ readConfig: readProxyConfig, loggerFactory: createLogger }).start();
}
