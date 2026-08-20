# OpenViking Kimi 插件 hook 层重写报告(0.38.0)

分支:`rewrite/hook-layer-0.38`(6 个提交,基于 `ba59479`)。未推 main,未发 release。

## 1. 从 0.38.0 二进制核实的事件表(与提示词第 3 节的出入)

核实方法:`strings -a ~/.kimi-code/bin/kimi`(0.38.0,Mach-O arm64)+ 官方在线文档
(<https://moonshotai.github.io/kimi-code/en/customization/hooks.html>)。两源一致。

**出入:0.38.0 的 hook 事件不是 16 个,而是 20 个。** 二进制里有两套 enum:

- `agent-core`(v1)的 `HOOK_EVENT_TYPES$1` — 16 个,与提示词一致;
- `agent-core-v2`(`features/externalHooks/internal/types.ts`)的 `HOOK_EVENT_TYPES` — **20 个**,
  多出 `UserPromptQueued`、`TurnStarted`、`TaskStarted`、`SessionHeartbeat`。

当前 CLI 跑的是 v2 引擎(kap-server `/meta` 硬编码 `backend: "v2"`;插件服务、external hooks
runner、SessionHeartbeat trigger 全部落在 v2 程序集里)。插件 manifest 的 hook 校验用的是 v2 的
`hookDefSchema`(20 个事件),所以 **`SessionHeartbeat` 在 0.38.0 里已经可以订阅**——提示词说
"大概率订阅不了"对 0.37.2 成立,对 0.38.0 不成立。(我没接它,理由见覆盖表。)

其余核实结果与提示词一致,且在两套引擎里都成立:

- `runStop(ctx)` 第一行 `ctx.signal.throwIfAborted()`(v2 在 `AgentExternalHooksService.runStop`)→
  被打断/报错的轮次**不会**触发 `Stop`。官方文档原话:"`Stop` does not fire on interrupts"。
- 中断走 `TurnEnded(reason="cancelled")` → `fireAndForget("Interrupt", {turn_id, reason:"cancelled"})`;
  报错走 `TurnEnded(reason="failed")` → `fireAndForget("StopFailure", {error_type, error_message})`。
  两者都是 fire-and-forget 观测事件。
- `SessionEnd` reason 为 `"exit"` / `"archive"`,matcher `exit|archive` 正确。
- wire 格式:stdin JSON,全 snake_case;基础字段 `hook_event_name / session_id / session_title /
  client_type / cwd`;hook 进程 cwd = 插件根目录,env 注入 `KIMI_CODE_HOME` 和 `KIMI_PLUGIN_ROOT`;
  timeout 默认 30s、上限 600s;全部 fail-open(退出码非 0/超时/崩溃均放行)。
- 非法事件名在 manifest 解析时被静默丢弃(readHooks 只留 schema 通过的),所以每个新接事件必须实测。

## 2. 验收证据

### A-1 peer 正确(两个不同 cwd)

- 在 `/tmp/ov-verify-a` 和 `/tmp/ov-verify-b` 各跑了 `kimi -p`(全新会话,加载重装后的插件)。
- 两个会话的捕获都以 `peer_id: "kimi"` 落入 OV,commit 后提取出的记忆在
  `viking://user/default/peers/kimi/memories/events/2026/08/20/` 下:
  `KIMI-REWRITE-VERIFY-A3 召回验证.md`(15:26:38)、`Kimi重写验证标记B提交.md`(15:26:41)。
  记忆正文显示 `**kimi**: 验证召回修复：KIMI-REWRITE-VERIFY-A3…`。
- `~/.openviking/state/` 顶层已无 `ws-peer-*.json`(旧文件在 `kimi-retired/` 里,内容未删)。
- 单测 `D-1: peer is pinned to kimi under two different payload cwds` 直接断言两个 cwd 下
  每个捕获消息 `peer_id === "kimi"` 且不产生 `ws-peer-*` 状态文件。
- 代码层面:cwd 派生路径已整体删除(`lib/workspace-peer.mjs`、`shared/workspace-peer.mjs` 移除,
  `resolveEffectivePeerId` 无调用点);hooks 与 MCP 代理都从 `config.mjs` 的同一条链取
  (env `OPENVIKING_PEER_ID` → `ovcli.conf plugin.kimi.peerId` → 默认 `"kimi"`)。

### A-2 正常轮次入库

- `kimi -p` 会话(session_a4d29f94 / 1dab178f / 2d97d465 / c5686110)的 Stop hook 都触发了增量捕获
  (debug 日志:`transcript_parse` → `should_capture` → `push_turns`)。
- 落库证据见 A-1:commit 后 `memories_extracted.total=1`,`peers/kimi/memories/events/...` 出现新文件。
- **注意**:本轮验证时本机 Node 进程无法路由到 `10.1.1.0/24`(见第 5 节环境问题),hook 的 HTTP
  发送按设计走了 fail-open 待发送队列;我随后用 curl 按 `replayPending` 的等价语义把 11 条
  pending 消息重放进服务端并 commit(成功后删除 pending 文件,与 replayPending 行为一致)。
  插件发送逻辑本身的正确性由单测(recording server 断言请求体)证明。

### A-3 打断轮次入库

- **未能自行完成活体验证**:print 模式(`kimi -p`)没有用户打断路径,SIGINT 不会触发
  `Interrupt`;用 pty 脚本驱动 TUI 发送 Esc 的尝试不可靠(未能复现一次确定的打断)。
- 已验证的部分:二进制中 `Interrupt` 的真实 trigger 点;脚本逻辑由 mock payload 测试覆盖
  (带 `turn_id, reason:"cancelled"` 的 Interrupt payload → 捕获并打标 `[turn terminated:
  interrupt (cancelled)]`);`Interrupt` 在 20 事件 schema 内,manifest 不会被静默丢弃。
- 需要人工验证,步骤见第 6 节。

### A-4 报错轮次入库

- mock payload 直接驱动 `abend-capture.mjs`(单测
  `D-2/D-3: Interrupt and StopFailure capture the turn with termination reason`):
  `StopFailure` payload(`error_type:"RateLimitError"`)→ 该轮内容推入 OV,
  最后一条消息带 `[turn terminated: stop_failure (RateLimitError: quota exceeded)]`,
  且 `kimi-last-abend.json` 记录 `event/termination_reason/kimi_session_id`。

### A-5 每个新接事件真的 fire

| 事件 | 状态 | 证据 |
|---|---|---|
| `Interrupt`(新) | 运行时触发点二进制核实 + mock 测试;活体触发未复现 | 见 A-3,人工验证清单 |
| `StopFailure`(新) | 运行时触发点二进制核实 + mock 测试;活体触发需真实 API 错误 | 人工验证清单 |
| 既有 8 事件中本轮实测 | `SessionStart` / `UserPromptSubmit` / `Stop` 在 `kimi -p` 新会话中真实触发 | `~/.openviking/logs/kimi-hooks.log` 对应条目;MCP 代理 `mcp-proxy start` 同样出现 |

`kimi -p` 运行中 **`SessionEnd` 没有触发**(print 模式可能不走优雅关闭)。TUI 退出时是否触发
列入人工验证清单。`PreCompact` / `SubagentStart` / `SubagentStop` 本轮未构造出场景(为既有事件,
trigger 点已在二进制核实)。

### A-6 状态迁移无损

- 单测 `D-5: legacy state files migrate losslessly`:5 类 legacy 文件全部改名到 `kimi-*`,
  内容逐字节相等;目标已存在时旧文件进 `kimi-retired/`(不覆盖);`grok-*` 不动;二次运行幂等。
- 真实目录 `~/.openviking/state/` 的迁移已实际发生:`last-recall/last-capture/last-session-event/
  daily-stats/context-face/capture-*.json` → `kimi-*`;`ws-peer-*.json` → `kimi-retired/`。无文件丢失。
- 测试还抓出并修掉一个迁移实现 bug:POSIX `rename(2)` 会静默覆盖已存在的目标,已改为先
  `existsSync` 判断、冲突时退休旧文件(commit `d1f3f56`)。

### A-7 全量事件覆盖表

20 个事件 × 接/不接 × 理由,已写入 `README.md` / `README_CN.md` 的「全量事件覆盖」表。
接 10 个:SessionStart、UserPromptSubmit、PreToolUse、Stop、Interrupt、StopFailure、PreCompact、
SessionEnd、SubagentStart、SubagentStop。不接的 10 个各有写明理由(PostToolUse 见下)。

## 3. D-4 结论:PostToolUse 不接(不是留半截)

Claude 版用 PostToolUse 做 skill-experience 注入(读 SKILL.md 后注入经验)。在 Kimi 0.38.0 里
`PostToolUse` 经 `notifyPostToolUse → fireAndForget` 触发,**返回值被丢弃**(二进制核实;官方文档
也标注 observation-only)。注入没有进入会话的通道,移植过来就是死代码。结论已写入 README 的
差异章节和覆盖表。

## 4. shared/ 里发现的宿主假设

- `shared/recall-core.mjs` 的状态文件默认名(`context-face.json`、`recall-digest.json`)是未带前缀的
  共享名——跨宿主碰撞。已通过该模块自带的 `legacyCachePath` / `digestCachePath` 选项从 Kimi 侧
  传入 `kimi-` 前缀路径,**shared/ 未改一行**。
- `shared/plugin-config.mjs` 的注释仍写「Consumers: Claude Code and Codex only」,与 `kimi` 已在
  `HARNESS_KEYS` 里的事实不符——只是过期注释,无行为影响,未动(generated 文件,保持与上游同步)。
- `shared/profile-inject.mjs` 里有 cl100k tokenizer 的类比注释——纯注释,无宿主行为。
- `shared/workspace-peer.mjs` 是整个 D-1 的病灶(cwd 派生 peer),已删除。

## 5. 重写中顺带发现并修复的活体缺陷

1. **召回在 0.38.0 下全是废查询(严重)**:真实 payload 的 `prompt` 是内容 parts 数组
   (`[{type:"text",text:...}]`),旧代码 `String(input.prompt)` 得到 `"[object Object]"`,每轮召回都在
   用这串垃圾当查询词。已修复(提取 parts 文本,保留旧字符串形态兜底),并有回归测试;修复后
   实测日志里 query 已是真实 prompt 文本。
2. `subagent-start.mjs` / `uri-guard.mjs` 的入口判断(`argv[1]` 与 `import.meta.url` 直接比较)在
   路径经符号链接解析不一致时会失效,导致脚本静默不执行。已统一换成基于 `realpathSync` 的
   `lib/main-guard.mjs`。
3. 状态迁移的 POSIX rename 覆盖问题(见 A-6)。

## 6. 需要重启后人工验证的清单

1. **A-3 打断入库**:开一个 TUI 会话,发一个长任务(如「写一篇长文」),生成中按 `Esc` 打断。
   预期:`~/.openviking/state/kimi-last-abend.json` 出现 `event:"Interrupt"`;OV 会话
   `kimi-<session_id>` 里该轮内容带 `[turn terminated: interrupt (cancelled)]` 标记。
2. **StopFailure 活体触发**(可选):用指向无效 provider/key 的配置发一轮,轮次报错后预期
   `kimi-last-abend.json` 出现 `event:"StopFailure"`,轮次内容带 `stop_failure` 标记。
3. **SessionEnd**:TUI 会话正常退出(`/exit`),开 `OPENVIKING_DEBUG=1` 预期
   `~/.openviking/logs/kimi-hooks.log` 出现 `session-end commit`;OV 对应会话 `commit_count` +1。
   (`kimi -p` 模式不触发 SessionEnd,已在二进制侧确认 trigger 点存在。)

## 7. 重装步骤(可复现)

```bash
rsync -a --exclude='.git' --delete-after \
  ~/Developer/code/openviking-kimi-plugin/ \
  ~/.kimi-code/plugins/managed/openviking-memory/
cd ~/.kimi-code/plugins/managed/openviking-memory && node --test tests/*.test.mjs   # 9/9 通过
# 重启 Kimi(或新起任意 kimi 会话)后新 hook 配置生效
```

本次交付即按此执行;安装副本与源头 `diff` 一致,测试 9/9 通过。

## 8. 环境问题(与插件无关,但会影响所有四家插件)

验证当时,本机**所有非 Apple 签名二进制**(node、python3、Rust 的 `ov` CLI)对 `10.1.1.0/24`
全部 `EHOSTUNREACH`,而 `/usr/bin/curl`、`nc` 正常。路由表里 `default` 首条是 `utun8`(VPN),
en0 的 10.1.1/24 路由带 scope 标志——怀疑是 VPN 接管默认路由后,裸 BSD socket 与 Apple
框架走了不同的路由决策。现象在写报告时仍稳定复现。后果:四家 OpenViking 插件的 HTTP 发送
当前全部走 fail-open 待发送队列;网络恢复后 `replayPending`(SessionStart 时执行)会自动冲刷。
**建议用户检查 VPN/路由配置**;这不是插件能修的。

## 9. 未做清单(如实)

- Interrupt / StopFailure / SessionEnd 的活体触发验证(原因与步骤见第 6 节)。
- `PreCompact` / `SubagentStart` / `SubagentStop` 的本轮活体复测(既有事件,未改动其逻辑)。
- peers/kimi/ 下既有记忆:未触碰(只读验证过新文件落位)。
- 本机 VPN/路由问题:未处理(超出插件范围)。
