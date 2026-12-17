import { checkbox } from "@inquirer/prompts";

/**
 * 1.0 交互式平台多选清单（严格对齐 `V1_SUPPORTED_PLATFORMS`：仅展示真实受支持的平台）。
 *
 * 为什么精简为 Claude Code + Codex 两项：
 * 1.0 已去上游并收敛为纯 Node.js 双一等公民平台，Codex 侧写入的 `.agents/skills/`
 * 可被 Cursor / Gemini CLI / GitHub Copilot 等遵循开放 Skill 目录约定的工具通用读取；
 * 不再在交互菜单中列出 0.6 遗留的 16 个不受支持平台，避免勾选后被静默忽略。
 */
export const INTERACTIVE_PLATFORMS = Object.freeze([
  Object.freeze({ name: "Claude Code（.claude/skills/ + .claude/settings.json）", value: "--claude", checked: true }),
  Object.freeze({
    name: "Codex（.agents/skills/ + .codex/hooks.json，同时兼容 Cursor / Gemini CLI / Copilot 等）",
    value: "--codex",
    checked: true,
  }),
]);

/**
 * 弹出平台多选菜单，返回选中的平台 flag 数组（`--claude` / `--codex`）。
 * 非 TTY（无法交互）时回退到默认 `["--codex", "--claude"]`。
 *
 * @returns {Promise<string[]>} 选中的平台参数数组
 */
export async function pickPlatforms() {
  if (!process.stdin.isTTY) return ["--codex", "--claude"];
  // 使用 @inquirer/prompts 的增量重绘内核，避免 WSL2 / ConPTY 下的整屏闪烁。
  const tools = await checkbox({
    message: "选择要配置的 AI 平台（空格勾选 / 回车确认，默认全选）：",
    choices: INTERACTIVE_PLATFORMS.map((p) => ({
      name: p.name,
      value: p.value,
      checked: !!p.checked,
    })),
    required: true,
    loop: false,
    pageSize: INTERACTIVE_PLATFORMS.length,
  });
  return tools;
}
