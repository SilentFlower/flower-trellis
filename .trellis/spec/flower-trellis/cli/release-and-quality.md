---
applies_to: [.github/workflows/**, scripts/**, test/js/**, src/cli.js, src/commands/**]
kind: sop
triggers: [发版, 发布, 发个版本, 新版本, release, publish, npm publish, beta, next, tag]
---

# 质量门禁、CLI 契约与发布流程

## CLI 输出与退出码契约

- 所有子命令的 `--help` / `-h` 分支必须位于联网、写盘、交互菜单与子进程启动之前，保证在无效目标目录下也能零写盘快速退出（退出码 `0`）。
- `--json` 模式必须输出单一可解析的稳定 JSON 到 `stdout`，不夹杂装饰性横幅或散乱日志；非致命告警进入结构化 `warnings` 或 `diagnostics`，致命失败返回明确非零退出码。
- `README.md` 中的 Plugin 命令示例受 `test/js/plugin-e2e-authoring.test.js` 强校验，变更命令面或安全表述时必须同步验证。

## 测试真实性与跨平台纪律

- 全量入口 `npm test` 依次执行：
  1. `scripts/run-js-tests.mjs`（自动注入 `FLOWER_NO_TELEMETRY=1`、`FLOWER_NO_AUTO_INSTALL_HC=1`，零外网依赖）；
  2. `scripts/check-v1-licenses.mjs`（MIT 与零上游/零 `node-pty` 门禁）；
  3. `scripts/check-v1-budget.mjs`（`workflow.md` ≤ 6 KB、14 个 `ftl-*` Skill ≤ 140 KB、4 类 Markdown 模板渲染守卫、模板零裸 `ft` 命令/旧 `ft-*` 名称防回退守卫、业务仓框架脚本目录 = 0 B）。
- 断言必须验证真实行为、退出码与磁盘状态，拒绝只验证 mock 被调用的自嗨测试；Windows 专属用例（`test/js/telemetry-windows.test.js`）不可引用已删除的 0.6 Python 资产。
- 本仓 `.trellis/spec/` 本身受 `test/js/m1-runtime.test.js` 的 `ftl spec lint --strict` 校验，任何改动不得引入死链、死路径或超预算膨胀。

## 发版 SOP（本地把关 + CI OIDC 发布）

核心模式：**本地决定发什么并经人工确认、推送 tag 后由 CI 机械发出去**。严禁手改版本号直接打 tag，严禁本地直接执行 `npm publish`（拿不到 OIDC provenance）。

### 三通道隔离约定
| 通道 | 版本号 / Tag | npm dist-tag | 影响范围与适用场景 |
| --- | --- | --- | --- |
| **`next`（独立隔离内测）** | `X.Y.Z-next.N` / `vX.Y.Z-next.N` | `--tag next` | **零影响现有 `latest` 正式版与 `beta` 用户**；在独立分支（如 `feat/v1.0`）发版，内测显式用 `npm i -g flower-trellis@next` 安装，同通道客户端可自动感知后续 `next` 版本 |
| **`beta`（预发布公测）** | `X.Y.Z-beta.N` / `vX.Y.Z-beta.N` | `--tag beta` | 推送给现有 `beta` 通道用户，不影响 `latest` 正式版 |
| **`latest`（全量正式版）** | `X.Y.Z` / `vX.Y.Z` | `--tag latest` | 从最近稳定标签聚合完整预发布周期发布；高于所有 `next`/`beta` 自动将尝鲜用户拉回稳定版 |

### 发版前人工把关硬门禁（不可跳过）
1. **必先运行同参数 `dry-run` 并展示预览**：
   - `next` 通道预览：`npm run release:dry -- --release-as 1.0.0-next.1`（后续递增可用 `--prerelease next`）；
   - `beta` 通道预览：`npm run release:dry -- --prerelease beta` 或 `--release-as X.Y.Z-beta.N`；
   - 稳定版预览：`npm run release:stable:dry`；
   - 将即将生成的**版本号**、**目标 dist-tag** 与**完整 CHANGELOG 段落**完整展示给用户审核。
2. **中文 CHANGELOG 审查门禁**：若预览中出现英文普通说明性条目（命令、文件名、包名、tag、环境变量等技术 token 除外），必须先修正为中文并重新 `dry-run` 展示确认。
3. **未获用户明确确认禁止落盘**：用户确认前，严禁修改 `package.json`、`package-lock.json`、`CHANGELOG.md`，严禁生成 release commit 或 tag。
4. **参数一致执行本地 release 并二次核对 diff**：
   - 获确认后，使用与 `dry-run` **完全相同的版本策略参数**运行 `npm run release -- ...` 或 `npm run release:stable`（`postchangelog` 自动调用 `scripts/write-release-notes-metadata.mjs` 写入 `package.json.flowerReleaseNotes`）；
   - 核对本地生成的 release commit diff 与 tag，再经用户确认执行 `git push --follow-tags origin <branch>` 触发 CI 发布。

### CI 与 OIDC 硬约束（踩坑禁区）
- `.github/workflows/ci.yml`：`gates` 在未执行 `npm ci` 前先跑 `check:licenses` 与 `check:budget`，保证 `release.yml` 免 `npm ci` 路径零外部依赖；随后不加 `--ignore-scripts` 跑 `npm ci`（实证零 `postinstall` 与零原生编译）与 `npm pack --dry-run`；`test` 矩阵覆盖 Ubuntu（Node 20/22）与 Windows（Node 22）（1.0 纯 Node 零原生编译，且 GitHub 托管 macOS arm64 runner 长期排队 15 分钟被取消，不再强卡 `macos-latest`）。
- `.github/workflows/release.yml`（推送 `v*` tag 触发，先复用 `ci.yml` 完整回归，全绿才 publish）：
  - **单 workflow 约束**：npm 每个包只能绑定 1 个 Trusted Publisher workflow（`SilentFlower/flower-trellis` + `release.yml`），`latest` / `beta` / `next` **必须共用 `release.yml`**，严禁另建 `release-next.yml` 或 `release-beta.yml`；不设 `NPM_TOKEN` / `NODE_AUTH_TOKEN`。
  - **严格前置校验**：`npm publish` 前 fail-closed 核验 `tag`（去 `v`）=== `package.json.version` === `package-lock.json.version` === `package.json.flowerReleaseNotes.version`，且 `scripts/extract-changelog.mjs` 抽出非空段落；未识别的其他 `-xxx` prerelease 必须 `exit 1` 阻断，防止误发 `latest`。
  - **工具链固定**：OIDC Trusted Publishing 要求 Node ≥ 22.14.0 且 npm ≥ 11.5.1；固定 `node-version: 22` + `npm@11.18.0`，不要追 `npm@latest` 新 major（防 provenance 依赖回归）。
- **发版结果核验**：npmjs 网页端有 CDN 缓存延迟，验证是否发布成功以实时查询 `npm view flower-trellis dist-tags` 为准。
