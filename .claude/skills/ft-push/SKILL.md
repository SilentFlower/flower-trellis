---
name: ft-push
description: "按精确文件范围执行本地 git commit（并在用户明确要求时安全推送远程），严格隔离脏工作区、核查特殊 Git 状态与敏感文件，绝不误提无关改动或绕过校验。兼容旧触发词 trellis-push（承接 0.6.14 首次升级提示）。触发：提交代码、commit、push、推送、ft-push、trellis-push。"
---

# `ft-push` — 精确范围提交与安全推送

按确认的精确文件范围提交代码，既能在脏工作区安全隔离无关改动，又能拦住误推送、误提交密钥与破坏性 Git 操作。

---

## 硬性安全边界（不可违反）

1. **默认只做本地 `commit`，绝不擅自 `git push`**：只有用户明确要求推送（如“提交并推送”“push”）时才执行 `git push`；严禁对 `main` / `master` 等受保护分支执行 `push --force` 或自动改写已推送历史。
2. **严禁盲目 `git add -A` / `git add .`**：工作区完全允许存在其他任务或用户未提交的 dirty/staged 文件；必须按精确文件路径 `git add -- <exact-files...>`，保留全部无关改动不动。
3. **禁止跳过校验与提交敏感/临时资产**：严禁 `--no-verify` 绕过 Git hooks；严禁把 `.env`、私钥、凭据、调试日志、`.trellis/.runtime/` 或意外生成的 `__pycache__` 提进仓库。
4. **未确认前不执行 Git 写入**：除非用户在同一轮指令中已明确授权直接提交/推送（如“直接提交并推送本次改动”），否则先展示提交计划（精确文件清单 + 保留的无关 dirty + 验证现状 + commit message），获确认后再执行。

---

## 执行步骤

### Step 1：发现仓库边界与只读预检
1. 确定本次改动涉及的 Git 仓库根（父仓根，以及 `.trellis/config.yaml` 中声明的独立 Git / `submodule` 类型 package、`.gitmodules` 子模块或用户指定的子仓，同一 Git root 去重）。
2. 在每个候选仓库运行只读检查：
   ```bash
   git status --short --untracked-files=all
   git branch --show-current
   git diff --stat
   git diff --cached --stat
   ```
3. 检查是否存在**特殊 Git 状态**（任一命中必须先处理或告知用户，不可盲提交）：
   - **冲突未清**（`git ls-files -u` 非空）或正在 `rebase` / `cherry-pick` / `revert` 中 → 立即停止，交用户处理；
   - **游离 HEAD（detached HEAD）** → 停止推送，确认目标分支；
   - **已有就绪的 merge（存在 `.git/MERGE_HEAD` 且无冲突）** → 注意 merge commit 会提交整个索引且不能带 pathspec，必须确认全部 staged 文件均属于本次计划范围、无无关预暂存文件，再执行无 pathspec 的 `git commit`。
4. **多仓 / Git Submodule 依赖排序**：若本次改动同时涉及子仓与父仓，在同一份提交计划中按依赖顺序排定执行链：**先子仓 →（如需要，执行受版本控制的本地确定性生成命令，如同步快照/索引）→ 后父仓（含 submodule 指针更新或 `.trellis/spec/`）**，一次展示完整顺序与各仓精确文件清单并一次确认，绝不在计划外静默运行生成脚本。

### Step 2：划定精确文件范围与敏感项扫描
把工作区全部变动分为三类，逐项核对：
- **本次计划提交（`planned`）**：确实属于当前任务/改动意图的精确文件路径；
- **原样保留（`retained`）**：用户或并行任务留下的无关 dirty / untracked 文件（绝不纳入暂存区）；
- **需拦截/清理项**：疑似 `.env`、token/密钥、临时调试文件、意外产物（发现立即提示，绝不静默提交）。

同时如实记录当前**验证现状**（已实际运行的单测/构建/红队结论；未跑的标明“未运行”，绝不伪造通过）。若改动明显涉及逻辑且完全未跑过测试，先提醒或补跑对应测试。

### Step 3：展示提交计划（如尚未获明确直接授权）
```markdown
## 提交计划（<分支名>）

- **动作**：仅本地 commit（/ commit + push 到 origin/<branch>）
- **计划提交文件（N 项）**：
  - `path/to/file-a`（新增/修改/删除）
  - ...
- **保留不动的工作区改动**：<路径列表，或“无”>
- **验证现状**：<真实命令与通过结果，或注明未跑项>
- **Commit Message**：
  `<type>(<scope>): <简明说明 Why 而非堆砌文件名>`
```

### Step 4：执行前复核、精确暂存、提交与可选推送
0. **执行前二次状态复核**（尤其多仓衔接或存在并行窗口时）：按序执行每个仓库前，复核当前分支、`HEAD`、计划文件与计划外 `staged` 集合未偏离已确认计划；若多仓计划包含本地生成命令，前置仓完成后运行该命令并立即重验后续仓预计文件与 dirty/retained 基线，出现计划外改动立即停手重新规划。
1. **当工作区无无关预暂存文件时**：
   ```bash
   git add -- <exact-existing-or-modified-files>
   git rm --cached / git add -u -- <exact-deleted-files>   # 仅涉及删除时
   git diff --cached --stat
   git commit -m "<message>"
   ```
2. **当索引中已存在需保留的无关 staged 文件时**：使用隔离路径提交，避免吞掉别人的暂存区：
   ```bash
   git commit --only -m "<message>" -- <exact-tracked-planned-files>
   ```
   （若同时包含新建未追踪文件，须先向用户说明现有预暂存冲突，避免破坏他人索引）。
3. **验证本地提交结果**：运行 `git show --stat --oneline HEAD` 与 `git status --short`，确认提交文件集合与计划 100% 一致，且原有计划外 `staged` 文件保持原状。
4. **可选推送（仅在用户明确要求时）**：
   - 新分支首次推送：`git push -u origin <branch>`；
   - 已有上游追踪分支：`git push origin <branch>`；
   - 遇到远端拒绝（non-fast-forward / 分支保护 / 鉴权失败）时**立即停止并如实报错**，绝不自动 `rebase` 或 `--force`；
   - **多仓失败止损**：多仓有序执行中任一前置仓提交、生成或推送失败，**立即停止后续仓库**，保留已成功状态并如实汇报恢复位置。

---

## 反模式（必须避免）
- ❌ 未经明确要求顺手执行 `git push`；
- ❌ 嫌麻烦执行 `git add -A` 把旁人的修改、本地配置或临时脚本一并提交；
- ❌ 使用 `git commit --amend` 或 `git push --force` 掩盖错误；
- ❌ 在 commit message 中只写 `update files` 而不写清楚改动的意图与影响。
