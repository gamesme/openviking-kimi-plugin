# OpenViking Memory Plugin for Kimi Code CLI

为 [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code) 提供长期语义记忆,由 [OpenViking](https://github.com/volcengine/OpenViking)(火山引擎开源的 AI Agent 自演进上下文数据库)驱动。每次提交 prompt 前自动召回相关记忆,每轮对话结束后自动捕获内容——模型无需主动调用任何 MCP 工具。

[English README](./README.md)

## 快速开始

### 1. 准备一个可达的 OpenViking 服务

本地运行或指向远程均可。默认端口 `1933`;本地模式无需鉴权。

```bash
curl http://localhost:1933/health   # 或你的远程地址
```

### 2. 告诉插件服务器在哪

最简单的方式——写 `~/.openviking/ovcli.conf`(与 `ov` CLI 共用同一个文件):

```json
{
  "url": "https://your-openviking-server.example.com",
  "api_key": "<your-api-key>",
  "account": "my-team",
  "user": "alice"
}
```

纯本地模式(`http://127.0.0.1:1933` 无鉴权)可完全跳过此步。

### 3. 安装插件

在 Kimi Code 中用本地路径或 GitHub URL 安装:

```
/plugins install /path/to/openviking-kimi-plugin
```

安装后重启 Kimi Code,让 hooks、MCP server 和 session-start skill 生效。

### 4. 验证

运行 `/ov`(注册为 `/openviking-memory:ov`)打印插件状态:服务健康度、身份信息、最近一次召回/捕获、开关状态、当前生效的配置来源。

如果 hook 似乎没有触发,设置 `OPENVIKING_DEBUG=1` 并查看 `~/.openviking/logs/kimi-hooks.log`。

## 工作原理

- **召回** — 每个用户 prompt 都会触发一次 OpenViking 搜索;最佳结果以 `<openviking-context>` 块注入上下文(Kimi 在 hook 以 exit 0 结束时把 stdout 追加进会话上下文)。
- **捕获** — 每轮结束后(Stop hook),插件增量解析会话的 `wire.jsonl`(`~/.kimi-code/sessions/<wd_*>/session_<id>/agents/main/wire.jsonl`),把新的用户/助手轮次推入持久 OV 会话 `kimi-<session_id>`。到不了 Stop 的轮次——被打断(Interrupt hook)或报错(StopFailure hook)——走同一条捕获路径,并打上终止原因标记。当服务端报告的 pending tokens 超过 `commitTokenThreshold`(默认 20000)时触发 commit,OV 在后台提取长期记忆。
- **MCP 工具** — 清单声明了本地 stdio MCP server(`servers/mcp-proxy.mjs`),把 JSON-RPC 转发到 OpenViking 服务器的 `/mcp` 端点,模型可按需调用 `find` / `search` / `read` / `remember` / `add_resource` 等工具。

## Hook 事件对照表

| Kimi 事件          | 脚本                       | 超时  | 动作 |
|--------------------|----------------------------|-------|------|
| `SessionStart`     | `session-start.mjs`        | 120s  | 注入用户画像(`resume` 时附加归档概览) |
| `UserPromptSubmit` | `auto-recall.mjs`          | 60s   | 搜索 OV → 排序 → 在 token 预算内打印 `<openviking-context>` 块 |
| `PreToolUse`       | `uri-guard.mjs`            | 5s    | matcher `Read\|Glob\|Grep`:拦截对 `viking://` URI 的文件系统访问,引导改用 MCP 工具 |
| `Stop`             | `auto-capture.mjs`         | 45s   | 增量解析 wire.jsonl → 推送新轮次 → 超阈值 commit(异步 detach) |
| `Interrupt`        | `abend-capture.mjs`        | 45s   | 用户打断时 `Stop` 不会触发——捕获被打断的轮次,打上 `interrupt (<reason>)` 标记 |
| `StopFailure`      | `abend-capture.mjs`        | 45s   | 捕获报错的轮次,打上 `stop_failure (<error_type>)` 标记 |
| `PreCompact`       | `pre-compact.mjs`          | 30s   | 在 Kimi 重写上下文前同步 commit |
| `SessionEnd`       | `session-end.mjs`          | 30s   | 最终 commit(异步 detach) |
| `SubagentStart`    | `subagent-start.mjs`       | 10s   | 为子代理派生隔离的 OV 会话 id,落盘起始状态 |
| `SubagentStop`     | `subagent-stop.mjs`        | 45s   | 读子代理 wire.jsonl → 推入隔离会话 → commit(异步 detach) |

### 全量事件覆盖(Kimi Code 0.38.0)

0.38.0 运行时暴露 20 个 hook 事件(依据二进制 `agent-core-v2` 的 `HOOK_EVENT_TYPES` 与官方文档核实)。本插件接 10 个,其余 10 个有意不接:

| 事件                  | 接了 | 理由 |
|-----------------------|------|------|
| `SessionStart`        | ✓ | 注入画像 + 归档 |
| `UserPromptSubmit`    | ✓ | 自动召回 |
| `PreToolUse`          | ✓ | viking:// URI 拦截 |
| `Stop`                | ✓ | 增量捕获 |
| `Interrupt`           | ✓ | 被打断的轮次永远到不了 `Stop`(`runStop` 首行即 `throwIfAborted`) |
| `StopFailure`         | ✓ | 报错的轮次同样到不了 `Stop` |
| `PreCompact`          | ✓ | 上下文重写前 commit |
| `SessionEnd`          | ✓ | 最终 commit |
| `SubagentStart`       | ✓ | 子代理会话初始化 |
| `SubagentStop`        | ✓ | 子代理记录捕获 |
| `PostToolUse`         | — | Kimi 中仅观测(经 `fireAndForget` 触发,结果被丢弃)——Claude 版的 skill-experience 注入没有进入上下文的通道,接了也是死代码。见「与 Claude Code 版的差异」 |
| `PostToolUseFailure`  | — | 工具失败已从 `wire.jsonl` 捕获(`tool.result` 带 `is_error`),再接会重复 |
| `PermissionRequest`   | — | 审批提示不是对话内容,无记忆价值 |
| `PermissionResult`    | — | 同上 |
| `UserPromptQueued`    | — | 排队的 prompt 会在其轮次运行时从 `wire.jsonl` 捕获,接了会重复 |
| `TurnStarted`         | — | 轮次内容在结束时(`Stop`/`Interrupt`/`StopFailure`)捕获,开始事件没有增量 |
| `TaskStarted`         | — | 后台任务生命周期噪音;任务输出会进 transcript,正常捕获 |
| `SessionHeartbeat`    | — | 60 秒定时器仅在订阅后运行;它能捕获的内容轮次结束事件已全覆盖 |
| `PostCompact`         | — | `PreCompact` 已 commit 待处理消息,两事件之间没有新内容 |
| `Notification`        | — | 后台任务状态通知,无对话内容 |

## 配置

### 解析优先级

所有配置项按以下链路解析(高 → 低):

1. **环境变量**(`OPENVIKING_*`)
2. **`ovcli.conf`** — CLI 客户端配置(`~/.openviking/ovcli.conf` 或 `OPENVIKING_CLI_CONFIG_FILE`);连接字段,外加可选的 `plugin` / `plugin.kimi` 调优段
3. **`ov.conf`** — 服务端配置(`~/.openviking/ov.conf` 或 `OPENVIKING_CONFIG_FILE`);读取 `server.url`、`server.root_api_key` 和遗留的 `kimi_code` 块
4. **内置默认值**(`http://127.0.0.1:1933`,无鉴权)

stdio MCP 代理走同一条链路。

### 主要环境变量

#### 连接 / 身份

| 环境变量                                         | 说明                                              |
|--------------------------------------------------|---------------------------------------------------|
| `OPENVIKING_URL` / `OPENVIKING_BASE_URL`         | 完整服务器 URL                                    |
| `OPENVIKING_API_KEY` / `OPENVIKING_BEARER_TOKEN` | API key,以 `Authorization: Bearer <key>` 发送     |
| `OPENVIKING_ACCOUNT`                             | 多租户 account(`X-OpenViking-Account` 头)        |
| `OPENVIKING_USER`                                | 多租户 user(`X-OpenViking-User` 头)              |
| `OPENVIKING_PEER_ID`                             | 覆盖召回与捕获使用的 peer(默认 `kimi`)           |

peer 身份是**钉死**的:`OPENVIKING_PEER_ID` → `ovcli.conf` 的 `plugin.kimi.peerId` → 内置默认值 `kimi`。绝不按工作目录推导——cwd 推导曾把记忆写进垃圾 peer(`-Users-gamesme`),该代码路径已整体移除。hooks 与 MCP 代理解析 peer 走同一条配置链,不会漂移。

#### 召回调优

| 环境变量                             | 默认值  | 说明                                          |
|--------------------------------------|---------|-----------------------------------------------|
| `OPENVIKING_AUTO_RECALL`             | `true`  | 每个用户 prompt 触发自动召回                  |
| `OPENVIKING_RECALL_LIMIT`            | `10`    | 遗留的配额缩放输入                            |
| `OPENVIKING_RECALL_TOKEN_BUDGET`     | `2000`  | 原始 find 回退路径的内联 token 预算           |
| `OPENVIKING_RECALL_MAX_TOKENS`       | `1600`  | 服务端组装上下文块的 token 预算               |
| `OPENVIKING_RECALL_PEER_SCOPE`       | `all`   | `all` 可跨项目召回(降权);`actor` 严格隔离  |
| `OPENVIKING_RECALL_COMPRESS`         | `auto`  | 摘要压缩:`off` / `client`(走 `kimi -p`)/ `server` / `auto` |
| `OPENVIKING_SCORE_THRESHOLD`         | `0.35`  | 最低相关度分数(0–1)                         |
| `OPENVIKING_MIN_QUERY_LENGTH`        | `3`     | 过短查询跳过召回                              |

#### 捕获调优

| 环境变量                             | 默认值     | 说明                                          |
|--------------------------------------|------------|-----------------------------------------------|
| `OPENVIKING_AUTO_CAPTURE`            | `true`     | 启用捕获;同时控制写入类 hook(PreCompact / SessionEnd / SubagentStop) |
| `OPENVIKING_CAPTURE_MODE`            | `semantic` | `semantic`(总是捕获)或 `keyword`(触发词) |
| `OPENVIKING_CAPTURE_ASSISTANT_TURNS` | `true`     | 包含助手轮次;设为 `0` 只捕获用户消息         |
| `OPENVIKING_CAPTURE_TOOL_MAX_CHARS`  | `1000000`  | 单个工具 part 输出的保护性上限                |
| `OPENVIKING_COMMIT_TOKEN_THRESHOLD`  | `20000`    | 客户端驱动 commit 的 pending token 阈值       |
| `OPENVIKING_RESUME_CONTEXT_BUDGET`   | `32000`    | resume 时拉取归档概览的 token 预算            |

#### 生命周期 / 其他

| 环境变量                             | 默认值  | 说明                                          |
|--------------------------------------|---------|-----------------------------------------------|
| `OPENVIKING_TIMEOUT_MS`              | `15000` | 召回与常规请求的 HTTP 超时                     |
| `OPENVIKING_CAPTURE_TIMEOUT_MS`      | `30000` | 捕获路径的 HTTP 超时                           |
| `OPENVIKING_WRITE_PATH_ASYNC`        | `true`  | 写入类 hook detach 到后台 worker              |
| `OPENVIKING_BYPASS_SESSION`          | `false` | `1`/`true` 跳过当前进程的所有 hook            |
| `OPENVIKING_BYPASS_SESSION_PATTERNS` | `""`    | CSV glob 模式,匹配 session_id 或 cwd 即跳过  |
| `OPENVIKING_MEMORY_ENABLED`          | (自动)  | `0` 强制关闭;`1` 强制开启                    |
| `OPENVIKING_NO_AUTO_INJECT`          | `false` | 关闭 session-start 画像注入                   |
| `OPENVIKING_DEBUG`                   | `false` | 写 hook 日志到 `~/.openviking/logs/kimi-hooks.log` |
| `OPENVIKING_DEBUG_LOG`               | 见上    | 覆盖日志路径                                  |
| `OPENVIKING_KIMI_SESSIONS_DIR`       | `~/.kimi-code/sessions` | 覆盖会话存储根目录(主要给测试用) |

### 启用 / 禁用

1. `OPENVIKING_MEMORY_ENABLED` 环境变量 — `0`/`false`/`no` 强制关闭;`1`/`true`/`yes` 强制开启
2. `ov.conf` 中 `kimi_code.enabled: false` 关闭
3. 兜底:`ov.conf` 或 `ovcli.conf` 存在即启用;都不存在则静默禁用(hook 直接放行)

### 跳过某个会话

```bash
# 持久:session_id 或 cwd 匹配即跳过
export OPENVIKING_BYPASS_SESSION_PATTERNS='/tmp/**,**/scratch/**'

# 或一次性:
OPENVIKING_BYPASS_SESSION=1 kimi
```

bypass 生效时,所有 hook 立即以 exit 0 返回,不接触 OpenViking。

## 与 Claude Code 版插件的差异

- **注入契约** — Claude hook 返回 JSON `hookSpecificOutput.additionalContext`;Kimi 在 hook exit 0 时把 stdout 追加进会话。因此召回/session-start hook 直接打印纯文本,没有内容可注入时完全静默。
- **会话记录来源** — Claude 传 `transcript_path`;Kimi 不传。捕获逻辑根据 payload 的 `session_id` 定位 `~/.kimi-code/sessions/*/session_<id>/agents/<agent>/wire.jsonl` 并做增量解析(字节偏移状态存于 `~/.openviking/state/kimi-capture-<id>.json`)。
- **被打断 / 报错的轮次** — Kimi 的 `Stop` 对打断或报错的轮次不会触发,运行时会改发 `Interrupt` / `StopFailure`。Claude Code 没有这两个事件,所以 Claude 版会静默丢掉这些轮次;本插件通过 `abend-capture.mjs` 捕获它们并打上终止原因标记。
- **状态隔离** — `~/.openviking/state/` 由多家宿主插件共用,而 Kimi 不提供插件专属数据目录,因此本插件写的每个状态文件都带 `kimi-` 前缀(旧的未前缀文件会在首次运行时无损迁移)。
- **OV 会话前缀** — `kimi-<session_id>`(子代理:`kimi-<id>__subagent-<name>`),替代 `cc-<id>`。
- **遗留配置块** — `ov.conf` 的 `kimi_code` / `ovcli.conf` 的 `plugin.kimi`,替代 `claude_code`。
- **宿主压缩器** — 摘要压缩调用 `kimi -p` 替代 `claude -p`。
- **无状态栏** — Kimi TUI 不支持自定义 statusline;按需用 `/ov` 查看同等信息。
- **skill-experience hook** — Claude 版的 PostToolUse `Read(SKILL.md)` 经验注入**有意不移植**:Kimi 的 `PostToolUse` 仅观测(运行时经 `fireAndForget` 触发并丢弃结果,已在 0.38.0 二进制中核实),注入的内容永远进不了会话。没有投递通道,这个功能就是死代码。

## 调试

设置 `OPENVIKING_DEBUG=1`(或 `ov.conf` 里 `kimi_code.debug: true`)把 JSONL 格式 hook 日志写到 `~/.openviking/logs/kimi-hooks.log`。每个 hook 会记录启动、跳过原因、推送/commit 结果以及 payload 的顶层键(`stdin_keys` 阶段)——因为 Kimi 的 hook payload 字段名未完全文档化,这对排障很有用。

测试:

```bash
npm test    # node --test tests/*.test.mjs — 离线冒烟测试,无需服务器
```

## 故障排查

| 症状                             | 原因                                              | 处理 |
|----------------------------------|---------------------------------------------------|------|
| 插件不激活                       | 找不到 `ov.conf` / `ovcli.conf`                   | 创建其一,或设 `OPENVIKING_MEMORY_ENABLED=1` 及 `OPENVIKING_URL` / `OPENVIKING_API_KEY` |
| hook 触发了但召回为空            | 服务未运行或 URL 错误                             | `curl <url>/health`;运行 `/ov` |
| 捕获推送 0 条                    | wire.jsonl 定位失败(session_id 不匹配)           | 开 `OPENVIKING_DEBUG=1`,在 `kimi-hooks.log` 里查 `input_check` 跳过原因 |
| 远程 401 / 403                   | API key / account / user 头不匹配                 | 核对 `OPENVIKING_API_KEY`、`OPENVIKING_ACCOUNT`、`OPENVIKING_USER` |
| `Stop` hook 慢                   | 服务慢 + 同步写路径                               | 保持 `OPENVIKING_WRITE_PATH_ASYNC=1`(默认) |
| 旧上下文反复进入 OV              | 召回块被重新捕获                                  | 捕获前已剥离 `<openviking-context>` / `<system-reminder>` / `<relevant-memories>`;如 fork 自早期版本请更新 |
| MCP 工具缺失                     | 代理未启动或配置过期                              | 改 `ovcli.conf` 后重启 Kimi Code;开 debug 查日志 |

## 插件结构

```
openviking-kimi-plugin/
├── kimi.plugin.json         # 插件清单(hooks、MCP server、skill、command)
├── servers/
│   └── mcp-proxy.mjs        # stdio -> OpenViking /mcp 桥
├── hooks/scripts/
│   ├── config.mjs           # 共享配置加载(env > ovcli.conf > ov.conf)
│   ├── debug-log.mjs        # ~/.openviking/logs/kimi-hooks.log 日志助手
│   ├── auto-recall.mjs      # UserPromptSubmit
│   ├── auto-capture.mjs     # Stop
│   ├── abend-capture.mjs    # Interrupt + StopFailure
│   ├── session-start.mjs    # SessionStart
│   ├── pre-compact.mjs      # PreCompact
│   ├── session-end.mjs      # SessionEnd
│   ├── subagent-start.mjs   # SubagentStart
│   ├── subagent-stop.mjs    # SubagentStop
│   ├── uri-guard.mjs        # PreToolUse viking:// 守卫
│   ├── ov-status.mjs        # /ov 斜杠命令后端
│   ├── lib/
│   │   ├── ov-session.mjs   # OV HTTP 客户端 + 会话助手 + bypass 检查
│   │   ├── transcript.mjs   # wire.jsonl 定位 + 增量解析
│   │   ├── host-compressor.mjs # kimi -p 摘要压缩器
│   │   ├── main-guard.mjs   # 基于 realpath 的入口判断
│   │   ├── async-writer.mjs # 后台 worker 助手(re-export)
│   │   ├── pending-queue.mjs / profile-inject.mjs / state.mjs(kimi- 前缀,自迁移)
│   └── shared/              # 来自 OpenViking memory-plugin-shared 的宿主无关模块
├── skills/openviking-memory/SKILL.md  # sessionStart skill
├── commands/ov.md           # /openviking-memory:ov 状态命令
├── tests/smoke.test.mjs     # 离线冒烟测试(node --test)
└── package.json             # 仅 type:module 标记 — 零运行时依赖
```

全部代码为 Node.js 18+ 原生 ESM,零 npm 依赖。

## License

Apache-2.0 — 与 [OpenViking](https://github.com/volcengine/OpenViking) 相同。
