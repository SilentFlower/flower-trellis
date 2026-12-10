# Confirmation Runtime

## Scenario: Native Background Confirmation

### 1. Scope / Trigger

- 修改项目 Python 确认入口、超时策略、状态机、宿主事件、窗口归属或确认 Hook 生命周期时适用。
- Brief、Check-All、Push 共用一套策略与单次领取。到期提醒只唤醒，业务仍由各自 owner 执行。
- Codex 保持普通启动并使用已有本机共享服务完成队列投递。Linux/WSL 支持在可核验的混用环境唤醒内置前台；Claude 使用原生后台任务通知。不增加启动包装、代理或 MCP。
- 自动路径支持可核验的 Linux/WSL 和原生 Windows。Linux/WSL Codex 使用 `/proc` 与 Python `os.pidfd_open`；
  Windows 核对本机控制连接、同用户的进程身份与退出句柄。任何必需能力缺失时保持人工。
  通用 CLI/脚本继续遵守 Node 18.17+、Python 3.8+ 基线；基线可加载不等于自动路径可用。

### 2. Signatures

```text
python3 -X utf8 .trellis/scripts/flower_confirmation.py prepare --platform codex|claude --input <项目内 JSON> [--seconds <1..86400>]
python3 -X utf8 .trellis/scripts/flower_confirmation.py wait --platform <平台> --session <UUID> --request <UUID>
python3 -X utf8 .trellis/scripts/flower_confirmation.py claim --platform <平台> --request <UUID>
python3 -X utf8 .trellis/scripts/flower_confirmation.py result --platform <平台> --request <UUID> --receipt <UUID> --state <执行状态>
python3 -X utf8 .trellis/scripts/flower_confirmation.py status|cancel --platform <平台> [--request <UUID>]
python3 .trellis/scripts/flower_confirmation_hook.py --entry
```

在 `status` / `cancel` 这一组中，`--request` 仅适用于 `cancel`。公共参数包括 `--session`、`--target`；
`result --state` 支持 `started|completed|interrupted|needs-verification`。
内部 `hook --platform <平台>` 从 stdin 接收原生 JSON。
`--entry` 是只读查询，成功返回 `{entry:[<准确 argv>]}`；缺失时返回 `{entry:null,reason:<原因>}` 并退出 1。
它与 Hook 转发共用 `[sys.executable, "-X", "utf8", <项目脚本绝对路径>]`；拒绝缺失入口和入口软链。
确认 Hook 宿主注册超时固定为 Claude 四事件 `15s`、Codex `UserPromptSubmit 15s` 与 `Interrupt 10s`；
`flower_confirmation_hook.py` 内层子进程转发超时固定为 `HOOK_FORWARD_TIMEOUT = 8`（严格小于两平台外层最小超时），
为双次 Python 启动、锁竞争重试与状态文件 `os.fsync` 留出裕量，并在子进程超时时静默返回 `0`，避免宿主强杀丢弃输出。
运行时只依赖 Python 标准库和项目脚本，Python 子调用复用当前解释器。旧 `flower-trellis confirm`
入口及 Node 确认实现已移除；Flower 安装器继续负责资产部署。

```text
flower_confirmation_runtime.store.ConfirmationStore(project, session_id, platform)
flower_confirmation_runtime.store.validate_turn_origin(origin, platform, session_id) -> origin | None
flower_confirmation_runtime.store.native_id(value) -> str
flower_confirmation_runtime.store.text_content(content) -> str
flower_confirmation_runtime.runtime.prepare(store, client, input_path, seconds=None)
flower_confirmation_runtime.runtime.wait(store, client, request_id, interrupted=lambda: False, notify=lambda value: None)
flower_confirmation_runtime.runtime.claim(store, client, request_id)
flower_confirmation_runtime.runtime.record_result(store, client, request_id, receipt, outcome)
flower_confirmation_runtime.codex.CodexClient(project, session_id, env=None, platform=None, timeout=5)
flower_confirmation_runtime.claude.ClaudeClient(project, session_id, platform=None)
ClaudeClient.prepare_snapshot() / snapshot()
CodexClient.prepare_snapshot() / snapshot()
flower_confirmation_runtime.session_log.SessionLog.checkpoint(file) -> observation
flower_confirmation_runtime.session_log.SessionLog.locate(file, identifier, matches) -> observation
flower_confirmation_runtime.session_log.SessionLog.resume(observation, initial)
flower_confirmation_runtime.session_log.SessionLog.read(file, initial, consume) -> (record, observation)
flower_confirmation_runtime.session_log.SessionLog.verify(frozen, current)
CodexClient.capture_window(turn_id) / verify_window(binding) / observe_window(binding)
flower_confirmation_runtime.transport.CodexTransport(path, timeout=5, notification=None, *, proxy=None, env=None)
CodexTransport.control_connection() -> (service_pid, local_socket_inode)
flower_tui_lifetime.bind_embedded(home, session_id, control, proc_root=Path("/proc")) -> binding
flower_tui_lifetime.check_frontend_coverage(origins, *, home=None, session_id=None, control=None) -> None
flower_confirmation_runtime.windows_process.ProcessHandle(pid)
flower_confirmation_runtime.windows_process.open_identity(identity) -> ProcessHandle
flower_confirmation_runtime.windows_process.hook_frontend(executable) -> identity
flower_session_host.select_platform(candidates) -> platform
src/lib/confirmation-lifecycle.js:
  cancelProjectConfirmations(project, reason = "project_disabled") -> number
  invalidateChangedConfirmations(project, plan, dryRun) -> void
```

