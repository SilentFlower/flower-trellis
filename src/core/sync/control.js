/**
 * Flower Trellis 1.0 极简项目级开关（`status` / `enable` / `disable`）。
 *
 * 核心不变量：
 * 1. `disable` 与 `enable` 全流程均由 `createUpdateSnapshot` + `extendUpdateSnapshot` 事务快照保护，
 *    中途异常立即原子回滚；
 * 2. `enable` 恢复前若目标位置已被用户新建不同内容：未传 `--force` 时拒绝覆盖，
 *    传 `--force` 时先将用户新建文件归档至 `.trellis/.legacy-preserved/` 再恢复；
 * 3. `drifted` 状态统一引导先 `enable`（或 `enable --force`）恢复后再停用，避免多事务备份合并状态机膨胀。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createUpdateSnapshot,
  disposeUpdateSnapshot,
  extendUpdateSnapshot,
  restoreUpdateSnapshot,
} from "../../lib/update-transaction.js";
import {
  assertOrdinaryProjectRoot,
  atomicWriteFile,
  computeRawSha256,
  hashFileBuffer,
  readTemplateHashes,
  resolveSafeProjectPath,
} from "./hash.js";
import { detectLegacyMigration } from "./engine.js";
import { planHostConfigStrip, planHostConfigSync } from "./host-config.js";
import { resolveV1Platforms } from "./managed-scopes.js";
import { renderV1Templates } from "./templates.js";

const CONTROL_STATE_REL = ".flower/ft-control.json";
const DETACHED_DIR_REL = ".flower/ft-detached";
const LEGACY_PRESERVED_ROOT = ".trellis/.legacy-preserved";

function isSkillPath(relPosix) {
  return relPosix.startsWith(".claude/skills/") || relPosix.startsWith(".agents/skills/");
}

function readControlState(realRoot) {
  const abs = resolveSafeProjectPath(realRoot, CONTROL_STATE_REL, { expectKind: "file" });
  return fs.existsSync(abs) ? JSON.parse(fs.readFileSync(abs, "utf8")) : null;
}

function resolveConflictArchivePath(realRoot, relPosix, buf) {
  const base = `${LEGACY_PRESERVED_ROOT}/${relPosix}`;
  const isUsable = (candidate) => {
    const abs = path.join(realRoot, ...candidate.split("/"));
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!stat) return true;
    return !stat.isSymbolicLink() && stat.isFile() && fs.readFileSync(abs).equals(buf);
  };
  if (isUsable(base)) return base;
  for (let i = 1; i <= 999; i += 1) {
    if (isUsable(`${base}.${i}`)) return `${base}.${i}`;
  }
  throw new Error(`归档路径冲突过多:${base}`);
}

function rollbackControlOrThrow(snapshot, label, error) {
  const recovery = restoreUpdateSnapshot(snapshot);
  if (recovery.ok) {
    disposeUpdateSnapshot(snapshot);
    throw error;
  }
  const compError = new Error(
    `${label}失败且回滚不完整:${error.message};未恢复 ${recovery.failedPaths.length} 个路径;快照:${recovery.manifestPath}`,
    { cause: error },
  );
  compError.code = "UPDATE_COMPENSATION_INCOMPLETE";
  compError.details = recovery;
  throw compError;
}

/**
 * 只读检查 1.0 项目开关状态（`enabled` / `disabled` / `drifted` / `not-initialized`）。
 *
 * @param {string} projectRoot 目标项目根目录
 * @returns {{status:"enabled"|"disabled"|"drifted"|"not-initialized",platforms:string[],driftedPaths:string[],restartRequired:boolean}} 状态快照
 */
export function inspectV1Control(projectRoot) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const state = readControlState(realRoot);
  if (!state) {
    if (fs.existsSync(resolveSafeProjectPath(realRoot, ".flower/trellis-control.json", { expectKind: "file" }))) {
      return {
        status: "disabled",
        platforms: resolveV1Platforms(realRoot),
        driftedPaths: [],
        restartRequired: true,
      };
    }
    const initialized = fs.existsSync(path.join(realRoot, ".trellis", ".version"));
    return {
      status: initialized ? "enabled" : "not-initialized",
      platforms: initialized ? resolveV1Platforms(realRoot) : [],
      driftedPaths: [],
      restartRequired: false,
    };
  }

  const drifted = [];
  for (const item of state.detachedFiles || []) {
    if (fs.existsSync(resolveSafeProjectPath(realRoot, item.path, { expectKind: "file" }))) {
      drifted.push(item.path);
    }
  }
  for (const hw of planHostConfigStrip(realRoot).writes) {
    drifted.push(hw.path);
  }
  const uniqueDrift = [...new Set(drifted)].sort((a, b) => a.localeCompare(b));
  return {
    status: uniqueDrift.length > 0 ? "drifted" : "disabled",
    platforms: state.platforms || [],
    driftedPaths: uniqueDrift,
    restartRequired: true,
  };
}

