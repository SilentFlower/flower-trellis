---
applies_to: [src/core/channel/**, src/commands/channel.js, src/commands/red-team.js]
---

# 频道与物理只读红队不变量

## 极简双轨架构

- **轨 1（首选）· `herdr-core (hc)` 持久终端**：由 `src/core/channel/hc-backend.js` 封装 `TerminalBackend` 接口（预留未来自研 Rust `ft-pty` 替换接缝）；后台零弹窗运行原版只读 Claude/Codex TUI，随时可用 `ftl channel attach --last` 实时围观（`Ctrl+\` 退围观绝不杀后台；`--observe` 纯只读不改尺寸）。
- **轨 2（零依赖兜底）· Headless 流式管道**：由 `src/core/channel/headless-runner.js` 直连 `claude -p --output-format stream-json --verbose` 或 `codex exec --json`，Prompt 100% 走 UTF-8 LF `stdin`。

## 安全与跨平台硬红线

1. **严禁敏感凭据入 `argv`**：`src/core/channel/red-team.js` 通过 `hc run` 透传环境隔离键时，只允许非敏感路径/模型键（如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`*_MODEL`），**绝不允许把 `*_API_KEY` / `*_AUTH_TOKEN` 拼进 `argv`**（防止经 `ps` 或 `hc get` 泄露）；POSIX `env` 所有 `-u` 必须排在 `KEY=VAL` 之前。
2. **严禁对 `wt.exe` 执行 `--help` 与跨端分屏契约**：Windows Terminal 的 `wt.exe --help` 会弹出 GUI 弹窗阻塞无头进程；探测 Windows Terminal 只能检查二进制存在性，`split-pane` 必须使用 `-V` 左右竖分屏并支持 WSL 的 `wt-wsl`；`openObserveSplitPane` 统一覆盖 `tmux`、`WezTerm`（含 WSL `wezterm.exe`）、`wt`/`wt-wsl` 与 macOS `iTerm2` 竖分屏/`Terminal.app`（`--split` 显式允许新窗，命令与路径严格 POSIX 单引号 + AppleScript 转义）；`ftl channel attach` / `open` 提供非阻塞 `--split` 并在非交互子进程无 `--split` 时快速报错防挂死。
3. **Windows `.cmd` / `.bat` 包装器规则**：`headless-runner.js` 调用 Windows 批处理入口时必须经 `cmd.exe /d /s /c` + `formatWindowsCmdCommand` 逐参数独立双引号 + `windowsVerbatimArguments: true`；含多行 Prompt 或显式覆写会话目录的 Windows 红队自动走 `headless` 保一致。
4. **物理只读双保险**：除 CLI 只读沙箱/工具白名单外，每轮（含缺失 `VERDICT` 追问）前后必须经 `src/core/channel/fingerprint.js` 核对工作区 SHA-256 指纹（统一覆盖主 Git 仓 `HEAD` 指针及脏/未跟踪文件、脏 Git Submodule、`.gitmodules`、`.trellis/config.yaml` 声明子仓与 1~2 级嵌套独立子仓的 `HEAD` 与内部脏/未跟踪文件哈希；顶层非 Git 仓的“仓库清单 + 脚本”多仓工作区同样优先对子仓走 Git 采集、散落文件走跳过构建缓存目录的轻量遍历，消除二次写入盲区与卡慢）；`git status` 失败或超时严格 fail-closed 抛错，检测到任何文件或 `.git/HEAD` 漂移必须返回 `exit 13`（含 `.git/HEAD` 时明确区分工作区基线变化）。
5. **跨平台路径规范化、旧配置兼容与异构模型防串台**：所有路径边界判定统一使用 `canonicalRealpath`（Windows 优先 `fs.realpathSync.native` 展开 8.3 短路径）；`src/core/channel/config.js` 在支持 1.0 秒级配置的同时兼容旧 `channel.worker_guard.idle_timeout`（如 `5m`）并上报 `deprecatedKeys`；`.trellis/config.yaml` 中 `red_team.by_host.<host>.{model,effort}` 仅在目标 `provider === hostCfg.primary` 时生效（留空则不传参数，沿用目标 CLI 默认），降级同构、显式 `--provider` 切非主选端或 `recover --homogenous` 绝不串台透传异构模型与思考强度。

## 可靠性、超时与自动安装契约

- **9 种确定性退出码（Fail-Closed）**：`0`（PASS / `--allow-revise`）、`2`（REVISE）、`3`（`--interactive` 人工接管，绝不作自动通过）、`10`（双端不可用/鉴权失败）、`11`（崩溃/提前退出）、`12`（空回复或追问后仍无合法 `VERDICT`）、`13`（只读越界漂移）、`124`（`hard_timeout`）、`125`（`stall_timeout`）。
- **结构化回合终态与 TUI 阻塞屏极速自愈**：`src/core/channel/tui-session-watcher.js` 只认 Codex `task_complete`/`turn_aborted`（按本轮随机 marker 绑定 `turn_id`）与 Claude `turn_duration`/静默 `end_turn`（默认 `stall_timeout_sec=300` 避免误杀长思考模型），Claude 只读调用保留内置只读白名单与 `--permission-mode dontAsk` 阻断权限弹窗、不再附带 `--strict-mcp-config` 干涉用户 MCP（与 Codex 保持一致，未批准 `.mcp.json` 交由 `mcp_review` 识别与降级），Codex 只读调用经 `probeCodexCapabilities` 按二进制路径缓存探测 `features list` 与 `-c check_for_update_on_startup=false` 动态关闭 `hooks`、`in_app_updates` 与启动更新检查（不硬编码未知特性防老版本崩溃）；联合 `src/core/channel/trust-check.js` 在启动前只读预检目录信任与首次引导态（不越过 `.git` 边界，绝不篡改用户全局配置）及运行期 3~5 秒巡检 `hc read` 阻塞屏（目录信任 / `Hooks need review` / 版本升级弹窗 `update_prompt` / `.mcp.json` 确认 / Onboarding / API Key / 权限弹窗 / daemon 冲突 / 鉴权 / 模型不可用 / 额度耗尽）：`auto` 模式零干等无缝切 `headless` 并附信任指引；显式 `--hc` 异步模式保活终端并立刻触发 `waiting_intervention`，支持用户 `attach` 确认后自动续跑或主 Agent `recover --headless` 自愈；缺失 `VERDICT` 统一走只读 `headless` `stdin` `--resume` 追问 1 次并共享 `overallDeadlineMs`。
- **跨 `PGID` 与会话级进程树防泄漏（严防误杀）**：`src/core/channel/process-tree.js` 禁止在 `kill(-pid)` 成功后跳过后代扫描，POSIX 回收统一结合 `ppid` 后代树、仅由目标进程拥有的独立 `PGID`（`cur.pgid === cur.pid` 或目标会话内已无组长的孤儿 `PGID`）及独立会话 `SID` 清理跨进程组 MCP（如 `npx -> sh -> node`），严格保护当前进程/祖先链与外部非目标组长；`hcKill` 仅对本地终端（排除含 `/` 的远端地址及测试 mock）在 `hc kill` 前快照根 `pid` 并在 `finally` 中（含 IPC 超时与 `ignoreMissing` 带 `rootPid` 路径）兜底清扫；`headless-runner.js` 运行期低频刷新存活后代快照并在正常退出、`stderr` 占管与超时（等待异步强杀完成）路径统一收尾；`stopRedTeamJob` 对已终态历史作业绝不触碰历史 `job.pid`，对活跃作业先校验 `red-team-worker.js` 归属再同步清理。
- **异步观测、双向通信与异构缺失/故障降级**：`src/core/channel/red-team-jobs.js` 与 `src/core/channel/red-team-worker.js` 在 `.trellis/.runtime/red-team/jobs/` 提供零常驻进程、零 `hc` 强依赖异步原语（`start` / `list`（别名 `ls`）/ `status` / `wait` / `send` / `recover` / `stop` / `help`）：`startRedTeamJob` 写盘前先校验 Provider 候选防止留下无 PID 孤儿记录；`listRedTeamJobs` 严守零写盘纯只读（活跃置顶、复用 `readJobRecordOrThrow` 透传损坏/权限异常、内存推演死进程与超宽限期空 PID 记录）；`src/commands/red-team.js` 兼容前置 `--target`/`--json` 并在同步直跑前拦截未知子命令/拼写错误防误起审查（同步专属选项、多词正文与 `--` 分隔照常放行）；`wait` 支持分段心跳并在阻塞屏/持续静默/临近硬超时/工具调用过密时主动提醒主 Agent 介入；`wait --json` / `start --json` 对无 `result` 的终态作业（如 `stopped` / `superseded`）与文本模式一致返回非零退出码（`11`）；`send` 在 `hc` 活终端走 `hc send`、在无头/超时会话走同 `sessionId` 无缝 `--resume`；异构主选未安装（`provider_not_installed`）或遇 `auth_failed`/`model_unavailable`/`quota_exceeded`/`rate_limit`/`network_error`/早期崩溃均立刻播报 `provider_fallback` 并自动降级同构同模型，所有非零退出均输出结构化 `recoveryHint`（`start` 遇即时失败直接返回非零退出码并展示引导）。
- **默认自动安装 `hc`**：`src/core/channel/hc-installer.js` 在 `init` / `update` 与首次 `channel` / `red-team` 自动尝试安装；失败写入 24h 冷却文件并平滑降级 `headless`，绝不阻断主流程；测试入口 `scripts/run-js-tests.mjs` 统一注入 `FLOWER_NO_AUTO_INSTALL_HC=1`。
- **防误杀保护**：`ftl channel` 的破坏性子命令（`kill` / `rm` / `interrupt` / `wait`）必须显式传 `<target>` 或 `--last`；`hasHelpFlag` 仅检查 `--` 之前参数，避免截胡被托管命令自身的 `--help`。