### 3. Contracts

#### Materials And Policy

- 最终 Brief、正式 Check-All 报告与精确 Push 计划收敛后，owner 必须在最终回复前决定模式并尝试合资格
  prepare/wait/display；排除或实际失败才人工，并给出具体原因。已有有效授权和 auto-loop 不叠加等待。
  准备不要求事先领取回执，业务仍须领取并 started。泛化的只读 inspect 不保证进入正式 Check-All。
- Check-All 先单独完整读取 reporting，Push 的 Git 写入与确认模式门禁放在入口首部；上游交接和模板
  不再另设人工必答门槛。Check 修复结束必须重检，不能以定向测试代替，重检结束后才记 completed。
- 输入为项目内有界普通 JSON 文件，公共字段为 `kind: brief|check|push`、`task`。
  Brief 的 `task` 为显式目标活动任务目录 `.trellis/tasks/<name>`，正文来自该任务 `brief.md`；
  三类材料均以显式 task 声明目标，允许与准备时的会话绑定不同。Brief 的损坏或陈旧会话状态、已关闭或关闭状态无效目标仍拒绝。
  三类快照的 `facts.task` 记录材料目标，`facts.sessionTask` 单独冻结当前绑定（可为 null），绑定变化使旧许可失效。
  Check/Push 无任务用 null。材料路径不得越界或经过软链接。
- 输入 JSON 上限 1 MiB；任务元数据 `task.json` 上限 8 MiB，容纳自动建任务时记录的 Git 基线。
  项目配置、Brief 源文档和待展示正文各限 512 KiB。
  仅用于指纹的普通文件分块哈希，读取前后核对文件身份和状态；其大小不受结构化材料上限约束。
  Windows 路径与打开句柄之间比较设备、文件身份、模式、大小和修改时间。Windows Python 3.12 的两种查询
  可能为同一文件返回不同的 `st_ctime_ns`，该字段只用于同一打开句柄读取前后的复核。Linux 保留完整比较。
- Check 提供完整 `body`、非空 `reportVersion` / `dispositionVersion`、全部 `findings`，每项为
  `{id: CHK-*|FBK-*|DOC-*, status: pending|accepted|resolved}`；同 ID 处置矛盾时拒绝。
- Push 提供完整 `body`、`mode: push|commit-only`、`evidence` 和 `repositories`。证据须满足
  `check: passed|accepted|focused`、`spec: no-op|written`、`unresolvedRisks: 0`。
  每仓包含精确 `root`、`branch`、`head`、`upstream`、`files`、`message`；无 upstream 的 push
  另给 `remote`、`remoteBranch`，就绪 merge 给 `mergeHead`。不从材料扩大原 owner 的权限或范围。
- 冻结任务材料、策略及 Git 分支、HEAD、索引、dirty、远端、文件内容、集成状态。Git 软链只读取链接值，
  不跟随到项目外。派发、领取、首次执行前都复核；改变输入或时长必须重新 prepare。
- Git 索引、两类 diff、状态及远端输出分块计算原有摘要，整仓输出不设固定字节上限。
  单条 Git 命令限 10 秒，Push 快照合计限 30 秒，外层策略进程限 40 秒。策略结构化输出最多 16 MiB。
  Git 超时或失败指出仓库与命令；预算理由参见容量任务的基线记录。
- `.trellis/config.yaml` 的 `confirmation_timeout` 默认开启，支持总 `enabled` 和三种类型的 `enabled`。
  Brief 默认 1000 个规范化 Unicode 字符内 100 秒，每超 500 字符加 30 秒，按档向上取整；
  Check 一项 100 秒，每多一个唯一 pending CHK/FBK 加 30 秒，零项不等待；Push 默认 200 秒。
  单次 `--seconds` 优先，但不能绕过关闭开关；坏配置、重复字段、非整数或超界保持人工。
  可覆盖的计算字段为 `brief.base_seconds/threshold_chars/increment_chars/increment_seconds`、
  `check.base_seconds/increment_seconds`、`push.seconds`。
- 产品决策、未接受风险、宿主审批、auto-loop 不由计时器补充授权。本机制自身开发任务设置
  `task.json.meta.confirmationTimeoutDisabled=true`，始终人工确认。

#### State And Single Execution

- 正式状态为 version 2，位于 `.trellis/.runtime/confirmation-<platform>/<sessionId>.json`。
  原子替换与同步目录锁保护 generation；状态目录、文件不允许软链，正式文件最多 2 MiB。
  锁目录沿用 `<sessionId>.json.lock/owner.json` 的 `pid/token`，陈旧 owner 必须复核存活性后回收。
  临时 `owner.json` 保留 flush、关闭与原子替换，仅正式状态执行 `fsync`，避免锁元数据落盘拉长持锁时间。
- Windows 创建锁目录短暂返回 `EPERM/EACCES` 时仅在原 1 秒预算内重试；持续拒绝保留原权限错误。
  只有成功取得锁后才能写 owner 和执行状态回调，不因权限错误偷锁或重放业务回调。
- Windows 竞争读取可能短暂占用 `owner.json` 或状态文件。原子 `replace` 和锁目录释放各使用
  1 秒单调时钟预算重试 `EPERM/EACCES`，仅重试文件操作。状态转换回调仍只执行一次。
  持续拒绝保留原权限错误；锁释放失败时，已经写入的状态事实继续保留。
