---
name: ft-push
description: "按精确文件范围执行本地 git commit（并在用户明确要求时推送远程），绝不误提无关脏文件或绕过校验。兼容旧触发词 trellis-push（承接 0.6.14 首次升级提示）。触发：提交代码、commit、push、推送、ft-push、trellis-push。"
---

# `ft-push` — 精确范围提交与安全推送

## 硬性安全边界
1. **默认只做本地 `commit`，绝不擅自 `git push`**：仅当用户明确要求推送（如“提交并推送”/“push”）时才执行 `git push`；严禁 `push --force` 到受保护主分支。
2. **严禁盲目 `git add -A` / `git add .` 吞掉无关脏文件**：必须先 `git status -s` 分清本轮改动与工作区既有无关改动，按精确文件路径 `git add <files...>`。
3. **严禁 `--no-verify` 跳过钩子**，严禁把 `.env`、私钥、临时日志或 `.trellis/.runtime/` 提进仓库。

## 执行步骤
1. 检查 `git status -s` 与 `git diff --cached --stat`，确认全部待暂存文件均属于本次意图范围。
2. 确认相关单测/检查已通过（若未跑且有明显风险，先补跑对应测试）。
3. 编写清晰的 Conventional Commits 提交信息（说明 Why 而非堆砌文件名），执行 `git commit`。
4. 仅在用户明确要求时执行 `git push`（首次新分支使用 `git push -u origin <branch>`），回报最终 commit hash 与分支状态。
