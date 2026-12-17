---
applies_to: [package.json, bin/**, templates/**, scripts/**]
---

# 1.0 架构底线与硬预算

## 不可突破的工程红线

以下红线已全部下沉为自动化门禁（`scripts/check-v1-licenses.mjs` 与 `scripts/check-v1-budget.mjs`），任何 PR 均不得绕过：

1. **100% MIT 净室与零上游**：`package.json`、`package-lock.json` 与全部 `bin/`、`src/` 源码严禁引入 `@mindfoldhq/*` 或任何 `AGPL` 传递依赖。
2. **零原生编译与零 `postinstall`**：严禁引入 `node-pty` 等原生 C++ 编译包；严禁在 `package.json` 添加 `postinstall` 脚本。
3. **不抢占全局 `trellis` / `tl`，跨平台统一使用 `ftl`**：`package.json` 的 `bin` 仅允许声明 `flower-trellis`、`ftl`、`ft`（其中 `ft` 仅为旧版/Bash 兼容别名，**所有宿主 Hook、模板、Skill 与文档严禁使用裸 `ft` 命令**，因为 Windows PowerShell 内置 `ft` → `Format-Table` 别名会拦截外部可执行文件）；严禁声明 `trellis` / `tl`（防老用户残留 `@mindfoldhq/trellis` 导致 `EEXIST`）。
4. **核心零 Python 依赖与业务仓零脚本**：宿主 Hook、任务管理、Spec 体检、红队与自动循环全部由纯 Node.js CLI 承接；渲染到业务仓 `.trellis/` 下的 `scripts/` 目录必须恒为 `0 B`（可选插件 `flower/java-maven` 的辅助脚本投影到 `.flower/content/`，绝不写入框架脚本目录）。
5. **Node.js 最低版本**：`package.json` 声明 `engines.node >= 20.17.0`（对齐 `@inquirer/prompts` 真实依赖下限）；高频入口 `ftl hook` 必须继续避开 `@inquirer/prompts` 以保持毫秒级冷启动。

## 模板与 Skill 体积预算

- `templates/workflow.md`：严格 **≤ 6 KB**（三尺度按需分层 + 动前 3~5 行意图预告，永不复辟伪状态机、每轮面包屑与倒计时确认）。
- `templates/skills/`：严格维持 **14 个 `ftl-*` 核心 Skill**，总字节数 **≤ 140 KB**；`templates/skills/ftl-push/SKILL.md` 的 `description` 必须保留 `trellis-push` 触发词以承接 `0.6.14` 首次 `self-update` 提示。
- 语言专属或垂直场景工具一律走主仓内置可选插件（`src/builtin-plugins/`）或外部 Plugin，默认零灌入核心模板。

## 为什么不再保留双仓同步

`1.0` 已彻底移除外部 `skill-garden` 子模块与快照生成脚本；`templates/` 与 `src/builtin-plugins/` 本仓即唯一真相源，避免双仓双推与补丁冲突漂移。