- 正式 `request.contract.version=4`，包含平台、输入路径、时长覆盖、`frozenDigest`、原生记录观察点，以及
  Codex `windowBinding` 或 Claude `runId`。两端分别持久化 `codexLogStart` / `claudeLogStart`，
  保存本次准备时的完整行边界。新许可不要求 `humanId`、`lastHumanMessageId` 或 `baselineMessageId`。
  材料落盘只保存冻结快照摘要；领取返回复核得到的完整原有上下文。旧许可不能直接升级，已 started 的旧动作保留终态记账。
- 顶层和请求均保存非负整数 `inputSeq`；请求值不得高于顶层值。准备期间两次宿主观察与锁内值必须一致。
  Hook 在原状态锁内递增输入序号并取消旧等待，prepare 替换请求只更新原 `generation`。
  新宿主输入包括 Claude peer 回传触发的新主回合；序号只表示上下文变化，不提供人工授权。
  疑似自有唤醒暂缓 Hook 取消，实际领取仍核验原生来源。新增日志中的真实人工消息即使没有消息 ID，也可补记输入变化。
- 主路径：`prepared -> waiting -> dispatching -> queued -> consumed`；终止态包括
  `cancelled`、`failed`、`delivery_unknown`。每次 prepare 替换旧请求，每个请求只允许一个 worker。
  启动 worker 前请求已终止时返回实际终态；不能误报重复 worker。
- 顶层可选 `turnOrigin.version=2` 独立保存当前宿主观察：`platform/sessionId/turnId/inputSeq`、
  `kind=native`、`logStart/logObservation`。Codex 另存 `windowBinding/hookTurnId`，Claude 另存 `runId/frontend`。
  回合身份服务当前展示，输入序号服务失效判断；不保存历史人工输入作为许可前提。
  同回合取消和替换保留来源；新输入事件、Interrupt、Claude 重启/退出和项目生命周期清理来源。
  复用前继续核验当前回合、日志文件身份/边界和原窗口；准备期间换窗口拒绝沿用旧来源。
  旧版本来源在新准备时由当前已核验宿主重建，旧请求仍须遵守自身版本的取消与终态规则。
- 必须在活动回合 prepare，并最终完整展示返回的 `display`。worker 核对原回合完成和完整正文后才计时；
  实际倒计时使用单调时钟，持久 `deadline` 只用于展示。展示核验与排队后的领取不额外设置固定期限；
  旧状态的 `claimDeadline` 不参与授权。仍核对输入、材料、原窗口与运行状态，worker 整体保留两天资源期限。
- 展示匹配仅兼容围栏外 ATX 标题后的空行差异及 CRLF；正文、时长、动作、其它段落和围栏内容仍严格匹配，
  不改变冻结材料指纹，不把改写后的正文当作原材料。
- `claim` 只有返回 `claimed=true`、`source=policy_timeout` 和固定 `action` 才允许续接。
  action 仅为 `implement`、`repair_all_and_recheck`、`execute_git_plan`；返回冻结 `context` 和回执。
- 首个业务动作前，用回执 ID 记录 `started`，仅 `recorded=true` 可以执行。重复 started 不重跑；
  随后记录 `completed`、`interrupted` 或 `needs-verification`。存在 started 未终结时不能被新请求覆盖。
- 新人工输入先使旧代次失效；领取与 started 写锁内再次复核。回执丢失视为投递结果未知，不重发。
  取消后尽力撤回自己的队列项；迟到通知仍须领取，不能重放旧动作。
- 旧提醒领取失败后按 `confirmation.md` 自动恢复当前流程，不以 `not_current` 要求人工再确认。
  同会话 `status` 只读一次；有当前活动请求时保留原等待、倒计时和 worker，旧通知不得改领新 ID。
  `consumed` 由 owner 核对回执和实际进度，禁止重执行业务；`delivery_unknown` 先核实实际投递及执行结果。
  `absent/cancelled/failed` 且当前工作仍需确认时，依据最新材料重新 prepare/wait/display，独立计时、领取和 started。
  一次提醒最多自动重建一次；用户暂停/取消、未决选择及原有人工边界继续优先处理。
- `_observe` 在 `wait/claim/started` 各入口先只读检查，常规轮询复用本轮已读状态。
  当前请求匹配且快照输入序号没有增长时，不取写锁、不写状态；
  发现序号增长时，在写锁内按最新值补记输入、更新代次并作废旧许可。派发、领取和 started 均复核冻结输入序号。
- `wait` 收到 SIGINT/SIGTERM 先失效请求再退出 130。关闭项目先取消现有许可；卸载后的清理不能重建目录。

#### Native Hosts

- 两端 SessionStart 的 startup/clear/compact 和 resume state 均刷新不超过 512 字节的确认交接提示；
  resume 不重载完整工作流，禁用 Hook 时不输出。模型提示保持各自 2048 字节预算，不遮蔽确认准备分支。
- Codex 仅连接已有 `$CODEX_HOME/app-server-control/app-server-control.sock`，缺省 home 为 `~/.codex`。
  `CODEX_THREAD_ID`、Claude 的 `CLAUDE_CODE_SESSION_ID` 用于精确会话识别；显式会话不得与当前环境冲突。
- 普通任务命令保留显式 `TRELLIS_CONTEXT_ID`、Hook 输入及平台参数的优先语义。多个平台环境候选共存时，
  先按最近的宿主进程选平台，再读取该平台的会话变量；单候选沿用既有解析。
  Linux/WSL 识别 `codex`、`claude` 及使用 ELF 映像名 `claude.exe` 的安装形态。
  Windows 的 `hook_frontend` 接受单个名称或名称元组，并在最近的允许宿主处停止遍历。
  身份仍有歧义时返回显式平台或上下文提示。
