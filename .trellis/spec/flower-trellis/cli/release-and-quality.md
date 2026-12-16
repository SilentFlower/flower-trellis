---
applies_to: [.github/workflows/**, scripts/**, test/js/**, src/cli.js, src/commands/**]
kind: sop
triggers: [发版, 发布, 发个版本, 新版本, release, publish, npm publish, beta, tag]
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
  3. `scripts/check-v1-budget.mjs`（`workflow.md` ≤ 6 KB、14 个 `ft-*` Skill ≤ 140 KB、业务仓框架脚本目录 = 0 B）。
- 断言必须验证真实行为、退出码与磁盘状态，拒绝只验证 mock 被调用的自嗨测试；Windows 专属用例（`test/js/telemetry-windows.test.js`）不可引用已删除的 0.6 Python 资产。
- 本仓 `.trellis/spec/` 本身受 `test/js/m1-runtime.test.js` 的 `ft spec lint --strict` 校验，任何改动不得引入死链、死路径或超预算膨胀。

## CI 与发版前置一致门禁

- `.github/workflows/ci.yml`：
  - `gates` 任务在未执行 `npm ci` 前先跑 `check:licenses` 与 `check:budget`，保证 `release.yml` 免 `npm ci` 发包路径零外部依赖；随后不加 `--ignore-scripts` 执行 `npm ci`（实证零 `postinstall` 与零原生编译）与 `npm pack --dry-run`。
  - `test` 矩阵覆盖 Ubuntu（Node 20 / 22）、macOS（Node 22）与 Windows（Node 22）。
- `.github/workflows/release.yml`（推送 `v*` tag 触发，npm OIDC Trusted Publishing 自动签发 provenance）：
  - `npm publish` 之前强制 fail-closed 核验：`tag`（去 `v`）=== `package.json.version` === `package-lock.json.version` === `package.json.flowerReleaseNotes.version`，且 `scripts/extract-changelog.mjs` 能成功抽取非空版本段落。
  - 必须通过 `npm run release`（beta）或 `npm run release:stable`（正式版）统一定版并由 `scripts/write-release-notes-metadata.mjs` 写入 `flowerReleaseNotes`，禁止手改版本号直接打 tag。
