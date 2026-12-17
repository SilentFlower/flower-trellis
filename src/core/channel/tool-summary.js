/**
 * 工具动作单行摘要格式化器（供 `ftl red-team` 与 `ftl loop red-team` 进度流共用，零额外依赖）。
 */
import path from "node:path";

function truncateLine(text, maxLen) {
  if (!text || text.length <= maxLen) return text || "";
  if (maxLen <= 1) return "…";
  return `${text.slice(0, maxLen - 1)}…`;
}

function shortenPathInProject(raw, projectRoot) {
  if (!raw || !projectRoot) return raw || "";
  const normRoot = projectRoot.replace(/\/+$/, "");
  if (raw === normRoot) return ".";
  if (raw.startsWith(`${normRoot}/`) || raw.startsWith(`${normRoot}${path.sep}`)) {
    return raw.slice(normRoot.length + 1);
  }
  return raw;
}

function stripShellWrapper(raw) {
  let s = String(raw || "").trim();
  const match = s.match(/^(?:\/usr\/bin\/|\/bin\/)?(?:bash|sh|zsh)\s+-(?:l?c|c)\s+([\s\S]+)$/);
  if (!match) return s;
  s = match[1].trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith("\"") && s.endsWith("\""))) {
    s = s.slice(1, -1);
  }
  return s.trim();
}

/**
 * 将工具调用清洗为紧凑、可读的单行摘要。
 *
 * @param {string} tool 工具原始名称
 * @param {string} [detail] 工具原始参数/命令详情
 * @param {{projectRoot?:string,maxLen?:number,verbose?:boolean}} [options] 渲染选项
 * @returns {{label:string,icon:string,summary:string,extraLines:number}} 归一化摘要
 */
export function summarizeToolAction(tool, detail = "", options = {}) {
  const rawTool = String(tool || "tool");
  const maxLen = options.maxLen ?? 76;
  const verbose = Boolean(options.verbose);

  if (rawTool === "command_execution" || rawTool === "Bash") {
    const cleaned = stripShellWrapper(detail);
    if (verbose) {
      return { label: "shell", icon: "⚙", summary: cleaned, extraLines: 0 };
    }
    const lines = cleaned
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const first = (lines[0] || "").replace(/\s+/g, " ");
    const extraLines = Math.max(0, lines.length - 1);
    const suffix = extraLines > 0 ? ` (+${extraLines} lines)` : "";
    const budget = Math.max(20, maxLen - suffix.length);
    return {
      label: "shell",
      icon: "⚙",
      summary: `${truncateLine(first, budget)}${suffix}`,
      extraLines,
    };
  }

  const iconMap = {
    Read: "📖",
    Glob: "🔍",
    Grep: "🔎",
    LS: "📂",
    Edit: "✏",
    Write: "📝",
  };
  const icon = iconMap[rawTool] || "🔧";
  const pathTools = new Set(["Read", "LS", "Edit", "Write", "Grep", "Glob"]);
  const compactDetail = pathTools.has(rawTool)
    ? shortenPathInProject(String(detail || "").trim(), options.projectRoot)
    : String(detail || "").trim().replace(/\s+/g, " ");
  return {
    label: rawTool,
    icon,
    summary: verbose ? compactDetail : truncateLine(compactDetail, maxLen),
    extraLines: 0,
  };
}