- Codex 传输为标准库本机 Unix socket WebSocket/JSON-RPC：核验握手、掩码、分片及控制帧，
  单帧和聚合消息最多 16 MiB；连接及 RPC 默认超时 5 秒。写入回执未知时沿用单次投递边界。
  Windows 从当前原生输入 Hook 的活跃同用户进程取得 Codex 映像，使用该映像的本地 `app-server proxy --sock`
  连接同一已有控制服务。控制端点须位于本地目录；代理只收发字节并在关闭时回收自有进程。
- `mcpServerStatus/list` 使用准确 `threadId` / `serverName=codex_tui`，只接受 connected 的唯一 loopback
  HTTP origin。通过真实监听 socket 找前台进程，冻结 `version=1`、`origin`、`pid`、`startTicks`、
  `exe`、`uid`、`bootId`、`socketInodes`；pidfd 不序列化。窗口失效后不绑定新窗口来恢复旧请求。
- 用 `thread/loaded/list` 的会话来源与本机监听者核对覆盖；存在未对应会话的额外 Codex 前台时人工确认。
  同 thread 第二窗口不会接管原 MCP 服务，因此不能借第一窗口存活来证明第二窗口仍在。
  Linux/WSL 仅在核实额外进程持有同一 Codex 用户目录中其他会话的独占写锁，且未通过本机 Unix 连接接入当前服务时排除。
  已连接当前服务的额外终端进程即使尚未监听也保守拒绝。锁文件路径存在与历史 PID 均不能作为活跃证据。
- Linux/WSL 的 `thread/read` 返回 `notLoaded` 时，内置窗口使用 `thread-writer-locks/<thread-id>.lock` 的设备和 inode
  匹配 `/proc/locks` 的实际排他持有者，再核对同用户 Codex 进程、本机监听、已接管输入的终端与 `pidfd`。
  共享控制连接通过 `SO_PEERCRED` 和内核 Unix socket 对端验证，内置窗口须独立于该连接的服务进程。
  冻结会话写锁、窗口和队列服务的出生身份。写锁或运行方式切换后，旧许可不迁移。通过已连接的共享服务原生队列投递
  `clientUserMessageId`，内置服务观察同一队列并在原线程消费；仍以原生日志与单次回执核对实际唤醒。
- Windows 用精确 TCP 监听地址核对 PID，以同用户身份、映像和进程创建时间冻结原前台；原生进程句柄监测退出。
  同一发行的托管服务和前台可使用不同文件副本，须校验相同映像内容。
  已核验的前台映像出现额外进程时拒绝继续，覆盖第二窗口尚未建立监听的间隙。
- 观察连接不得调用 `thread/resume` 建立额外订阅。被动 `thread/read(includeTurns=false)` 提供准确 rollout
  路径；核对 session_meta、路径归属及完整 JSONL 行；日志文件名不要求固定前后缀。
  回合、消息和 task ID 作为非空不透明字符串，继承状态/日志整体预算；Flower 自有会话、请求、回执和 runId 保持 UUID。
- Codex 的 UserPromptSubmit / Interrupt Hook 在输入进入模型前递增 `inputSeq` 并作废旧请求。
  准备要求当前会话已接入原生 Hook，以本线程最新 task_started/turn_started 核对活动回合，单独校验首条 session_meta。
  当前回合通过反向分块定位，单条解析保持 16 MiB 预算，总日志长度不设固定尾窗上限。
  原生 daemon_recovery 直接采用当前恢复回合；准备不依赖旧人工输入或整条恢复祖先链。
  建立当前完整行 checkpoint 后，仅核验新增的输入、回合变化、回滚及最终展示；半行保留到后续写完再消费。
  唤醒使用原生 `thread/queue/add` / `thread/queue/delete`；Flower 请求标记与原生 UserMessage.client_id 对应当前请求。
  通知外壳、附加文字和内容分块不要求完整相等；人工粘贴仍按真实输入处理。
  其它线程及未知附加事件不参与当前证据；最终回复提取字符串或内容块文本。开始动作前复核当前回合的精确唤醒。
- Claude 使用 SessionStart / UserPromptSubmit / Stop / SessionEnd Hook。Stop 绑定精确后台 task ID 和完整
  最终正文；按 argv token 核对项目 Python `wait` 入口、会话与请求。完成后结束后台命令，由原生通知唤醒。
  Windows 从 Hook 祖先链核对同用户的 `claude.exe` 原前台。第二个存活前台使旧请求失效；句柄跟踪原进程退出。
  Windows 支持精确的 `py.exe -3.x` 和带引号的本地路径；命令范围、会话及请求照常核对。
  领取时核对 transcript 的 human / task-notification 来源及当前 runId，不能仅凭通知文字批准。
  准备由当前 Hook 会话、runId、回合和输入序号建立完整行 checkpoint，允许 peer 回传后的主会话。
  历史真实人工消息、当前回合输入记录的 promptId 均不是准备门槛。当前展示和领取通知仍核对原生回合身份。
  等待、领取和 started 从同一冻结边界增量续读，不能跳过准备过程中的新输入。
  Hook 先于精确通知落盘时，claim 最多等待 1 秒补齐该来源，期间持续核验输入序号和代次；仍缺来源则旧许可失效。
  两个宿主统一以结构化 `origin.kind` 为主来源，缺失时回退旧 `turnOrigin`；重复辅助字段不覆盖主来源。
  只提取明确的 human 和 task-notification/task_notification，未知附加记录与只写日志的通知不提供证据，
  不因其新增字段、缺失字段、内容形状或元消息标记而作废整个流程。领取所需通知来源在实际领取处核验。
  通知从字符串/内容块中提取唯一 task ID，再与本项目拥有的任务对应；不依赖固定 XML 外壳或完整文案。
  原生日志路径来自 Hook，逐记录核对 sessionId；不限制文件名布局。Hook 通知仅比较必要身份字段。
