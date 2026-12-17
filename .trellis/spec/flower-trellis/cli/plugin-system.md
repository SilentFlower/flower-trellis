---
applies_to: [src/plugin/**, src/builtin-plugins/**, src/commands/plugin.js, src/commands/skill.js]
---

# 可选插件运行时不变量

## 内置插件与内容投影

- 主仓内置可选插件位于 `src/builtin-plugins/`（`java-maven`、`common-skills`、`flower-plugin-author`），默认零灌入核心模板。
- `src/plugin/install/content-projector.js` 将 Skill 投影到各平台共享物理根（`.claude/skills/<name>`、`.agents/skills/<name>`），其余被动内容（`scripts` / `specs` / `assets`）投影到 `.flower/content/<owner>/<kind>/<name>`。因此 `flower/java-maven` 的脚本路径必须是 `.flower/content/flower/java-maven/scripts/maven_verify.py`，绝不可回退到 0.6 旧框架脚本目录。
- 内置插件目录严禁留存 Python 字节码缓存（`__pycache__` / `*.pyc`），测试调用 Python 脚本必须传 `-B` 并设 `PYTHONDONTWRITEBYTECODE=1`，防止改变 canonical tree 摘要导致重放漂移。

## 依赖解析、lock-first 与 `refreshBuiltins`

- 外部第三方插件（GitHub / GitLab / 本地来源）严格执行 **lock-first**（`.flower/plugin-lock.json` 锁定版本、来源与 SHA-256 树摘要），未显式 `plugin update` 时摘要漂移触发 `PLUGIN_TARGET_DRIFT`。
- `ftl plugin add flower/<name>` 默认写入兼容范围 `^<version>`（除非用户显式指定 `--version`）。
- `ftl update` 内部调用 `replay({ refreshBuiltins: true })`：
  - 允许直接声明与 `lock.plugins` 中可达的 `builtin` 随包插件平滑刷新到当前 CLI 自带版本；
  - 仅对早期 CLI 写入的精确版本锁（`semver.valid()`）自动放宽，**绝不覆写用户显式指定的 SemVer 范围（如 `<=1.0.0`）**；
  - 外部插件继续严格保持 lock-first。
- `src/commands/update.js` 必须捕获 `plugin replay --json` 结构化结果：普通外部来源离线/未认证允许输出非阻断告警，但遇到 `PLUGIN_TRANSACTION_REPAIR_REQUIRED` 必须保留恢复证据路径并置非零退出码，绝不可报告升级成功。

## 能力策略、外部格式与补丁边界

- `system` 级能力仅接受进程内可信内置来源（`src/plugin/capabilities/builtin-trust.js`），序列化数据无法伪造；外部 `integration` 能力只允许声明式 `insert` 到 `.trellis/workflow.md` 或 `.trellis/spec/**/*.md`，且真实写入前必须经交互确认或匹配冻结批准摘要。
- 外部仓库格式适配器（`src/plugin/formats/`）自动识别 Flower、Codex、Claude Code 与 Skill-only 仓库；对第三方仓库中的 hooks、agents、MCP 只展示兼容性诊断，**绝不执行**。
- 独立 `ftl plugin add` 只安装目标插件并落盘 `.flower/plugin-lock.json`，绝不隐式安装旧 `skill-garden` 或覆盖核心骨架。
- 任何 GitLab/GitHub 凭据与错误诊断输出必须经过脱敏清理，严禁明文落盘或写入 `stdout` / 遥测。
