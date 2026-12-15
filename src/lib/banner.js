import figlet from "figlet";
import chalk from "chalk";

export { getDeveloper } from "./developer.js";

/**
 * 打印 flower-trellis 品牌头部 —— ASCII logo + 副标题 + 开发者身份,
 * 风格对齐 Trellis 页面。init 交互模式与 update 都会显示。
 *
 * @param {string|null} developer 开发者名(来自 -u/--user 或 git config)
 * @returns {void} 横幅输出完成后返回
 */
export function printBanner(developer) {
  let art;
  try {
    art = figlet.textSync("Flower", { font: "ANSI Shadow" });
  } catch {
    art = "flower-trellis";
  }
  console.log("\n" + chalk.hex("#ff6fb5")(art));
  console.log(
    chalk.gray("  轻量高杠杆、100% MIT 净室 AI 工程协作框架\n"),
  );
  if (developer) {
    console.log(
      `👤 ${chalk.magentaBright("Developer")}: ${chalk.bold(developer)}\n`,
    );
  }
}