- 两端按文件身份和已消费位置增量读取完整 JSONL 行，单条解析上限 16 MiB，文件总大小不限。
  原生最终展示核验上限 768 KiB。请求冻结记录文件身份和读取边界；替换、截断及边界漂移作废旧观察。
  正常追加可短暂先更新 mtime 再增长 size；定位、续读和读后核验各最多重读元数据 50 ms，
  只有随后增长且身份、已消费边界一致时才按追加处理。持续同大小重写仍拒绝。
- 两端原生等待分别用 Codex 短 yield 的后台 terminal session、Claude Bash `run_in_background:true`。
  主回合展示后结束，不轮询、不用 clock.sleep 或等待子代理占住聊天。

#### Distribution

- 策略、共享协议和两端 owner 从 `vendor/skill-garden/.trellis/0.6/` 作者源维护，按
  compiled targets、enhancements 快照、本地 Plugin 投影顺序同步。
- Flower 的入口、`flower_confirmation_runtime/`、Hook、`flower_tui_lifetime.py` 与平台 Patch
  进入同一安装事务；策略继续来自 Skill-Garden。树投影和发布载荷排除 Python 缓存。
  更新保留 `confirmation_timeout`。
- 确认资产、策略或协议实际变化时，安装器在写入前通过随包 Python 的内部 `_cancel-project --target
  <项目> --reason project_updated` 使旧请求失效。预览和无变化更新保留原代次；空状态不启动子进程。
  项目关闭与卸载分别使用 `project_disabled`、`project_uninstalled`，已 started 的执行保留据实终结入口。
  卸载只清理自有命令引用，保留用户 Hook，不重建已经消失的平台目录。
