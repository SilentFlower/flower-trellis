---
applies_to: [src/core/channel/**, src/commands/channel.js, src/commands/red-team.js]
---

# 频道与物理只读红队不变量

## 极简双轨架构

- **轨 1（首选）· `herdr-core (hc)` 持久终端**：由 `src/core/channel/hc-backend.js` 封装 `TerminalBackend` 接口（预留未来自研 Rust `ft-pty` 替换接缝）；后台零弹窗运行原版只读 Claude/Codex TUI，随时可用 `ft channel attach --last` 实时围观（`Ctrl+\` 退围观绝不杀后台；`--observe` 纯只读不改尺寸）。
- **轨 2（零依赖兜底）· Headless 流式管道**：由 `src/core/channel/headless-runner.js` 直连 `claude -p --output-format stream-json --verbose` 或 `codex exec --json`，Prompt 100% 走 UTF-8 LF `stdin`。

## 安全与跨平台硬红线

1. **严禁敏感凭据入 `argv`**：`src/core/channel/red-team.js` 通过 `hc run` 透传环境隔离键时，只允许非敏感路径/模型键（如 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`*_MODEL`），**绝不允许把 `*_API_KEY` / `*_AUTH_TOKEN` 拼进 `argv`**（防止经 `ps` 或 `hc get` 泄露）；POSIX `env` 所有 `-u` 必须排在 `KEY=VAL` 之前。
2. **严禁对 `wt.exe` 执行 `--help`**：Windows Terminal 的 `wt.exe --help` 会弹出 GUI 弹窗阻塞无头进程；探测 Windows Terminal 只能检查二进制存在性，`split-pane` 必须使用 `-V` 左右竖分屏并支持 WSL 的 `wt-wsl`。
3. **Windows `.cmd` / `.bat` 包装器规则**：`headless-runner.js` 调用 Windows 批处理入口时必须经 `cmd.exe /d /s /c` + `formatWindowsCmdCommand` 逐参数独立双引号 + `windowsVerbatimArguments: true`；含多行 Prompt 或显式覆写会话目录的 Windows 红队自动走 `headless` 保一致。
4. **物理只读双保险**：除 CLI 只读沙箱/工具白名单外，每轮（含缺失 `VERDICT` 追问）前后必须经 `src/core/channel/fingerprint.js` 核对工作区 SHA-256 指纹（统一覆盖脏 Git Submodule、`.gitmodules`、`.trellis/config.yaml` 声明子仓与 1~2 级嵌套独立子仓的 `HEAD` 与内部脏/未跟踪文件哈希；顶层非 Git 仓的“仓库清单 + 脚本”多仓工作区同样优先对子仓走 Git 采集、散落文件走跳过构建缓存目录的轻量遍历，消除二次写入盲区与卡慢）；`git status` 失败或超时严格 fail-closed 抛错，检测到任何文件漂移必须返回 `exit 13`。

## 可靠性、超时与自动安装契约

- **9 种确定性退出码（Fail-Closed）**：`0`（PASS / `--allow-revise`）、`2`（REVISE）、`3`（`--interactive` 人工接管，绝不作自动通过）、`10`（双端不可用/鉴权失败）、`11`（崩溃/提前退出）、`12`（空回复或追问后仍无合法 `VERDICT`）、`13`（只读越界漂移）、`124`（`hard_timeout`）、`125`（`stall_timeout`）。
- **结构化回合终态**：`src/core/channel/tui-session-watcher.js` 只认 Codex `task_complete`/`turn_aborted`（按本轮随机 marker 绑定 `turn_id`）与 Claude `turn_duration`/静默 `end_turn`，并用 `hcProbeTerminal` 区分 `live | finished | not_found | error` 容忍瞬态探活错误；缺失 `VERDICT` 统一走只读 `headless` `stdin` `--resume` 追问 1 次并共享 `overallDeadlineMs`。
- **默认自动安装 `hc`**：`src/core/channel/hc-installer.js` 在 `init` / `update` 与首次 `channel` / `red-team` 自动尝试安装；失败写入 24h 冷却文件并平滑降级 `headless`，绝不阻断主流程；测试入口 `scripts/run-js-tests.mjs` 统一注入 `FLOWER_NO_AUTO_INSTALL_HC=1`。
- **防误杀保护**：`ft channel` 的破坏性子命令（`kill` / `rm` / `interrupt` / `wait`）必须显式传 `<target>` 或 `--last`；`hasHelpFlag` 仅检查 `--` 之前参数，避免截胡被托管命令自身的 `--help`。