/**
 * 事务性停用 1.0 宿主入口与托管 Skill（中途异常自动原子回滚）。
 *
 * @param {string} projectRoot 目标项目根目录
 * @param {{dryRun?:boolean,force?:boolean,onStep?:(step:string,detail?:object)=>void}} [options] 停用选项
 * @returns {{status:"disabled"|"dry-run"|"unchanged",changed:string[],platforms:string[],warnings:string[]}} 停用结果
 */
export function disableV1Project(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const legacy = detectLegacyMigration(realRoot);
  if (legacy.isLegacy) {
    throw new Error(`检测到旧版项目（${legacy.fromVersion || "0.6.x"}），请先执行 update 迁移至 1.0 再使用 1.0 启停命令`);
  }
  const current = inspectV1Control(realRoot);
  const onStep = typeof options.onStep === "function" ? options.onStep : null;

  if (current.status === "not-initialized") throw new Error("目标项目尚未初始化 Flower Trellis");
  if (current.status === "disabled") {
    return { status: "unchanged", changed: [], platforms: current.platforms, warnings: [] };
  }
  if (current.status === "drifted") {
    throw new Error(`项目处于 drifted 状态（${current.driftedPaths.join(", ")}），请先执行 enable（或 enable --force）恢复后再停用`);
  }

  const hashes = readTemplateHashes(realRoot);
  const hostStrip = planHostConfigStrip(realRoot);
  const detachFiles = [];

  for (const rel of Object.keys(hashes).filter(isSkillPath).sort((a, b) => a.localeCompare(b))) {
    const abs = resolveSafeProjectPath(realRoot, rel, { expectKind: "file" });
    if (!fs.existsSync(abs)) continue;
    const buf = fs.readFileSync(abs);
    if (!options.force && hashFileBuffer(buf).hex !== hashes[rel]) {
      throw new Error(`托管 Skill 已被用户修改，拒绝停用（可用 --force 备份后停用）:${rel}`);
    }
    detachFiles.push({ path: rel, content: buf, hash: computeRawSha256(buf) });
  }

  const changed = [
    ...detachFiles.map((item) => item.path),
    ...hostStrip.writes.map((item) => item.path),
  ].sort((a, b) => a.localeCompare(b));

  if (options.dryRun) {
    return { status: "dry-run", changed, platforms: current.platforms, warnings: hostStrip.warnings };
  }

  const txId = crypto.randomBytes(8).toString("hex");
  const txDirRel = `${DETACHED_DIR_REL}/${txId}`;
  const snapshot = createUpdateSnapshot(realRoot);
  try {
    extendUpdateSnapshot(snapshot, [...new Set([...changed, CONTROL_STATE_REL, txDirRel])]);

    const detachedRecords = [];
    for (const item of detachFiles) {
      const backupRel = `${txDirRel}/${Buffer.from(item.path, "utf8").toString("base64url")}.bin`;
      atomicWriteFile(resolveSafeProjectPath(realRoot, backupRel, { ensureParents: true, expectKind: "file" }), item.content, 0o600);
      detachedRecords.push({ path: item.path, backupPath: backupRel, hash: item.hash });
    }
    for (const item of detachFiles) {
      onStep?.("before-disable-remove", { path: item.path });
      const abs = resolveSafeProjectPath(realRoot, item.path, { expectKind: "file" });
      if (fs.existsSync(abs)) fs.unlinkSync(abs);
    }
    for (const hw of hostStrip.writes) {
      onStep?.("before-disable-host", { path: hw.path });
      atomicWriteFile(resolveSafeProjectPath(realRoot, hw.path, { expectKind: "file" }), hw.content);
    }

    onStep?.("before-disable-state", { path: CONTROL_STATE_REL });
    atomicWriteFile(
      resolveSafeProjectPath(realRoot, CONTROL_STATE_REL, { ensureParents: true, expectKind: "file" }),
      `${JSON.stringify({
        schemaVersion: 1,
        status: "disabled",
        transactionId: txId,
        disabledAt: new Date().toISOString(),
        platforms: current.platforms,
        detachedFiles: detachedRecords,
      }, null, 2)}\n`,
      0o600,
    );
    disposeUpdateSnapshot(snapshot);
  } catch (error) {
    rollbackControlOrThrow(snapshot, "1.0 停用", error);
  }

  return { status: "disabled", changed, platforms: current.platforms, warnings: hostStrip.warnings };
}

/**
 * 事务性恢复被停用的 1.0 宿主入口与托管 Skill（冲突防覆盖 + 中途异常原子回滚）。
 *
 * @param {string} projectRoot 目标项目根目录
 * @param {{dryRun?:boolean,force?:boolean,templatesRoot?:string,onStep?:(step:string,detail?:object)=>void}} [options] 恢复选项
 * @returns {{status:"enabled"|"dry-run"|"unchanged",changed:string[],platforms:string[],warnings:string[]}} 恢复结果
 */