- 先通过本地验证再请求精确 Git 计划确认；匹配提交的跨平台 CI 和快照干净门禁是后续交付门禁，
  不得用本机成功宣称所有平台通过。质量依据见 [Quality Guidelines](./quality-guidelines.md#testing)。

### 4. Validation & Error Matrix

| 条件 | 结果 |
| --- | --- |
| 无效平台、时长、材料、会话或项目配置 | 人工确认，不准备有效默认动作 |
| Brief 目标有效，当前会话绑定为空或会话任务文件缺失 | 以显式目标准备确认，冻结空绑定 |
| 三类材料的声明目标与准备时会话绑定不同 | 按材料目标准备，独立冻结会话绑定 |
| Brief 会话损坏/陈旧、目标路径非法或目标已关闭 | 拒绝准备 |
| Codex/Claude 环境变量共存 | 按最近宿主解析，显式上下文及平台保持优先 |
| Codex 当前原生恢复回合有效 | 在当前回合准备新确认，完整展示后重新计时 |
| Windows 路径与句柄仅 `st_ctime_ns` 不同 | 正常读取；文件身份、内容状态或同一打开句柄的 `st_ctime_ns` 变化仍拒绝 |
| 单条 Git 命令或整轮快照超时 | 停止本次核验，返回命令或快照阶段；未完成的 Git 进程回收 |
| 会话文件超过历史总量，记录身份与完整行可核验 | 照常读取；只对新增完整行更新观察证据 |
| 会话文件替换、截断或已消费边界变化 | 拒绝使用冻结的旧证据 |
| 追加时 mtime 先变化、size 随后增长 | 每处最多重读 50 ms；增长后继续原有文件身份与边界核验 |
| `.flower/trellis-control.json` 存在，包括 null、损坏或漂移状态 | 保持人工确认 |
| 本次必需来源或记录完整性异常 | 使当前活动许可失效，返回结构化失败 |
| 未完整展示、原回合中断 | 不启动倒计时 |
| 等待、领取或开始前的观察无新人工消息，写锁被占用 | 继续只读观察；实际状态转换仍须取锁校验 |
| 正式状态 `fsync` 失败 | 保留旧状态、释放本进程的锁并传播原错误 |
| 新输入、改材料、改策略、改任务或 Git 快照 | 旧许可失效 |
| 前台退出、PID 复用、服务重绑或归属歧义 | 不派发或拒绝领取，不借用其他窗口 |
| Linux/WSL 内置窗口仅由其本机会话写锁的实际持有者监听 | 绑定原窗口，可用已有队列服务唤醒并核验原生回合 |
| 写锁持有者有本机监听，但终端仍处于普通行输入模式 | 缺少 TUI 身份证据，保留人工 |
| 另一内置窗口持有不同会话的写锁，且可核验与共享服务独立 | 正常核验当前会话窗口，额外窗口不触发人工回退 |
| 额外前台已连接共享服务但尚未可归属，或内置会话写锁/连接证据漂移 | 停止自动确认，保留人工 |
| Windows 额外的同映像 Codex 前台尚未监听，或 Claude 同会话出现第二个存活前台 | 旧等待失败或取消，保持人工 |
| Claude 只有主来源、旧来源或重复辅助字段变化 | 统一提取主来源，缺失时回退旧字段 |
| Claude 当前宿主回合不可用，或旧请求缺少冻结起点 | 返回具体阶段与原因；按当前宿主重新准备新许可 |
| 同一通知回合连续 prepare 或 cancel 后重新 prepare | 复核独立来源后准备新请求，完整展示后重新计时 |
| Claude 同 promptId 的未知附加记录，或 Codex 无关线程/内容块 | 跳过，不产生当前人工或通知证据 |
| 通知文案/分块、原生 ID 格式、JSON 转义或日志文件名变化 | 按原生身份及解析后的记录匹配 |
| 展示或领取超过旧 300 秒限制 | 继续核对当前有效性，保持用户原倒计时 |
| Codex 首条会话身份无效、当前原生回合无效，或起点后日志回滚 | 拒绝本次准备或旧许可 |
| 当前回合为 peer/原生恢复，或历史真实人工消息 ID 缺失 | 使用当前输入序号正常准备 |
| 新输入与 claim/started 的写锁竞争 | 锁内复核输入序号，旧许可不能开始动作 |
| Claude 旧历史含未知来源，或起点后出现其它明确来源 | 跳过，继续观察本次请求 |
| 重复 worker、提醒、claim、started | 至多单次领取和单次业务开始 |
| 旧提醒返回 not_current，当前已有活动请求 | 只读 status，保留当前等待；旧通知不领取当前请求 |
| 旧等待失效，当前仍有明确待续计划且满足自动确认条件 | 自动重建最新材料、完整展示并重新计时 |
| 旧提醒到达时动作已 consumed 或投递结果未知 | owner 核对实际进度；禁止重复执行旧动作 |
| Windows 原子替换或锁释放短暂共享占用 | 有限重试文件操作，业务回调保持单次 |
| Windows 共享占用持续超过预算 | 保留原权限错误与已写入的状态事实 |
| 原生入队回执超时 | delivery_unknown，不重投 |
| 缺少 pidfd、原生来源或受支持环境 | 保留人工路径 |

### 5. Scenarios And Examples

- Normal：用 `{"kind":"brief","task":".trellis/tasks/example"}` 准备 Brief，后台启动 wait，完整展示 display
  并结束回合；到期领取一次，started 成功后由原 owner 开工。
- Normal：材料声明任务 B、会话绑定任务 A 时，按 B 的材料准备确认；等待期间 A 的绑定变化使旧快照失效。
- Base：Codex 原生恢复回合直接以当前输入序号建立新确认，本次最终正文归属当前恢复回合。
- Base：原生日志写入先公布修改时间时，短暂重读元数据，确认增长后继续处理完整行；
  同大小重写持续到重读预算结束时，旧观察失效。
- Incorrect use：Codex 与 Claude 标识共存时按映射表先后次序选择。
  Correct handling：使用显式身份，或从真实进程链识别最近宿主；Linux 的 `claude.exe` 按 Claude ELF 映像处理。
- Base：关闭旧任务后会话绑定为空，新任务 Brief 可先准备、领取并 started，再由 `task.py start` 绑定目标。
  Incorrect use：为准备确认而提前绑定目标。Correct handling：先完成 Brief 确认；等待期间绑定变化须重新准备。
- Base：Check 没有未处置项时不等待；总开关关闭或 Python 缺少 pidfd 时保持人工；查询空状态不创建目录。
- Normal：同一 `CODEX_HOME` 下，内置会话与共享会话分别在各自的原终端完成倒计时和唤醒。
- Incorrect use：把拥有写锁和本机监听的后台 App Server 当作内置前台。
  Correct handling：同时核对该进程的输入终端已经由 TUI 接管，且共享队列服务具有独立的连接身份。
- Incorrect use：恢复会话后重新找一个活窗口继续旧请求，或把相同提醒正文当成领取凭证。
  Correct handling：冻结原窗口身份，核对原生消息来源和当前代次；失效则停止旧动作，必要时重新准备。
- Incorrect use：旧提醒返回 `not_current` 后结束当前工作流或要求用户重新确认。
  Correct handling：读取当前同会话状态；保留新等待，或由原 owner 使用最新材料自动完整展示并重新计时。
- Normal：普通 Windows 窗口使用既有本机服务完成展示、倒计时与一次领取。启动第二窗口时，
  原窗口的有效监听不能作为第二窗口的归属证据。
- Normal：索引输出超过 4 MiB 或计划内普通文件超过 512 KiB 时按流式指纹核验；内容变化使旧许可失效。
- Incorrect use：测试依赖开发机真实 `~/.codex`。Correct handling：构造客户端时显式注入夹具创建的独立
  `env.CODEX_HOME`，测试结束清理自己的目录；不存在的宿主目录必须始终保持不存在。
- Normal：先用 `flower_confirmation_hook.py --entry` 获取精确 argv，再在该 argv 后追加 `prepare` 和
  材料参数。后续 `wait/claim/result` 继续使用同一入口，项目确认阶段可在隔离 Node/npm/Flower 的 PATH 运行。
- Incorrect use：Hook 已收到通知便把缺少 transcript 完整行视为有效来源。Correct handling：仅对当前精确
  通知等待有限落盘时间，获得真实来源后再原子领取；人工粘贴提醒仍使旧代次失效。
- Incorrect use：从头核验历史来源，或从当前文件末尾直接跳过已追加的记录。
  Correct handling：冻结准备时的输入序号和完整行边界，随后观察新输入与精确唤醒。
- Normal：通知 A 领取后创建确认 B，取消并修改材料后创建确认 C；独立来源保存当前宿主与输入序号，
  C 必须完整展示并独立计时。A 和 B 的提醒不能领取或启动 C。
- Incorrect use：将未知上下文当成来源损坏，或将来源记录当作当前请求已获许可。
  Correct handling：只提取必要的正向证据，按当前请求的精确通知与回执核验执行。

### 6. Tests Required

- `test_confirmation_store.py` / `test_project_confirmation.py`：完整展示起点、单调计时、重复领取、输入与派发/started 竞争、
  材料和 Git 快照漂移、结果未知、信号及卸载不复活状态目录。
  两端迟到提醒保持新请求的 prepared/queued/consumed 状态字节不变；新请求仍须独立领取且 started 仅成功一次。
  取消后重建须使用最新正文和新时长；旧展示拒绝用于新等待，旧请求保持 not_current。
  两端提醒正文指向自动恢复协议，去除强制结束回合的指令。
  Windows 短暂拒绝创建锁后仅更新一次，持续拒绝时不执行回调；真实多进程竞争保留全部代次更新。
  原子替换与锁释放的短暂/持续共享占用分别断言回调次数、原错误、持久代次和锁生命周期。
  卸载竞争通过 queued 事件屏障固定目录删除与下一次观察的位置，保留真实线程退出及目录缺失断言。
  空轮询跨过活锁；锁释放后观察到的新人工消息仍取消旧请求。
  两端直接调用 `_observe` 同样跨过活锁且保持状态字节不变，新输入仍取消旧请求。
  锁 owner 在回调前可读，每次状态更新仅一次 `fsync`；状态同步失败时回调执行一次、旧状态保留且锁已释放。
- `test_confirmation_policy.py` 验证大 diff、大普通文件、旧摘要兼容、计划外状态漂移及 Git 超时回收。
  覆盖 8 MiB 任务元数据的完整字节指纹、超出 1 字节时拒绝，以及 Brief 源文档的独立 512 KiB 上限。
  两端覆盖空绑定及缺失会话文件的显式 Brief 目标、非法路径/关闭目标/损坏会话拒绝、三类材料的空绑定和不同绑定准入，以及非法任务路径拒绝。
  `test_project_confirmation.py` 覆盖两端空绑定的 prepare/wait/claim/started、绑定后的终态记账，以及
  等待期间绑定变化在派发、领取和 started 三处使旧快照失效。
  Windows 路径和句柄时间戳不同的回归覆盖结构化材料及流式指纹，分别断言接受时间戳差异、拒绝替换和拒绝读取中变化。
  `test_project_confirmation.py` 验证较大输入的状态仅存摘要、领取仍返回完整上下文，长展示和迟领取继续核验有效性。
  `test_confirmation_native.py` 验证超过旧总量的日志、增量读取、不完整行及替换后旧证据失效。
  覆盖定位、起读与读后核验的 mtime 先于 size 更新，以及重读期间的持续同大小重写、替换和截断拒绝。
- `test_confirmation_native.py` / `test_flower_tui_lifetime.py`：本机 WebSocket、帧边界、只读观察、真实内部来源、
  出生身份、归属歧义、恢复拒绝、能力不足；不存在宿主 Codex home 和隔离 PATH 下完成两端真实 Python CLI 链路。
  断言内置 `notLoaded` 会话走本机窗口绑定与共享会话覆盖，写锁变化或切到共享运行即拒绝旧绑定。
  真实内核测试覆盖独立写锁放行、附着共享服务但尚未监听的额外前台，以及有写锁及监听但仍使用普通行输入的 App Server。
- `test_confirmation_windows.py`：真实 Windows 监听者、同映像副本、PID 创建时间、退出句柄、第二个未监听前台；
  Claude 精确命令、双开作废、主来源优先、旧字段回退及未知上下文旁路。实际 Windows Codex/Claude 窗口分别验证正常唤醒、退出和双开。
- `test_project_confirmation.py`：Claude 精确后台任务、原生通知与人工粘贴区分、输入取消、退出、runId 替换
  及 Hook 先于 transcript 完整行的有限等待；本次必需来源结构损坏时必须失效活动许可。
  覆盖两端统一单字段/旧字段的当前回合定位、缺少必要当前来源、准备期间的新输入，以及独立进程读取冻结起点。
- `test_confirmation_native.py`：旧未知来源不阻止 Claude 准备；起点后出现新的无关来源和仅落日志通知时，
  仍只接受本次真实唤醒。
- `test_confirmation_native.py`：Codex 旧坏记录和输入起点前的旧展示不阻止准备；LF/CRLF 共用边界。
  准备前同回合插话纳入基线，准备后同回合插话及跨进程续读时发现回滚均作废本次观察。
- `test_session_host_identity.py`：显式上下文和平台优先，单候选兼容，多候选按最近宿主解析；Linux/WSL 与 Windows 进程遍历覆盖两种继承方向。
  覆盖 Linux 的 `claude.exe` 映像名，并断言在内层宿主停止遍历。
  动态编译 Patch 片段继承目标模块的延迟注解语义，在 Python 3.8/3.12 中均可加载。
- `test_task_progress.py`：隔离 CLI 夹具使用独立 `TRELLIS_CONTEXT_ID`，其子进程关闭字节码写入；
  外部工具的继承标识保持与进度查询用例独立。
- `test_confirmation_native.py`：当前原生恢复回合无需历史人工输入，跨线程当前回合仍拒绝；跨进程准备/等待/领取/started 与准备后插话、回滚继续覆盖。
- `test_confirmation_input_sequence.py`：无历史人工消息的两端准备、Claude peer 回合、无消息 ID 的新增输入、未完成行续读、claim/started 锁内竞争，以及旧 started 终态后新准备。
- `test_confirmation_origin.py`：两端两个宿主分支的独立来源、取消与连续替换、请求缺失后的来源恢复、
  来源结构/范围损坏、日志漂移、新输入/运行变化、原窗口与准备竞态。未知记录不依赖固定元消息标记，
  原生非 UUID/长 ID、不同日志文件名和 JSON 转义、通知分块/文案及重复辅助字段均不阻断。
  `test_confirmation_native.py` 的两端真实 CLI 链路连续两轮替换后完成 wait/claim/started/completed，
  同时拒绝旧请求、重复领取和重复 started；安装/更新测试验证项目生命周期清理独立来源。
- `confirmation-install.test.js` / `test_confirmation_policy.py` / `test_flower_tui_lifetime.py`：默认与覆盖策略、关闭、重复更新、
  卸载、配置保留及缺能力分支；维持原生 Windows/Python 3.8/3.12 CI 覆盖。
  安装专项断言旧 CLI 清理、实际资产升级取消、dry-run/无变化代次保留，以及用户 Hook 保留。
- `test_flower_confirmation_hook.py` / `test_flower_session_start.py`：当前解释器与项目入口、缺失原因、事件转发原载荷，
  恢复时只刷新确认交接、全局关闭，以及提示和完整分段预算。
- `test_project_confirmation.py` 拒绝缺正文、改时间/动作、代码围栏或普通段落空行变化，仅接受标题后的空行差异。
  原生 owner 验收不得在用户提示中给出确认命令；Check 必须观察最终重检报告后再回收测试窗口。
- 原生实测分开记录：无模型窗口生命周期、Codex 真实队列唤醒、Claude 真实后台通知。隔离进程和协议替身
  不能代替真实模型验收；测试不得关闭用户窗口或停止共享服务。

## Scenario: Retired Confirmation Configuration Migration

### 1. Scope / Trigger

已安装 Flower 的项目执行 Skill-Garden 0.6 全量更新或重放时，清理可确认属于旧自动确认方案的项目配置及退役脚本。安装证据来自既有 Skill-Garden state 或有效的旧 Flower manifest。部分技能更新和冻结重放保留原有配置。

### 2. Signatures

- `flower-trellis update --target <项目> --skip-all --dry-run`：预演保留上游冲突文件时的 Flower 迁移。
- `flower-trellis update --target <项目> --skip-all`：应用同一迁移。上游冲突策略仍由 update 参数决定。
- `migrateLegacyConfirmationConfig({ value, original?, operation?, targetSpec, priorResults? })`：返回 `{ value, entries }` 或 `{ unchanged: true }`；不会直接写盘。

### 3. Contracts

- 配置白名单为 `.codex/config.toml`、项目根 `.mcp.json`、`.claude/settings.json` 和 `.claude/settings.local.json`。只检查普通文件和普通父目录。跨版本沙箱带入普通的项目根 `.mcp.json`，使预演和实际升级读取同类输入。
- 旧 MCP 同时核对实例名、Node 命令、`confirmation-mcp.js` 入口、旧会话变量及平台字段形态。Codex 仅移除与已移除服务器同值且无其它服务器引用的配套变量；Claude 仅移除同一计划已匹配项目注册的精确 `wait` 权限。
- Claude 旧插件与 directory marketplace 按历史标识和来源成对清理。旧 `ftl confirm hook` 按已知事件、matcher、命令、超时及工具条件精确识别。保留现行确认 Hook、`codex_tui`、`confirmation_timeout` 和自定义配置。
- 退役脚本仅检查 `.trellis/scripts/confirmation.py`。匹配历史分发内容或未修改的旧受管文件才删除。修改过的旧受管文件转为 shared，交还给用户维护。
- 配置清理与当前平台 Patch 合并到同一安装计划。跳过和无变化也产生目标结果，分别保持 `missing-target`、`not-applicable` 或 `unchanged` 语义；这些结果不产生迁移写入。预演只显示相对路径和命中的条目名，不输出旧会话值。真实写入与回滚沿用 Plugin 事务。

### 4. Validation & Error Matrix

| 条件 | 迁移结果 |
| --- | --- |
| 路径缺失或含软链，或目标非普通文件 | 跳过，迁移不创建文件 |
| JSON 重复键、数字无法无损序列化，或配置无法解析 | 保留原文 |
| TOML 删除后的完整语义与预期不一致 | 保留原文 |
| 写入时发现内容漂移或事务失败 | 沿用现有冲突和回滚机制 |

### 5. Scenarios and Examples

- 正常：同一计划识别 `.mcp.json` 中的旧 Claude MCP，并删除配置中与其配对的精确权限。
- 边界：重复升级时无旧条目，迁移无写入。现存的空配置仍保留文件。
- 错误做法：按前缀批量删除所有确认条目，或删除仍由当前实现调用的 `flower_confirmation_hook.py`。应核对历史签名，只清理证实退役的项。

### 6. Tests Required

- `test/js/confirmation-install.test.js`：真实跨版本预演零写入，保留用户配置、清理旧注册、替换旧入口；注入事务失败后恢复文件；重复执行无迁移变更；大整数、重复键及含其它引用的 TOML 反例保留。
- `test/js/platform-patches.test.js` / `test/js/patch-conflicts.test.js`：缺失平台目标的兼容语义和声明目标覆盖。原生 Ubuntu、Windows 按现有 CI 矩阵验证。
