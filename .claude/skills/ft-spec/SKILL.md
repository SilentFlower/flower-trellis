---
name: ft-spec
description: "发现、读取、初始化、精炼更新或瘦身清理 `.trellis/spec/` 活规范与 SOP（配合 `ft spec find` 按意图/文件路径路由及 `ft spec lint` 巡检死路径/超预算/目录树味，遵循先下沉程序再原地覆盖禁追加原则）。触发：看规范、查 spec、找 SOP、发版规范、更新规范、更新 spec、初始化规范、清理 spec、prune spec、spec find、spec lint。"
---

# `ft-spec` — 活规范发现、读取、精炼更新与防腐瘦身

`.trellis/spec/` 只存放**无法直接从代码一眼看出、且无法通过单测/Linter 机械约束的高价值工程不变量与专项 SOP**（架构边界、状态所有权、跨层协议、发版/迁移/排障流程、已踩过的 Why-Not 禁区）。

## 四大模式

### 1. 发现与读取规范（开发或执行 SOP 前）
1. **优先运行 `ft spec find` 精准路由**（特别适用于发版、迁移、部署、排障等跨目录专项 SOP 或多包大仓）：
   ```bash
   ft spec find "<动作或领域关键词>"
   ft spec find --files src/path/to/file.js
   ```
   按返回的 `load_strategy` 执行：`full` 读全文，`sections` 仅按给定行号区间读取命中章节，`outline` 先看标题再按需展开；无命中时不要盲目把整个 `.trellis/spec/` 灌入上下文。
2. 若已明确所在分层，也可直接读 `.trellis/spec/<layer>/index.md` 及目标子文档。
3. 若发现规范与真实代码明显冲突，以真实代码为准并在完成改动后同步修正规范。

### 2. 初始化规范（新项目）
1. 仅按当前项目真实存在的分层创建最小索引（如 `backend/index.md`、`frontend/index.md`、`guides/index.md`），并在 `index.md` 表格/列表里为每篇子文档写清中文/英文用途摘要（`ft spec find` 会自动采集索引描述）。多仓 / Monorepo 项目在 `.trellis/config.yaml` 声明 `packages` 后，`.trellis/spec/<pkg>/` 内的代码路径与 `applies_to` 支持相对对应包根目录，由 `ft spec lint` 与 `ft spec find` 自动解析。
2. 每份文件顶部可选标注适用范围与 SOP 触发词（专项流程如发版、热修、排障强烈建议补充 `triggers`）：
   ```yaml
   ---
   applies_to: [src/api/**]
   kind: sop            # 可选：sop / spec / guide
   triggers: [发版, 发布, release]  # 可选：命中即高置信度召回
   ---
   ```
3. **严禁写入**：静态 ASCII 目录树（`├──`/`└──`）、源码行号引用（`:120-145`）、纯格式/命名等可交由 ESLint/Ruff/Checkstyle 检查的机械规则。

### 3. 自主评估与精炼更新（先判定三态 → 再下沉程序 → 原地覆盖禁追加）

开发与检查收尾时，AI 依据**真实 diff、测试结果与现有规范**自主判定以下三态，不再机械反问“要不要更新 spec？”：
- **`no-op`**（常态）：未引入新的跨模块不变量、接口/状态契约或专项 SOP，现有规范已覆盖，或仅是一次性局部实现/文案微改 → **静默跳过**，严禁为了交差硬写空泛原则；
- **`written`**：代码/测试确立了新的跨模块不变量、安全边界或专项 SOP，且归属目标文档唯一明确 → 按下方步骤仅修改 `.trellis/spec/**` 最小受影响段落，并一并纳入提交；
- **`needs-review`**：规范归属不明、业务语义仍有歧义或与现有规范冲突且代码无法唯一裁决 → 停止写入，仅向用户提 **1 个精准问题** 拍板。

执行 `written` 时的硬步骤：
1. **先跑体检**：执行 `ft spec lint` 查清当前死路径、断链、超预算与腐烂味。
2. **先下沉到程序**：每条拟沉淀的新规则先问自己——*“能不能写成项目单测、架构守卫测试或 Linter 规则？”* 能写进程序的，**先写进项目测试/Linter**，绝不把机械检查条款堆进 Markdown。
3. **原地覆盖，禁止尾部追加**：改写对应段落并删掉已被覆盖或已下沉的旧段落；单文件严格控制在 **≤200 行 / 10 KB**（红线 400 行 / 20 KB）。
4. **复核门禁**：更新后再跑一次 `ft spec lint`，确认零新增 `error`。

### 4. `prune` 瘦身清理模式
当 `SessionStart` / `ft update` 提示活规范存在错误或警告（如“待清理”或“Spec 体检提示”），或 `ft spec lint` 出现超预算、死路径与大面积过时文档时（无需等人工记着手动触发）：
1. 删除已下线模块的规范、静态目录树与重复背景叙述；
2. 将零散同类碎文档合并为按主题归档的精炼条目；
3. 历史参考若需保留则移至 `.trellis/spec/archive/`（`ft spec lint` 自动跳过 `archive/`）。