export function enableV1Project(projectRoot, options = {}) {
  const realRoot = assertOrdinaryProjectRoot(projectRoot);
  const legacy = detectLegacyMigration(realRoot);
  if (legacy.isLegacy) {
    throw new Error(`检测到旧版项目（${legacy.fromVersion || "0.6.x"}），请先执行 update 迁移至 1.0（或使用旧版 enable）`);
  }
  const onStep = typeof options.onStep === "function" ? options.onStep : null;
  const state = readControlState(realRoot);
  if (!state) {
    if (!fs.existsSync(path.join(realRoot, ".trellis", ".version"))) {
      throw new Error("目标项目尚未初始化 Flower Trellis");
    }
    return { status: "unchanged", changed: [], platforms: resolveV1Platforms(realRoot), warnings: [] };
  }

  const rendered = renderV1Templates({
    platforms: resolveV1Platforms(realRoot, state.platforms),
    templatesRoot: options.templatesRoot,
  });
  const hostPlan = planHostConfigSync(realRoot, {
    platforms: rendered.platforms,
    agentsBlock: rendered.agentsBlock,
    cleanLegacy: false,
  });

  const restores = [];
  const conflictArchives = [];
  const warnings = [...hostPlan.warnings];

  for (const entry of state.detachedFiles || []) {
    const backupAbs = resolveSafeProjectPath(realRoot, entry.backupPath, { expectKind: "file" });
    if (!fs.existsSync(backupAbs)) throw new Error(`恢复备份材料缺失:${entry.backupPath}`);
    const content = fs.readFileSync(backupAbs);
    if (computeRawSha256(content) !== entry.hash) throw new Error(`恢复备份材料摘要不匹配:${entry.backupPath}`);

    const targetAbs = resolveSafeProjectPath(realRoot, entry.path, { expectKind: "file" });
    if (fs.existsSync(targetAbs)) {
      const existingBuf = fs.readFileSync(targetAbs);
      if (!existingBuf.equals(content)) {
        if (!options.force) {
          throw new Error(`恢复目标在停用期间已被用户修改或新建（可用 --force 归档后恢复）:${entry.path}`);
        }
        const archiveTo = resolveConflictArchivePath(realRoot, entry.path, existingBuf);
        conflictArchives.push({ from: entry.path, to: archiveTo, content: existingBuf });
        warnings.push(`恢复冲突文件已归档保留:${archiveTo}`);
      }
    }
    restores.push({ path: entry.path, content });
  }

  const changed = [
    ...restores.map((item) => item.path),
    ...hostPlan.writes.map((item) => item.path),
  ].sort((a, b) => a.localeCompare(b));

  if (options.dryRun) {
    return { status: "dry-run", changed, platforms: rendered.platforms, warnings };
  }

  const txDirRel = `${DETACHED_DIR_REL}/${state.transactionId}`;
  const snapshot = createUpdateSnapshot(realRoot);
  try {
    extendUpdateSnapshot(snapshot, [
      ...new Set([
        ...changed,
        ...conflictArchives.map((item) => item.to),
        ...(conflictArchives.length > 0 ? [LEGACY_PRESERVED_ROOT] : []),
        CONTROL_STATE_REL,
        txDirRel,
      ]),
    ]);

    for (const item of conflictArchives) {
      atomicWriteFile(resolveSafeProjectPath(realRoot, item.to, { ensureParents: true, expectKind: "file" }), item.content, 0o644);
    }
    for (const item of restores) {
      onStep?.("before-enable-restore", { path: item.path });
      atomicWriteFile(resolveSafeProjectPath(realRoot, item.path, { ensureParents: true, expectKind: "file" }), item.content, 0o644);
    }
    for (const hw of hostPlan.writes) {
      onStep?.("before-enable-host", { path: hw.path });
      atomicWriteFile(resolveSafeProjectPath(realRoot, hw.path, { ensureParents: true, expectKind: "file" }), hw.content);
    }

    onStep?.("before-enable-cleanup", { path: CONTROL_STATE_REL });
    const controlAbs = resolveSafeProjectPath(realRoot, CONTROL_STATE_REL, { expectKind: "file" });
    if (fs.existsSync(controlAbs)) fs.unlinkSync(controlAbs);
    const txDirAbs = resolveSafeProjectPath(realRoot, txDirRel, { expectKind: "directory" });
    if (fs.existsSync(txDirAbs)) fs.rmSync(txDirAbs, { recursive: true, force: true });

    disposeUpdateSnapshot(snapshot);
  } catch (error) {
    rollbackControlOrThrow(snapshot, "1.0 恢复", error);
  }

  return { status: "enabled", changed, platforms: rendered.platforms, warnings };
}
