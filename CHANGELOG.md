# Changelog

本项目所有重要变更都会记录在此文件。

版本号遵循 [SemVer](https://semver.org/lang/zh-CN/);提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/) 规范。

## [1.0.2](https://github.com/SilentFlower/flower-trellis/compare/v1.0.1...v1.0.2) (2027-01-02)


### ✨ 新功能 Features

* **loop,task,hook,templates:** 单任务随提即归档并收口任务默认自动归档闭环 ([b6770f9](https://github.com/SilentFlower/flower-trellis/commit/b6770f93dd11f7a3a9deaee1aa91752230b46894))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.1 ([a4c4da0](https://github.com/SilentFlower/flower-trellis/commit/a4c4da0980b67913605ba0b9d635ce3ddd97141b))

## [1.0.1](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0...v1.0.1) (2026-12-31)


### 🐛 修复 Bug Fixes

* **hook:** SessionStart(compact) 分流注入压缩续跑提示，对冲宿主 Do NOT re-execute 且不打断 ftl loop ([09ed200](https://github.com/SilentFlower/flower-trellis/commit/09ed200fdf70656fd78988de70c1280b150f0381))
* **templates,cli:** 优化 ftl-spec prune 零卡点三分流并防止机械拆分刷红线 ([8486192](https://github.com/SilentFlower/flower-trellis/commit/8486192fe3a8122416cbe54a876f7e71d48e52e4))
* **templates:** ftl-push 未展示计划就提交时，推送后必须补列实际提交清单 ([2705aa7](https://github.com/SilentFlower/flower-trellis/commit/2705aa745740c040eea96c37bb3db5973915d1e0))
* **templates:** 补齐 ftl-push 任务归档闭环，防止已收尾任务以 in_progress 入库 ([ce2d200](https://github.com/SilentFlower/flower-trellis/commit/ce2d200c73afd8651791223dbed4b72b598edd45))
* **test,release:** 跨通道版本测试改按当前版本推导，解除升版后的发布阻塞 ([ce3817c](https://github.com/SilentFlower/flower-trellis/commit/ce3817c98715c1db91dafaa28f3ce654a87244d6))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0 ([c504c72](https://github.com/SilentFlower/flower-trellis/commit/c504c72ad3d491a278d705bd99a9b91dc9430210))
* **trellis:** 同步本仓框架版本至 1.0.1-beta.1 ([87737f2](https://github.com/SilentFlower/flower-trellis/commit/87737f2901f24448f530bbadf558dbfadce58a71))

## [1.0.1-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v1.0.1-beta.0...v1.0.1-beta.1) (2026-12-27)


### 🐛 修复 Bug Fixes

* **test,release:** 跨通道版本测试改按当前版本推导，解除升版后的发布阻塞 ([ce3817c](https://github.com/SilentFlower/flower-trellis/commit/ce3817c98715c1db91dafaa28f3ce654a87244d6))

## [1.0.1-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0...v1.0.1-beta.0) (2026-12-27)


### 🐛 修复 Bug Fixes

* **templates,cli:** 优化 ftl-spec prune 零卡点三分流并防止机械拆分刷红线 ([8486192](https://github.com/SilentFlower/flower-trellis/commit/8486192fe3a8122416cbe54a876f7e71d48e52e4))
* **templates:** ftl-push 未展示计划就提交时，推送后必须补列实际提交清单 ([2705aa7](https://github.com/SilentFlower/flower-trellis/commit/2705aa745740c040eea96c37bb3db5973915d1e0))
* **templates:** 补齐 ftl-push 任务归档闭环，防止已收尾任务以 in_progress 入库 ([ce2d200](https://github.com/SilentFlower/flower-trellis/commit/ce2d200c73afd8651791223dbed4b72b598edd45))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0 ([c504c72](https://github.com/SilentFlower/flower-trellis/commit/c504c72ad3d491a278d705bd99a9b91dc9430210))

## [1.0.0](https://github.com/SilentFlower/flower-trellis/compare/v0.6.14...v1.0.0) (2026-12-25)


### ✨ 新功能 Features

* **channel:** 为 init/update 与首次 channel/red-team 启用 herdr-core (hc) 默认自动安装 ([aaa7146](https://github.com/SilentFlower/flower-trellis/commit/aaa71468818e690c8c794cf07e94b7ee07cf5875))
* **loop,red-team,templates:** 接入 ftl loop 异步红队观测流，收口门禁二分与单任务无卡点联动 ([71a85a4](https://github.com/SilentFlower/flower-trellis/commit/71a85a4a12961a5702537d813f3b5b40895d4181))
* **loop:** 细分红队未复核/异常状态并在循环终态清单显式透出风险 ([9d5f540](https://github.com/SilentFlower/flower-trellis/commit/9d5f54028a1436c4d4f00a89a342b01d026834ae))
* **m0:** 冻结 0.6.14 迁移基线、离线回归 fixture 与模块处置清单 ([dcf9c2d](https://github.com/SilentFlower/flower-trellis/commit/dcf9c2d5c2541ea2ec9e731b805e5af59b1aa07c))
* **m1:** 落地 1.0 同步迁移引擎、Core 3 运行时底座与上游 dist 解耦 ([86ee25f](https://github.com/SilentFlower/flower-trellis/commit/86ee25f84756726b16aa1813e4cc7e0343b40762))
* **m2a:** 支持默认原版 TUI 红队闭环、原窗口分屏与新窗口降级及观察台渲染升级 ([9f1a4f2](https://github.com/SilentFlower/flower-trellis/commit/9f1a4f269e2f568040d5307003340b6196a6fbb5))
* **m2a:** 落地 1.0 去上游主干、净室 channel/red-team/mem 与 14 核心 Skill ([8651d8a](https://github.com/SilentFlower/flower-trellis/commit/8651d8a7713f73d6fc8141063c88beeb489cd171))
* **m2b:** 落地极简原生 ft loop 任务状态机引擎 (1.0.0-alpha.2) ([b153966](https://github.com/SilentFlower/flower-trellis/commit/b15396698c26dd1c7f5976d93419ec2ba7022b65))
* **m3:** 完成 java-maven 插件收口、跨版本重放与 1.0.0-beta.1 升级加固 ([2396027](https://github.com/SilentFlower/flower-trellis/commit/23960279ea6809f737cc321cd99470dff714d3b4))
* **mem,task,skills,budget:** 补齐流式压缩会话检索阅读、任务切换清理与模板渲染守卫 ([4a42d57](https://github.com/SilentFlower/flower-trellis/commit/4a42d5716ca4b1c185af5c8bd1a589ca8c8780f2))
* **multirepo,hook,sync,templates:** 补齐 0.6 遗珠体验与仓库清单多仓全链路兼容 ([18c5f23](https://github.com/SilentFlower/flower-trellis/commit/18c5f2371ad808b09e7b4b7cdb3120d274f3ad34))
* **multirepo,templates:** 补齐多仓包路径感知与子模块只读指纹，精炼收尾复用与自主 Spec 评估 ([542be2f](https://github.com/SilentFlower/flower-trellis/commit/542be2f0d964988e9355307faa1190260f27e857))
* **red-team,channel:** 消除 Codex 只读 TUI 弹窗、放宽默认静默超时至 300s 并补齐三端 --split 分屏围观 ([50be7e5](https://github.com/SilentFlower/flower-trellis/commit/50be7e54d7f561b24fda8ff945bd90ef8834f288))
* **red-team,loop:** 新增 list/ls/help 只读作业查询并拦截未知子命令落穿误起审查 ([2c728ec](https://github.com/SilentFlower/flower-trellis/commit/2c728ecb91c80bf49b90454cb717912c167ba8de))
* **red-team:** 将默认传输模式切换为 headless 静默后台运行并支持按需打开 TUI ([dab8a4f](https://github.com/SilentFlower/flower-trellis/commit/dab8a4f97180718fa9b32d8db859baae8a883b49))
* **red-team:** 支持项目级异构模型与思考强度配置并修复跨 Provider 串台 ([a3b132f](https://github.com/SilentFlower/flower-trellis/commit/a3b132fa12e59b21cf1252a19a287aaed6e85b14))
* **red-team:** 新增异步观测通信与自愈降级，补齐目录信任预检与 TUI 阻塞屏极速识别 ([1bf171a](https://github.com/SilentFlower/flower-trellis/commit/1bf171a86638a89d661df571df65bfc16f4d066b))
* **release,spec,templates:** 新增 next 隔离发布通道、补回发版预览门禁与 ft-spec 通用无损瘦身原则 ([ab130a9](https://github.com/SilentFlower/flower-trellis/commit/ab130a9885b144030e9907c588e211ce405ef5a7))
* **runtime,templates,sync:** 补回 Plan Mode 禁令、SessionStart 中文直注工作流、ft-plan 更名 ft-prd 并支持 1.0 模板退场 ([e02deac](https://github.com/SilentFlower/flower-trellis/commit/e02deac507eabc8ec09bbb2c98f3400fef0623fc))
* **runtime:** 支持任务完结自动归档与 SessionStart/update 实时健康感知 ([d421567](https://github.com/SilentFlower/flower-trellis/commit/d4215671c540f83e73d4d64fe8e3c46d8e5b332a))
* **spec:** 落地纯 Node.js 轻量 Spec/SOP 发现器 ft spec find 与 SessionStart 路由引导 ([c797a1d](https://github.com/SilentFlower/flower-trellis/commit/c797a1de5d8ce24ca66e4d0bf7e8edf40c87ce4f))
* **sync:** 在 0.5/0.6 升 1.0 迁移中安全归档历史 .trellis/workspace ([d1701c2](https://github.com/SilentFlower/flower-trellis/commit/d1701c27cd411c9cbe3a0c982b7243beaa61ee56))
* **task,loop,update,templates:** 收口任务归档入库、空 PRD 防护、升级后置治理与 ftl-spec 顺手清理 ([a0402ac](https://github.com/SilentFlower/flower-trellis/commit/a0402ac7aee53ab55e32ae151934d4b8fb8a9f72))
* **templates,docs:** 将 ftl-push 交互默认行为调整为一次确认 commit + push 并保留自动批跑 commit-only 红线 ([6280e46](https://github.com/SilentFlower/flower-trellis/commit/6280e464111b1025e0a7dabbb7a0e446e520fc51))
* **templates:** 优化 ftl-design 为详设落盘与一屏开工 Brief 拍板并补齐日常限制自然加粗提示 ([da45f0e](https://github.com/SilentFlower/flower-trellis/commit/da45f0ef0d7a35aae869eb602c820e4f6d75e1c4))
* **templates:** 补强 8 个方法论核心 Skill 并将分发模板全面中文化 ([7dc5cfa](https://github.com/SilentFlower/flower-trellis/commit/7dc5cfa155df594a7e53eb3f4565754574427924))
* **templates:** 补齐 ftl-check/ftl-push 实质高风险红队判定、150 行参考线与用户授权优先级 ([a0b4bf0](https://github.com/SilentFlower/flower-trellis/commit/a0b4bf0aba8bdf8a456a8cb6dcfd98f93649844a))


### 🐛 修复 Bug Fixes

* **channel:** 补齐跨 PGID 与会话级 MCP 进程树回收并移除 Claude 红队 --strict-mcp-config ([cf1dd6c](https://github.com/SilentFlower/flower-trellis/commit/cf1dd6c54a2e4113575f416c3895a2100f0ef4c4))
* **ci,spec:** 移除 CI 矩阵中的 macos-latest 避免排队超时阻塞发版 ([01d43df](https://github.com/SilentFlower/flower-trellis/commit/01d43dfdb37b36e6031e5f5a5cb8fb6065e1dfe0))
* **ci,sync,loop,mem,channel,docs:** 修复三端路径CI、Codex审查10项一致性缺陷及工作流文档对齐 ([5da3751](https://github.com/SilentFlower/flower-trellis/commit/5da3751c1b781dc5052c52ee8ce6e1cba4747dd2))
* **ci:** 统一 localReference 与 update-all 临时根路径规范化并补齐 Windows GitLab 登录断言 ([5e9674a](https://github.com/SilentFlower/flower-trellis/commit/5e9674aa6fd8e8b4deb4bbf9b25643c36a76a069))
* **cli:** 移除 ftl -v 输出中遗留的 core/trellis 区块并收敛 1.0 项目重复版本行 ([3796bd0](https://github.com/SilentFlower/flower-trellis/commit/3796bd0318ed238b6c8524705bd9aba5efa1ca6a))
* **init,hook,spec:** 精简双平台交互菜单、补齐空规范冷启动指引与多仓规范初始化规则 ([6c0eea3](https://github.com/SilentFlower/flower-trellis/commit/6c0eea3ba680a276d217bf55e1deba2a28f4dbf3))
* **m2a:** 修复默认 TUI 红队闭环两轮红队审查发现的全部 P1 问题 ([b1c9459](https://github.com/SilentFlower/flower-trellis/commit/b1c94593011b94afb895bee099840d2e5c962ec7))
* **migration:** 补齐 0.6 早期退役脚本基线、规整旧 channel.worker_guard 并自动焕新纯默认 .codex/config.toml ([fec906a](https://github.com/SilentFlower/flower-trellis/commit/fec906a8eab4cbc61067e17847ad55b57b915f77))
* **red-team:** 将 hc 轨道缺失 VERDICT 自动追问统一改为 headless stdin 续接 ([ea1fd6e](https://github.com/SilentFlower/flower-trellis/commit/ea1fd6e020446a5f7473960b4fd140aca99120d6))
* **sync,red-team,budget,templates:** 修复红队审查单平台退场误报与旧 Hook 移除记录，补齐动态观测窗口与工作流防跳步纪律 ([2d728df](https://github.com/SilentFlower/flower-trellis/commit/2d728df2f22b74dbd1adfab78d55f973857e718d))
* **templates:** 收口工作流与 ftl-check 高风险写后红队触发口径 ([07828b6](https://github.com/SilentFlower/flower-trellis/commit/07828b6ce1adc67a7a1b2fd8296c54a58dd4a198))


### ♻️ 重构 Refactor

* **channel,red-team:** 基于 herdr-core (hc) 原语与 headless 双轨重写频道与红队架构 ([f42f655](https://github.com/SilentFlower/flower-trellis/commit/f42f65555a2f786a4f6e772c136107ead6a7623e))
* **cli,sync,templates,docs:** 全链路主命令与 14 个核心 Skill 统一收口为 ftl / ftl-* 以规避 Windows PowerShell ft 占位 ([870e440](https://github.com/SilentFlower/flower-trellis/commit/870e440e49d7715544329222c37913857f896284))
* **spec,templates:** 明晰 guides/ 跨仓与排障定位、收口 spec find 默认分类并清理本仓旧思考指南 ([53583d7](https://github.com/SilentFlower/flower-trellis/commit/53583d7ddd05fad509039d858122c6f15cf91e3a))


### 📝 文档 Docs

* **m4:** 重写 1.0 README.md 并补齐 0.5/0.6 升级 1.0.0 迁移指南 ([20cf39c](https://github.com/SilentFlower/flower-trellis/commit/20cf39cc3ad90a6f4e6bbec746529aa498ea945b))
* **v1.0:** 沉淀 1.0 独立化与瘦身 Roadmap 及全景架构图 ([95bcdf7](https://github.com/SilentFlower/flower-trellis/commit/95bcdf75ea637b0034a50aecdb572b5106f874ae))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.11 ([6d0fa36](https://github.com/SilentFlower/flower-trellis/commit/6d0fa36160a9f4c78205c4d93d1ef16136f75436))
* **trellis:** 同步本仓框架版本至 1.0.0-next.12 ([e0874c2](https://github.com/SilentFlower/flower-trellis/commit/e0874c294a0e863e0f4778462550585269edabb3))
* **trellis:** 同步本仓框架版本至 1.0.0-next.15 ([bf244be](https://github.com/SilentFlower/flower-trellis/commit/bf244be12e1ca6ce5eb6926f9fe97ad6afc65b83))
* **trellis:** 同步本仓框架版本至 1.0.0-next.16 ([72d0180](https://github.com/SilentFlower/flower-trellis/commit/72d0180af5272faf56dc090da1e9e3f22d3d52ab))
* **trellis:** 同步本仓框架版本至 1.0.0-next.2 ([f54bb17](https://github.com/SilentFlower/flower-trellis/commit/f54bb17bb6ba5e3cddd57437766eb986f852a24d))
* **trellis:** 同步本仓框架版本至 1.0.0-next.6 ([bfa181c](https://github.com/SilentFlower/flower-trellis/commit/bfa181c7389878f08a5da1df653200a42c241889))
* **trellis:** 同步本仓框架版本至 1.0.0-next.7 ([c2f0127](https://github.com/SilentFlower/flower-trellis/commit/c2f0127ce1dc0365c5cbe061496c99df0b8b8175))
* **trellis:** 同步本仓框架版本至 1.0.0-next.8 ([2ff000c](https://github.com/SilentFlower/flower-trellis/commit/2ff000c9744cf7b737b7f84af9e05c94543de6e8))
* **trellis:** 同步本仓框架版本至 1.0.0-next.9 ([09c47f0](https://github.com/SilentFlower/flower-trellis/commit/09c47f0e4992bd859b3e8572a96c371c2562c18f))
* **trellis:** 将本仓由 0.6.14 狗食升级至 Flower Trellis 1.0.0-beta.1 ([266c668](https://github.com/SilentFlower/flower-trellis/commit/266c6687c6c84fc1013f10db9f6fbf7befde0608))

## [1.0.0-next.16](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.15...v1.0.0-next.16) (2026-12-23)


### 🐛 修复 Bug Fixes

* **channel:** 补齐跨 PGID 与会话级 MCP 进程树回收并移除 Claude 红队 --strict-mcp-config ([cf1dd6c](https://github.com/SilentFlower/flower-trellis/commit/cf1dd6c54a2e4113575f416c3895a2100f0ef4c4))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.15 ([bf244be](https://github.com/SilentFlower/flower-trellis/commit/bf244be12e1ca6ce5eb6926f9fe97ad6afc65b83))

## [1.0.0-next.15](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.14...v1.0.0-next.15) (2026-12-23)


### ✨ 新功能 Features

* **loop:** 细分红队未复核/异常状态并在循环终态清单显式透出风险 ([9d5f540](https://github.com/SilentFlower/flower-trellis/commit/9d5f54028a1436c4d4f00a89a342b01d026834ae))

## [1.0.0-next.14](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.13...v1.0.0-next.14) (2026-12-22)


### ✨ 新功能 Features

* **templates:** 补齐 ftl-check/ftl-push 实质高风险红队判定、150 行参考线与用户授权优先级 ([a0b4bf0](https://github.com/SilentFlower/flower-trellis/commit/a0b4bf0aba8bdf8a456a8cb6dcfd98f93649844a))

## [1.0.0-next.13](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.12...v1.0.0-next.13) (2026-12-21)


### ✨ 新功能 Features

* **red-team,loop:** 新增 list/ls/help 只读作业查询并拦截未知子命令落穿误起审查 ([2c728ec](https://github.com/SilentFlower/flower-trellis/commit/2c728ecb91c80bf49b90454cb717912c167ba8de))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.12 ([e0874c2](https://github.com/SilentFlower/flower-trellis/commit/e0874c294a0e863e0f4778462550585269edabb3))

## [1.0.0-next.12](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.11...v1.0.0-next.12) (2026-12-21)


### ✨ 新功能 Features

* **task,loop,update,templates:** 收口任务归档入库、空 PRD 防护、升级后置治理与 ftl-spec 顺手清理 ([a0402ac](https://github.com/SilentFlower/flower-trellis/commit/a0402ac7aee53ab55e32ae151934d4b8fb8a9f72))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.11 ([6d0fa36](https://github.com/SilentFlower/flower-trellis/commit/6d0fa36160a9f4c78205c4d93d1ef16136f75436))

## [1.0.0-next.11](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.10...v1.0.0-next.11) (2026-12-20)


### ✨ 新功能 Features

* **red-team:** 支持项目级异构模型与思考强度配置并修复跨 Provider 串台 ([a3b132f](https://github.com/SilentFlower/flower-trellis/commit/a3b132fa12e59b21cf1252a19a287aaed6e85b14))

## [1.0.0-next.10](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.9...v1.0.0-next.10) (2026-12-20)


### 🐛 修复 Bug Fixes

* **templates:** 收口工作流与 ftl-check 高风险写后红队触发口径 ([07828b6](https://github.com/SilentFlower/flower-trellis/commit/07828b6ce1adc67a7a1b2fd8296c54a58dd4a198))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.9 ([09c47f0](https://github.com/SilentFlower/flower-trellis/commit/09c47f0e4992bd859b3e8572a96c371c2562c18f))

## [1.0.0-next.9](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.8...v1.0.0-next.9) (2026-12-18)


### 🐛 修复 Bug Fixes

* **migration:** 补齐 0.6 早期退役脚本基线、规整旧 channel.worker_guard 并自动焕新纯默认 .codex/config.toml ([fec906a](https://github.com/SilentFlower/flower-trellis/commit/fec906a8eab4cbc61067e17847ad55b57b915f77))


### ♻️ 重构 Refactor

* **spec,templates:** 明晰 guides/ 跨仓与排障定位、收口 spec find 默认分类并清理本仓旧思考指南 ([53583d7](https://github.com/SilentFlower/flower-trellis/commit/53583d7ddd05fad509039d858122c6f15cf91e3a))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.8 ([2ff000c](https://github.com/SilentFlower/flower-trellis/commit/2ff000c9744cf7b737b7f84af9e05c94543de6e8))

## [1.0.0-next.8](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.7...v1.0.0-next.8) (2026-12-18)


### ✨ 新功能 Features

* **loop,red-team,templates:** 接入 ftl loop 异步红队观测流，收口门禁二分与单任务无卡点联动 ([71a85a4](https://github.com/SilentFlower/flower-trellis/commit/71a85a4a12961a5702537d813f3b5b40895d4181))
* **red-team,channel:** 消除 Codex 只读 TUI 弹窗、放宽默认静默超时至 300s 并补齐三端 --split 分屏围观 ([50be7e5](https://github.com/SilentFlower/flower-trellis/commit/50be7e54d7f561b24fda8ff945bd90ef8834f288))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.7 ([c2f0127](https://github.com/SilentFlower/flower-trellis/commit/c2f0127ce1dc0365c5cbe061496c99df0b8b8175))

## [1.0.0-next.7](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.6...v1.0.0-next.7) (2026-12-18)


### 🐛 修复 Bug Fixes

* **cli:** 移除 ftl -v 输出中遗留的 core/trellis 区块并收敛 1.0 项目重复版本行 ([3796bd0](https://github.com/SilentFlower/flower-trellis/commit/3796bd0318ed238b6c8524705bd9aba5efa1ca6a))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.6 ([bfa181c](https://github.com/SilentFlower/flower-trellis/commit/bfa181c7389878f08a5da1df653200a42c241889))

## [1.0.0-next.6](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.5...v1.0.0-next.6) (2026-12-17)


### 🐛 修复 Bug Fixes

* **ci,spec:** 移除 CI 矩阵中的 macos-latest 避免排队超时阻塞发版 ([01d43df](https://github.com/SilentFlower/flower-trellis/commit/01d43dfdb37b36e6031e5f5a5cb8fb6065e1dfe0))

## [1.0.0-next.5](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.4...v1.0.0-next.5) (2026-12-17)


### ✨ 新功能 Features

* **templates,docs:** 将 ftl-push 交互默认行为调整为一次确认 commit + push 并保留自动批跑 commit-only 红线 ([6280e46](https://github.com/SilentFlower/flower-trellis/commit/6280e464111b1025e0a7dabbb7a0e446e520fc51))
* **templates:** 优化 ftl-design 为详设落盘与一屏开工 Brief 拍板并补齐日常限制自然加粗提示 ([da45f0e](https://github.com/SilentFlower/flower-trellis/commit/da45f0ef0d7a35aae869eb602c820e4f6d75e1c4))

## [1.0.0-next.4](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.3...v1.0.0-next.4) (2026-12-17)


### 🐛 修复 Bug Fixes

* **sync,red-team,budget,templates:** 修复红队审查单平台退场误报与旧 Hook 移除记录，补齐动态观测窗口与工作流防跳步纪律 ([2d728df](https://github.com/SilentFlower/flower-trellis/commit/2d728df2f22b74dbd1adfab78d55f973857e718d))

## [1.0.0-next.3](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.2...v1.0.0-next.3) (2026-12-17)


### ♻️ 重构 Refactor

* **cli,sync,templates,docs:** 全链路主命令与 14 个核心 Skill 统一收口为 ftl / ftl-* 以规避 Windows PowerShell ft 占位 ([870e440](https://github.com/SilentFlower/flower-trellis/commit/870e440e49d7715544329222c37913857f896284))


### 🧰 维护 Maintenance

* **trellis:** 同步本仓框架版本至 1.0.0-next.2 ([f54bb17](https://github.com/SilentFlower/flower-trellis/commit/f54bb17bb6ba5e3cddd57437766eb986f852a24d))

## [1.0.0-next.2](https://github.com/SilentFlower/flower-trellis/compare/v1.0.0-next.1...v1.0.0-next.2) (2026-12-17)


### 🐛 修复 Bug Fixes

* **ci,sync,loop,mem,channel,docs:** 修复三端路径CI、Codex审查10项一致性缺陷及工作流文档对齐 ([5da3751](https://github.com/SilentFlower/flower-trellis/commit/5da3751c1b781dc5052c52ee8ce6e1cba4747dd2))
* **ci:** 统一 localReference 与 update-all 临时根路径规范化并补齐 Windows GitLab 登录断言 ([5e9674a](https://github.com/SilentFlower/flower-trellis/commit/5e9674aa6fd8e8b4deb4bbf9b25643c36a76a069))

## [1.0.0-next.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.14...v1.0.0-next.1) (2026-12-17)


### ✨ 新功能 Features

* **channel:** 为 init/update 与首次 channel/red-team 启用 herdr-core (hc) 默认自动安装 ([aaa7146](https://github.com/SilentFlower/flower-trellis/commit/aaa71468818e690c8c794cf07e94b7ee07cf5875))
* **m0:** 冻结 0.6.14 迁移基线、离线回归 fixture 与模块处置清单 ([dcf9c2d](https://github.com/SilentFlower/flower-trellis/commit/dcf9c2d5c2541ea2ec9e731b805e5af59b1aa07c))
* **m1:** 落地 1.0 同步迁移引擎、Core 3 运行时底座与上游 dist 解耦 ([86ee25f](https://github.com/SilentFlower/flower-trellis/commit/86ee25f84756726b16aa1813e4cc7e0343b40762))
* **m2a:** 支持默认原版 TUI 红队闭环、原窗口分屏与新窗口降级及观察台渲染升级 ([9f1a4f2](https://github.com/SilentFlower/flower-trellis/commit/9f1a4f269e2f568040d5307003340b6196a6fbb5))
* **m2a:** 落地 1.0 去上游主干、净室 channel/red-team/mem 与 14 核心 Skill ([8651d8a](https://github.com/SilentFlower/flower-trellis/commit/8651d8a7713f73d6fc8141063c88beeb489cd171))
* **m2b:** 落地极简原生 ft loop 任务状态机引擎 (1.0.0-alpha.2) ([b153966](https://github.com/SilentFlower/flower-trellis/commit/b15396698c26dd1c7f5976d93419ec2ba7022b65))
* **m3:** 完成 java-maven 插件收口、跨版本重放与 1.0.0-beta.1 升级加固 ([2396027](https://github.com/SilentFlower/flower-trellis/commit/23960279ea6809f737cc321cd99470dff714d3b4))
* **mem,task,skills,budget:** 补齐流式压缩会话检索阅读、任务切换清理与模板渲染守卫 ([4a42d57](https://github.com/SilentFlower/flower-trellis/commit/4a42d5716ca4b1c185af5c8bd1a589ca8c8780f2))
* **multirepo,hook,sync,templates:** 补齐 0.6 遗珠体验与仓库清单多仓全链路兼容 ([18c5f23](https://github.com/SilentFlower/flower-trellis/commit/18c5f2371ad808b09e7b4b7cdb3120d274f3ad34))
* **multirepo,templates:** 补齐多仓包路径感知与子模块只读指纹，精炼收尾复用与自主 Spec 评估 ([542be2f](https://github.com/SilentFlower/flower-trellis/commit/542be2f0d964988e9355307faa1190260f27e857))
* **red-team:** 将默认传输模式切换为 headless 静默后台运行并支持按需打开 TUI ([dab8a4f](https://github.com/SilentFlower/flower-trellis/commit/dab8a4f97180718fa9b32d8db859baae8a883b49))
* **red-team:** 新增异步观测通信与自愈降级，补齐目录信任预检与 TUI 阻塞屏极速识别 ([1bf171a](https://github.com/SilentFlower/flower-trellis/commit/1bf171a86638a89d661df571df65bfc16f4d066b))
* **release,spec,templates:** 新增 next 隔离发布通道、补回发版预览门禁与 ft-spec 通用无损瘦身原则 ([ab130a9](https://github.com/SilentFlower/flower-trellis/commit/ab130a9885b144030e9907c588e211ce405ef5a7))
* **runtime,templates,sync:** 补回 Plan Mode 禁令、SessionStart 中文直注工作流、ft-plan 更名 ft-prd 并支持 1.0 模板退场 ([e02deac](https://github.com/SilentFlower/flower-trellis/commit/e02deac507eabc8ec09bbb2c98f3400fef0623fc))
* **runtime:** 支持任务完结自动归档与 SessionStart/update 实时健康感知 ([d421567](https://github.com/SilentFlower/flower-trellis/commit/d4215671c540f83e73d4d64fe8e3c46d8e5b332a))
* **spec:** 落地纯 Node.js 轻量 Spec/SOP 发现器 ft spec find 与 SessionStart 路由引导 ([c797a1d](https://github.com/SilentFlower/flower-trellis/commit/c797a1de5d8ce24ca66e4d0bf7e8edf40c87ce4f))
* **sync:** 在 0.5/0.6 升 1.0 迁移中安全归档历史 .trellis/workspace ([d1701c2](https://github.com/SilentFlower/flower-trellis/commit/d1701c27cd411c9cbe3a0c982b7243beaa61ee56))
* **templates:** 补强 8 个方法论核心 Skill 并将分发模板全面中文化 ([7dc5cfa](https://github.com/SilentFlower/flower-trellis/commit/7dc5cfa155df594a7e53eb3f4565754574427924))


### 🐛 修复 Bug Fixes

* **init,hook,spec:** 精简双平台交互菜单、补齐空规范冷启动指引与多仓规范初始化规则 ([6c0eea3](https://github.com/SilentFlower/flower-trellis/commit/6c0eea3ba680a276d217bf55e1deba2a28f4dbf3))
* **m2a:** 修复默认 TUI 红队闭环两轮红队审查发现的全部 P1 问题 ([b1c9459](https://github.com/SilentFlower/flower-trellis/commit/b1c94593011b94afb895bee099840d2e5c962ec7))
* **red-team:** 将 hc 轨道缺失 VERDICT 自动追问统一改为 headless stdin 续接 ([ea1fd6e](https://github.com/SilentFlower/flower-trellis/commit/ea1fd6e020446a5f7473960b4fd140aca99120d6))


### ♻️ 重构 Refactor

* **channel,red-team:** 基于 herdr-core (hc) 原语与 headless 双轨重写频道与红队架构 ([f42f655](https://github.com/SilentFlower/flower-trellis/commit/f42f65555a2f786a4f6e772c136107ead6a7623e))


### 📝 文档 Docs

* **m4:** 重写 1.0 README.md 并补齐 0.5/0.6 升级 1.0.0 迁移指南 ([20cf39c](https://github.com/SilentFlower/flower-trellis/commit/20cf39cc3ad90a6f4e6bbec746529aa498ea945b))
* **v1.0:** 沉淀 1.0 独立化与瘦身 Roadmap 及全景架构图 ([95bcdf7](https://github.com/SilentFlower/flower-trellis/commit/95bcdf75ea637b0034a50aecdb572b5106f874ae))


### 🧰 维护 Maintenance

* **trellis:** 将本仓由 0.6.14 狗食升级至 Flower Trellis 1.0.0-beta.1 ([266c668](https://github.com/SilentFlower/flower-trellis/commit/266c6687c6c84fc1013f10db9f6fbf7befde0608))

## [0.6.14](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13...v0.6.14) (2026-12-10)


### ✨ 新功能 Features

* **aliyun-ops:** 同步 ACK/DMS 受控写升级并修复确认 Hook 超时 ([067b41d](https://github.com/SilentFlower/flower-trellis/commit/067b41d3d52f5d8cbe88da21f9f5948a39dc33f1))
* **worktree:** 下线 flower-trellis worktree 编排并补齐原生 worktree 兼容 ([dafc54f](https://github.com/SilentFlower/flower-trellis/commit/dafc54f03a6497975d8594e329ff17ddcd2e1cae))


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 至 0.6.13 ([aaf4446](https://github.com/SilentFlower/flower-trellis/commit/aaf44465ca3810191970019b44f6c629646b20df))

## [0.6.13](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12...v0.6.13) (2026-11-30)


### ✨ 新功能 Features

* **brief:** 同步关键取舍展示与规划审查规则 ([338ceaf](https://github.com/SilentFlower/flower-trellis/commit/338ceaf94afca8f66a35e33b94d7941ca065e2e9))
* **confirmation:** 实现 Codex 与 Claude 后台超时确认 ([9fbd2f8](https://github.com/SilentFlower/flower-trellis/commit/9fbd2f89a763573e7c46fe84b9f98269ce8e6d84))
* **confirmation:** 将确认运行时迁移为项目内 Python ([016cde7](https://github.com/SilentFlower/flower-trellis/commit/016cde775f1a8dec3a1a01634802915369e9c19e))
* **confirmation:** 支持 Codex 后台计时与单次领取 ([fdb4198](https://github.com/SilentFlower/flower-trellis/commit/fdb4198ccf0475240a5880e15fe9c84dea4f7de1))
* **confirmation:** 支持绑定原生窗口的后台超时确认 ([d98888f](https://github.com/SilentFlower/flower-trellis/commit/d98888fc9a9ed79e25cdce3d8d2e5d8654ecf3fa))
* **confirmation:** 统一原生会话前台确认 ([e0aebc1](https://github.com/SilentFlower/flower-trellis/commit/e0aebc132bb6ed4e8cc84f7c7817783decdee7ec))
* **gpt:** 明确限制与兜底的工程判断规则 ([0d67473](https://github.com/SilentFlower/flower-trellis/commit/0d6747337bb7218c00b57e1844d592681fb61deb))
* **session:** 将工作流提示扩展到全部 GPT 模型 ([9e5f07e](https://github.com/SilentFlower/flower-trellis/commit/9e5f07eaff810c0e01b42359d6a8ee870470514a))
* **session:** 接入前台限时确认与退出清理 ([5517830](https://github.com/SilentFlower/flower-trellis/commit/551783027f3ada4057c86b1f992a06b0169f305b))
* **skills:** 同步业务 Wave 与小时工时协作规则 ([70c96ee](https://github.com/SilentFlower/flower-trellis/commit/70c96ee463a85ebead84626f5c2cc6ae6faf6d14))


### 🐛 修复 Bug Fixes

* **codex:** 为启动状态段留出上下文预算 ([64ca495](https://github.com/SilentFlower/flower-trellis/commit/64ca495f78a3ebc6089561c1033b4bce57ef87f6))
* **confirmation:** 从当前回合观察两端自动确认 ([60a565e](https://github.com/SilentFlower/flower-trellis/commit/60a565eaf43d9af5b35d464e03f6754fd3c37f27))
* **confirmation:** 以输入事件序号统一两端确认 ([eb41a07](https://github.com/SilentFlower/flower-trellis/commit/eb41a073d7379b83fb5bf9dcbb6e3646c04f897f))
* **confirmation:** 修复 Codex 内置窗口定位与混用确认 ([cfc3ec2](https://github.com/SilentFlower/flower-trellis/commit/cfc3ec23dba421e3e07fe574ab929393ab51f7c4))
* **confirmation:** 修复 Python 3.8 夹具与日志追加误判 ([0d9db53](https://github.com/SilentFlower/flower-trellis/commit/0d9db53e661512bd949f659ea3ac898e92b28a2e))
* **confirmation:** 修复 Windows 文件共享占用竞争 ([8e24d13](https://github.com/SilentFlower/flower-trellis/commit/8e24d131abc7724413ce4bac26137e18447fed33))
* **confirmation:** 修复 Windows 目录锁短暂拒绝创建 ([6b09023](https://github.com/SilentFlower/flower-trellis/commit/6b0902332c7d2ae40070a55fdbcb1ecc657ce527))
* **confirmation:** 减少重复观察的锁竞争与写盘 ([e7acd12](https://github.com/SilentFlower/flower-trellis/commit/e7acd129500baf297476ee9276a0b394d59c94a2))
* **confirmation:** 分离回合来源并移除多余确认拦截 ([3702d40](https://github.com/SilentFlower/flower-trellis/commit/3702d40b09c2c190a0d421064fca57ae4c81f849))
* **confirmation:** 同步 8 MiB 任务元数据上限 ([ef614ae](https://github.com/SilentFlower/flower-trellis/commit/ef614ae913df3621990c4d534c0fe34dc36c0de7))
* **confirmation:** 完善原生确认运行时与失效恢复 ([12ca130](https://github.com/SilentFlower/flower-trellis/commit/12ca130e4ac02441dbf83298cdc94250b764b773))
* **confirmation:** 撤销共享服务超时确认并恢复人工确认 ([ab6f5cb](https://github.com/SilentFlower/flower-trellis/commit/ab6f5cba917cca20c42740fb4440c9c22418f397))
* **confirmation:** 支持原生 Windows 后台超时确认 ([ef33e72](https://github.com/SilentFlower/flower-trellis/commit/ef33e724b329aea745af069d32c31eae0341d070))
* **confirmation:** 支持恢复回合并修正会话身份识别 ([8eb4c02](https://github.com/SilentFlower/flower-trellis/commit/8eb4c02eaf3bb595826200fba1d0cbb49a24a784))
* **confirmation:** 支持未绑定任务的 Brief 确认 ([1203748](https://github.com/SilentFlower/flower-trellis/commit/1203748888a536f99f4608797eeda831fdf98557))
* **confirmation:** 支持未绑定任务的 Brief 确认 ([d6a2cd1](https://github.com/SilentFlower/flower-trellis/commit/d6a2cd19ae662af92466e59cf05fbebf51fd1fb1))
* **confirmation:** 支持长会话与大型确认计划 ([a4f159d](https://github.com/SilentFlower/flower-trellis/commit/a4f159d58d7cc3ea0cba81e65c771947dcd58db0))
* **confirmation:** 移除超时自动确认并恢复人工确认 ([45c9eb8](https://github.com/SilentFlower/flower-trellis/commit/45c9eb80031c1c7f31e0068a65fb6fe627e884aa))
* **confirmation:** 空轮询跳过状态写锁 ([3c6291d](https://github.com/SilentFlower/flower-trellis/commit/3c6291d45d4a2a4bb2e22af0b9bdb97fe277f4d9))
* **confirmation:** 隔离进程归属测试并保留权限拒绝边界 ([e3923d7](https://github.com/SilentFlower/flower-trellis/commit/e3923d7f1ad919b3ac4de5655c931e21560c0e10))
* **gpt:** 统一 GPT 工作流提示 ([4a9c6ff](https://github.com/SilentFlower/flower-trellis/commit/4a9c6ffd781db831e3cdb23207912a5c82ca9071))
* **hooks:** 同步索引发现修复与大目录预算回归 ([975cf5f](https://github.com/SilentFlower/flower-trellis/commit/975cf5f5c1927bd614b2f3e8c09c940dd70301a0))
* **skills:** 同步具体业务摘要与校验规则 ([b01131e](https://github.com/SilentFlower/flower-trellis/commit/b01131e5da1f7df2c21bce9c8a9fe7fc91fd6538))
* **update:** 升级快照排除运行时资料并前置范围判定 ([2cdc2de](https://github.com/SilentFlower/flower-trellis/commit/2cdc2de7233ed17aff3b84af9f5e85a720fccfec))
* **update:** 清理历代自动确认遗留配置 ([c6f0c79](https://github.com/SilentFlower/flower-trellis/commit/c6f0c798ffb2cd63a8acbd48accd4b97a7d2c7d9))


### 📝 文档 Docs

* 同步 Trellis Meta 的术语修订 ([972160b](https://github.com/SilentFlower/flower-trellis/commit/972160be06b92d6896b23c57b96a1b9d5de9cbb2))


### 🧰 维护 Maintenance

* **trellis:** 同步项目 Flower 至 0.6.13-beta.24 ([2ff74ab](https://github.com/SilentFlower/flower-trellis/commit/2ff74ab89abce7ed5be1482143b6688699c58f05))

## [0.6.13-beta.24](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.22...v0.6.13-beta.24) (2026-11-20)


### 🐛 修复 Bug Fixes

* **codex:** 为启动状态段留出上下文预算 ([64ca495](https://github.com/SilentFlower/flower-trellis/commit/64ca495f78a3ebc6089561c1033b4bce57ef87f6))
* **confirmation:** 修复 Codex 内置窗口定位与混用确认 ([cfc3ec2](https://github.com/SilentFlower/flower-trellis/commit/cfc3ec23dba421e3e07fe574ab929393ab51f7c4))
* **gpt:** 统一 GPT 工作流提示 ([4a9c6ff](https://github.com/SilentFlower/flower-trellis/commit/4a9c6ffd781db831e3cdb23207912a5c82ca9071))

## [0.6.13-beta.23](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.22...v0.6.13-beta.23) (2026-11-20)


### 🐛 修复 Bug Fixes

* **confirmation:** 修复 Codex 内置窗口定位与混用确认 ([cfc3ec2](https://github.com/SilentFlower/flower-trellis/commit/cfc3ec23dba421e3e07fe574ab929393ab51f7c4))
* **gpt:** 统一 GPT 工作流提示 ([4a9c6ff](https://github.com/SilentFlower/flower-trellis/commit/4a9c6ffd781db831e3cdb23207912a5c82ca9071))

## [0.6.13-beta.22](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.21...v0.6.13-beta.22) (2026-11-19)


### 🐛 修复 Bug Fixes

* **confirmation:** 以输入事件序号统一两端确认 ([eb41a07](https://github.com/SilentFlower/flower-trellis/commit/eb41a073d7379b83fb5bf9dcbb6e3646c04f897f))

## [0.6.13-beta.21](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.20...v0.6.13-beta.21) (2026-11-19)


### ✨ 新功能 Features

* **brief:** 同步关键取舍展示与规划审查规则 ([338ceaf](https://github.com/SilentFlower/flower-trellis/commit/338ceaf94afca8f66a35e33b94d7941ca065e2e9))
* **gpt:** 明确限制与兜底的工程判断规则 ([0d67473](https://github.com/SilentFlower/flower-trellis/commit/0d6747337bb7218c00b57e1844d592681fb61deb))

## [0.6.13-beta.20](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.19...v0.6.13-beta.20) (2026-11-18)


### 🐛 修复 Bug Fixes

* **confirmation:** 修复 Python 3.8 夹具与日志追加误判 ([0d9db53](https://github.com/SilentFlower/flower-trellis/commit/0d9db53e661512bd949f659ea3ac898e92b28a2e))
* **confirmation:** 支持恢复回合并修正会话身份识别 ([8eb4c02](https://github.com/SilentFlower/flower-trellis/commit/8eb4c02eaf3bb595826200fba1d0cbb49a24a784))

## [0.6.13-beta.19](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.18...v0.6.13-beta.19) (2026-11-18)


### ✨ 新功能 Features

* **session:** 将工作流提示扩展到全部 GPT 模型 ([9e5f07e](https://github.com/SilentFlower/flower-trellis/commit/9e5f07eaff810c0e01b42359d6a8ee870470514a))

## [0.6.13-beta.18](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.17...v0.6.13-beta.18) (2026-11-17)


### 🐛 修复 Bug Fixes

* **confirmation:** 同步 8 MiB 任务元数据上限 ([ef614ae](https://github.com/SilentFlower/flower-trellis/commit/ef614ae913df3621990c4d534c0fe34dc36c0de7))

## [0.6.13-beta.17](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.16...v0.6.13-beta.17) (2026-11-17)


### 🐛 修复 Bug Fixes

* **confirmation:** 减少重复观察的锁竞争与写盘 ([e7acd12](https://github.com/SilentFlower/flower-trellis/commit/e7acd129500baf297476ee9276a0b394d59c94a2))

## [0.6.13-beta.16](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.15...v0.6.13-beta.16) (2026-11-16)


### 🐛 修复 Bug Fixes

* **update:** 升级快照排除运行时资料并前置范围判定 ([2cdc2de](https://github.com/SilentFlower/flower-trellis/commit/2cdc2de7233ed17aff3b84af9f5e85a720fccfec))

## [0.6.13-beta.15](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.14...v0.6.13-beta.15) (2026-11-16)


### 🐛 修复 Bug Fixes

* **confirmation:** 分离回合来源并移除多余确认拦截 ([3702d40](https://github.com/SilentFlower/flower-trellis/commit/3702d40b09c2c190a0d421064fca57ae4c81f849))
* **confirmation:** 支持未绑定任务的 Brief 确认 ([1203748](https://github.com/SilentFlower/flower-trellis/commit/1203748888a536f99f4608797eeda831fdf98557))

## [0.6.13-beta.14](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.13...v0.6.13-beta.14) (2026-11-14)


### 🐛 修复 Bug Fixes

* **confirmation:** 完善原生确认运行时与失效恢复 ([12ca130](https://github.com/SilentFlower/flower-trellis/commit/12ca130e4ac02441dbf83298cdc94250b764b773))

## [0.6.13-beta.13](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.12...v0.6.13-beta.13) (2026-11-13)


### 🐛 修复 Bug Fixes

* **confirmation:** 支持未绑定任务的 Brief 确认 ([d6a2cd1](https://github.com/SilentFlower/flower-trellis/commit/d6a2cd19ae662af92466e59cf05fbebf51fd1fb1))

## [0.6.13-beta.12](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.11...v0.6.13-beta.12) (2026-11-12)


### 🐛 修复 Bug Fixes

* **confirmation:** 从当前回合观察两端自动确认 ([60a565e](https://github.com/SilentFlower/flower-trellis/commit/60a565eaf43d9af5b35d464e03f6754fd3c37f27))

## [0.6.13-beta.11](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.10...v0.6.13-beta.11) (2026-11-11)


### 🐛 修复 Bug Fixes

* **confirmation:** 支持原生 Windows 后台超时确认 ([ef33e72](https://github.com/SilentFlower/flower-trellis/commit/ef33e724b329aea745af069d32c31eae0341d070))
* **confirmation:** 支持长会话与大型确认计划 ([a4f159d](https://github.com/SilentFlower/flower-trellis/commit/a4f159d58d7cc3ea0cba81e65c771947dcd58db0))

## [0.6.13-beta.10](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.9...v0.6.13-beta.10) (2026-11-11)


### 🐛 修复 Bug Fixes

* **update:** 清理历代自动确认遗留配置 ([c6f0c79](https://github.com/SilentFlower/flower-trellis/commit/c6f0c798ffb2cd63a8acbd48accd4b97a7d2c7d9))

## [0.6.13-beta.9](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.8...v0.6.13-beta.9) (2026-11-10)


### 🐛 修复 Bug Fixes

* **confirmation:** 空轮询跳过状态写锁 ([3c6291d](https://github.com/SilentFlower/flower-trellis/commit/3c6291d45d4a2a4bb2e22af0b9bdb97fe277f4d9))

## [0.6.13-beta.8](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.7...v0.6.13-beta.8) (2026-11-10)


### ✨ 新功能 Features

* **confirmation:** 将确认运行时迁移为项目内 Python ([016cde7](https://github.com/SilentFlower/flower-trellis/commit/016cde775f1a8dec3a1a01634802915369e9c19e))


### 🐛 修复 Bug Fixes

* **confirmation:** 修复 Windows 文件共享占用竞争 ([8e24d13](https://github.com/SilentFlower/flower-trellis/commit/8e24d131abc7724413ce4bac26137e18447fed33))

## [0.6.13-beta.7](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.6...v0.6.13-beta.7) (2026-11-10)


### 🐛 修复 Bug Fixes

* **confirmation:** 修复 Windows 目录锁短暂拒绝创建 ([6b09023](https://github.com/SilentFlower/flower-trellis/commit/6b0902332c7d2ae40070a55fdbcb1ecc657ce527))

## [0.6.13-beta.6](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.5...v0.6.13-beta.6) (2026-11-09)


### 🐛 修复 Bug Fixes

* **confirmation:** 隔离进程归属测试并保留权限拒绝边界 ([e3923d7](https://github.com/SilentFlower/flower-trellis/commit/e3923d7f1ad919b3ac4de5655c931e21560c0e10))

## [0.6.13-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.4...v0.6.13-beta.5) (2026-11-09)


### ✨ 新功能 Features

* **confirmation:** 实现 Codex 与 Claude 后台超时确认 ([9fbd2f8](https://github.com/SilentFlower/flower-trellis/commit/9fbd2f89a763573e7c46fe84b9f98269ce8e6d84))
* **confirmation:** 支持 Codex 后台计时与单次领取 ([fdb4198](https://github.com/SilentFlower/flower-trellis/commit/fdb4198ccf0475240a5880e15fe9c84dea4f7de1))
* **confirmation:** 支持绑定原生窗口的后台超时确认 ([d98888f](https://github.com/SilentFlower/flower-trellis/commit/d98888fc9a9ed79e25cdce3d8d2e5d8654ecf3fa))


### 🐛 修复 Bug Fixes

* **confirmation:** 撤销共享服务超时确认并恢复人工确认 ([ab6f5cb](https://github.com/SilentFlower/flower-trellis/commit/ab6f5cba917cca20c42740fb4440c9c22418f397))

## [0.6.13-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.3...v0.6.13-beta.4) (2026-11-08)


### 🐛 修复 Bug Fixes

* **confirmation:** 移除超时自动确认并恢复人工确认 ([45c9eb8](https://github.com/SilentFlower/flower-trellis/commit/45c9eb80031c1c7f31e0068a65fb6fe627e884aa))

## [0.6.13-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.2...v0.6.13-beta.3) (2026-11-08)


### ✨ 新功能 Features

* **confirmation:** 统一原生会话前台确认 ([e0aebc1](https://github.com/SilentFlower/flower-trellis/commit/e0aebc132bb6ed4e8cc84f7c7817783decdee7ec))

## [0.6.13-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.1...v0.6.13-beta.2) (2026-11-07)


### ✨ 新功能 Features

* **session:** 接入前台限时确认与退出清理 ([5517830](https://github.com/SilentFlower/flower-trellis/commit/551783027f3ada4057c86b1f992a06b0169f305b))

## [0.6.13-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.13-beta.0...v0.6.13-beta.1) (2026-11-06)


### ✨ 新功能 Features

* **skills:** 同步业务 Wave 与小时工时协作规则 ([70c96ee](https://github.com/SilentFlower/flower-trellis/commit/70c96ee463a85ebead84626f5c2cc6ae6faf6d14))


### 🐛 修复 Bug Fixes

* **skills:** 同步具体业务摘要与校验规则 ([b01131e](https://github.com/SilentFlower/flower-trellis/commit/b01131e5da1f7df2c21bce9c8a9fe7fc91fd6538))

## [0.6.13-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12...v0.6.13-beta.0) (2026-11-05)


### 🐛 修复 Bug Fixes

* **hooks:** 同步索引发现修复与大目录预算回归 ([975cf5f](https://github.com/SilentFlower/flower-trellis/commit/975cf5f5c1927bd614b2f3e8c09c940dd70301a0))


### 📝 文档 Docs

* 同步 Trellis Meta 的术语修订 ([972160b](https://github.com/SilentFlower/flower-trellis/commit/972160be06b92d6896b23c57b96a1b9d5de9cbb2))

## [0.6.12](https://github.com/SilentFlower/flower-trellis/compare/v0.6.11...v0.6.12) (2026-10-28)


### ✨ 新功能 Features

* **codex:** 默认启用同步用户交互 ([8f56915](https://github.com/SilentFlower/flower-trellis/commit/8f56915b297c8b797cd03d1255f5a6847f7af7b0))
* **hooks:** 注入简洁设计原则并精简启动上下文 ([92fb5f0](https://github.com/SilentFlower/flower-trellis/commit/92fb5f06671e17cf41af753f5faa99ba68db183e))
* **route:** 同步按需加载与简短路由展示 ([b38853d](https://github.com/SilentFlower/flower-trellis/commit/b38853d59844c63245102081c2a4d446b2437d7a))
* **task:** 支持显式终止旧任务并保留拒绝记录 ([e6f7e5a](https://github.com/SilentFlower/flower-trellis/commit/e6f7e5a9c7c40c1094c6f5d80995b2a067ce2937))
* **workflow:** 同步连续收尾与增量方案确认 ([c13ebc2](https://github.com/SilentFlower/flower-trellis/commit/c13ebc2da1572e1fadd5eea7515440d1da3dc996))
* **worktree:** 支持独立创建和目标本地准备 ([83c51b5](https://github.com/SilentFlower/flower-trellis/commit/83c51b53e334dae4e847a05628cf8602c1f70411))


### 🐛 修复 Bug Fixes

* **auto-loop:** 同步启动选模交接与回归 ([50d11e5](https://github.com/SilentFlower/flower-trellis/commit/50d11e55012a761a6c0eaffe49404d8052df289e))
* **check-all:** 同步修复续行入口与回归检查 ([36cd997](https://github.com/SilentFlower/flower-trellis/commit/36cd997f664781eebe4b4a97df266b37e5a1747a))
* **check-all:** 同步修复续行规则与回归检查 ([ca7c64b](https://github.com/SilentFlower/flower-trellis/commit/ca7c64ba4736d03643ce4b0cbe5fabb8aaf30cfc))
* **codex:** 保留用户多 agent 配置并修正版本说明 ([839e7e2](https://github.com/SilentFlower/flower-trellis/commit/839e7e2397baf4d78db150702707d90ace48ecc9))
* **hooks:** 修复任务归档失败与启动诊断刷屏 ([9dc372f](https://github.com/SilentFlower/flower-trellis/commit/9dc372f5a0cbe878504f836593121c505c3e289d))
* **push:** 保留规定的计划与结果模板结构 ([f7346b0](https://github.com/SilentFlower/flower-trellis/commit/f7346b01765c2415555ad7ceae7a8891e7aead04))
* **task:** 同步 Git 路径校验兼容修正 ([e9a7e0e](https://github.com/SilentFlower/flower-trellis/commit/e9a7e0eb04363a34bfba19fbaecf52e82367bb51))
* **task:** 同步决策审查与归档规则 ([8ab3f0a](https://github.com/SilentFlower/flower-trellis/commit/8ab3f0ad4619b3bfa2afeceae3f57874566c2acd))
* **test:** 对齐跨平台 Python 命令夹具 ([e07287a](https://github.com/SilentFlower/flower-trellis/commit/e07287a523f777e7f389adac8064a4b82b3272b2))
* **test:** 隔离同步交互回归的全局 Trellis ([4ad9c0c](https://github.com/SilentFlower/flower-trellis/commit/4ad9c0c62acaef101f5fcce2356cd79d6b73ac77))
* **workflow:** 同步快速直改收尾规则与验证 ([ef145c9](https://github.com/SilentFlower/flower-trellis/commit/ef145c955d9d282c92bae4e272e43eaebdcaaced))
* **workflow:** 同步流程精简与能力回归 ([cb46908](https://github.com/SilentFlower/flower-trellis/commit/cb4690880eaac5f0d27f38f852c0d4d8475573bd))
* **workflow:** 校验停止指令来源并同步规则快照 ([dcadf66](https://github.com/SilentFlower/flower-trellis/commit/dcadf66b16904e1e4c9c36abedc47685da07e6a3))


### ⚡ 性能 Performance

* **context:** 仅在输出中省略 Patch 归属注释 ([2e0d0d0](https://github.com/SilentFlower/flower-trellis/commit/2e0d0d0d902fa2a8c1a7b10a24ecd80de2d9f987))


### ♻️ 重构 Refactor

* **route:** 同步静默展示规则与快照 ([ff8659d](https://github.com/SilentFlower/flower-trellis/commit/ff8659dcc66789a3f77656167131c7a76b3dd0d0))

## [0.6.12-beta.6](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12-beta.5...v0.6.12-beta.6) (2026-10-27)


### ✨ 新功能 Features

* **task:** 支持显式终止旧任务并保留拒绝记录 ([e6f7e5a](https://github.com/SilentFlower/flower-trellis/commit/e6f7e5a9c7c40c1094c6f5d80995b2a067ce2937))


### 🐛 修复 Bug Fixes

* **codex:** 保留用户多 agent 配置并修正版本说明 ([839e7e2](https://github.com/SilentFlower/flower-trellis/commit/839e7e2397baf4d78db150702707d90ace48ecc9))
* **task:** 同步决策审查与归档规则 ([8ab3f0a](https://github.com/SilentFlower/flower-trellis/commit/8ab3f0ad4619b3bfa2afeceae3f57874566c2acd))
* **workflow:** 同步快速直改收尾规则与验证 ([ef145c9](https://github.com/SilentFlower/flower-trellis/commit/ef145c955d9d282c92bae4e272e43eaebdcaaced))

## [0.6.12-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12-beta.4...v0.6.12-beta.5) (2026-10-26)


### 🐛 修复 Bug Fixes

* **push:** 保留规定的计划与结果模板结构 ([f7346b0](https://github.com/SilentFlower/flower-trellis/commit/f7346b01765c2415555ad7ceae7a8891e7aead04))

## [0.6.12-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12-beta.3...v0.6.12-beta.4) (2026-10-25)


### 🐛 修复 Bug Fixes

* **hooks:** 修复任务归档失败与启动诊断刷屏 ([9dc372f](https://github.com/SilentFlower/flower-trellis/commit/9dc372f5a0cbe878504f836593121c505c3e289d))
* **task:** 同步 Git 路径校验兼容修正 ([e9a7e0e](https://github.com/SilentFlower/flower-trellis/commit/e9a7e0eb04363a34bfba19fbaecf52e82367bb51))
* **workflow:** 校验停止指令来源并同步规则快照 ([dcadf66](https://github.com/SilentFlower/flower-trellis/commit/dcadf66b16904e1e4c9c36abedc47685da07e6a3))

## [0.6.12-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12-beta.2...v0.6.12-beta.3) (2026-10-22)


### ✨ 新功能 Features

* **hooks:** 注入简洁设计原则并精简启动上下文 ([92fb5f0](https://github.com/SilentFlower/flower-trellis/commit/92fb5f06671e17cf41af753f5faa99ba68db183e))


### ♻️ 重构 Refactor

* **route:** 同步静默展示规则与快照 ([ff8659d](https://github.com/SilentFlower/flower-trellis/commit/ff8659dcc66789a3f77656167131c7a76b3dd0d0))

## [0.6.12-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12-beta.1...v0.6.12-beta.2) (2026-10-21)


### ✨ 新功能 Features

* **worktree:** 支持独立创建和目标本地准备 ([83c51b5](https://github.com/SilentFlower/flower-trellis/commit/83c51b53e334dae4e847a05628cf8602c1f70411))


### 🐛 修复 Bug Fixes

* **check-all:** 同步修复续行入口与回归检查 ([36cd997](https://github.com/SilentFlower/flower-trellis/commit/36cd997f664781eebe4b4a97df266b37e5a1747a))
* **workflow:** 同步流程精简与能力回归 ([cb46908](https://github.com/SilentFlower/flower-trellis/commit/cb4690880eaac5f0d27f38f852c0d4d8475573bd))

## [0.6.12-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.12-beta.0...v0.6.12-beta.1) (2026-10-16)


### 🐛 修复 Bug Fixes

* **check-all:** 同步修复续行规则与回归检查 ([ca7c64b](https://github.com/SilentFlower/flower-trellis/commit/ca7c64ba4736d03643ce4b0cbe5fabb8aaf30cfc))

## [0.6.12-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.6.11...v0.6.12-beta.0) (2026-10-14)


### ✨ 新功能 Features

* **codex:** 默认启用同步用户交互 ([8f56915](https://github.com/SilentFlower/flower-trellis/commit/8f56915b297c8b797cd03d1255f5a6847f7af7b0))
* **route:** 同步按需加载与简短路由展示 ([b38853d](https://github.com/SilentFlower/flower-trellis/commit/b38853d59844c63245102081c2a4d446b2437d7a))
* **workflow:** 同步连续收尾与增量方案确认 ([c13ebc2](https://github.com/SilentFlower/flower-trellis/commit/c13ebc2da1572e1fadd5eea7515440d1da3dc996))


### 🐛 修复 Bug Fixes

* **auto-loop:** 同步启动选模交接与回归 ([50d11e5](https://github.com/SilentFlower/flower-trellis/commit/50d11e55012a761a6c0eaffe49404d8052df289e))
* **test:** 对齐跨平台 Python 命令夹具 ([e07287a](https://github.com/SilentFlower/flower-trellis/commit/e07287a523f777e7f389adac8064a4b82b3272b2))
* **test:** 隔离同步交互回归的全局 Trellis ([4ad9c0c](https://github.com/SilentFlower/flower-trellis/commit/4ad9c0c62acaef101f5fcce2356cd79d6b73ac77))

## [0.6.11](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10...v0.6.11) (2026-10-01)


### 🐛 修复 Bug Fixes

* **telemetry:** 修复 Windows 遥测锁释放时的读取竞争 ([ce05278](https://github.com/SilentFlower/flower-trellis/commit/ce05278ae1f6e9e3bc73cb57819f8c254da1f436))

## [0.6.10](https://github.com/SilentFlower/flower-trellis/compare/v0.6.9...v0.6.10) (2026-09-30)


### ✨ 新功能 Features

* **aliyun-ops:** 新增 ACK 受控切换镜像与环境变量 ([70527ca](https://github.com/SilentFlower/flower-trellis/commit/70527ca2372c22d124a6a38ab3331be5c2119bc0))
* **aliyun-ops:** 集成 ACK Workbench 只读查询 ([224ef02](https://github.com/SilentFlower/flower-trellis/commit/224ef029beb82e032bb4e336bdc7febe29a96982))
* **codex:** 为 gpt-6.1-sol 添加专属工作流提示 ([5420292](https://github.com/SilentFlower/flower-trellis/commit/54202928116136d7bdc7e62e8c3e0abc109c2215))
* **flower:** 同步新版任务 Brief 模板 ([d6702ec](https://github.com/SilentFlower/flower-trellis/commit/d6702ece1f58cb22290bce8fe02de0ea28d852e3))
* **flower:** 批量更新后由 Flower 统一处理项目本地提交 ([110766d](https://github.com/SilentFlower/flower-trellis/commit/110766d15513de1bea41e54e9fcdfbabb25395a5))
* **flower:** 支持批量更新多个项目 ([ef32c2e](https://github.com/SilentFlower/flower-trellis/commit/ef32c2e47dcf326c83aceb67549e3374fc68fa01))
* **flower:** 支持自动 GC 提交默认放行 ([79ef652](https://github.com/SilentFlower/flower-trellis/commit/79ef652abf793c4b84e8b5150b4808be02ad3eec))
* **flower:** 默认只保留一份升级备份并支持 Sol 提示 ([7704dc9](https://github.com/SilentFlower/flower-trellis/commit/7704dc9e190abc5d6e57de517e2dfc0ec31cbbae))
* **hooks:** 优化 workflow-state 条件注入 ([ecd9555](https://github.com/SilentFlower/flower-trellis/commit/ecd9555f9c8959a3f3c862f9cda8bf8e7153fbd5))
* **session:** 精简 SessionStart 开场注入 ([2b68c13](https://github.com/SilentFlower/flower-trellis/commit/2b68c1367199cdb3254d0adc639db20cc0b2b648))
* **task:** 支持精确收敛未跟踪旧任务 ([4b6871e](https://github.com/SilentFlower/flower-trellis/commit/4b6871e22abc3566aca9373d480ab9bf3d516bd3))
* **task:** 重构 Close 与物理 GC 生命周期 ([20c14f0](https://github.com/SilentFlower/flower-trellis/commit/20c14f032825eac226887c4334ef6e6e69ffc3dd))


### 🐛 修复 Bug Fixes

* **aliyun-ops:** 完善 SLS 引导与跨平台回归 ([e146855](https://github.com/SilentFlower/flower-trellis/commit/e146855122f91ef48c1155baf3aaf63681a0557b))
* **release-ci:** 修复无依赖发布快照同步 ([a5c954a](https://github.com/SilentFlower/flower-trellis/commit/a5c954aee20d85d455f74583a0597e6b859223c3))
* **workflow:** 阻止新会话继承旧任务 ([156e63f](https://github.com/SilentFlower/flower-trellis/commit/156e63f668d94d0a35f5f15c9b98998f4cddd411))

## [0.6.10-beta.10](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.9...v0.6.10-beta.10) (2026-09-30)


### ✨ 新功能 Features

* **codex:** 为 gpt-6.1-sol 添加专属工作流提示 ([5420292](https://github.com/SilentFlower/flower-trellis/commit/54202928116136d7bdc7e62e8c3e0abc109c2215))
* **flower:** 批量更新后由 Flower 统一处理项目本地提交 ([110766d](https://github.com/SilentFlower/flower-trellis/commit/110766d15513de1bea41e54e9fcdfbabb25395a5))

## [0.6.10-beta.9](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.8...v0.6.10-beta.9) (2026-09-28)


### ✨ 新功能 Features

* **flower:** 支持批量更新多个项目 ([ef32c2e](https://github.com/SilentFlower/flower-trellis/commit/ef32c2e47dcf326c83aceb67549e3374fc68fa01))

## [0.6.10-beta.8](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.7...v0.6.10-beta.8) (2026-09-26)


### ✨ 新功能 Features

* **flower:** 同步新版任务 Brief 模板 ([d6702ec](https://github.com/SilentFlower/flower-trellis/commit/d6702ece1f58cb22290bce8fe02de0ea28d852e3))

## [0.6.10-beta.7](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.6...v0.6.10-beta.7) (2026-09-26)


### ✨ 新功能 Features

* **flower:** 支持自动 GC 提交默认放行 ([79ef652](https://github.com/SilentFlower/flower-trellis/commit/79ef652abf793c4b84e8b5150b4808be02ad3eec))
* **flower:** 默认只保留一份升级备份并支持 Sol 提示 ([7704dc9](https://github.com/SilentFlower/flower-trellis/commit/7704dc9e190abc5d6e57de517e2dfc0ec31cbbae))

## [0.6.10-beta.6](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.5...v0.6.10-beta.6) (2026-09-23)


### ✨ 新功能 Features

* **aliyun-ops:** 新增 ACK 受控切换镜像与环境变量 ([70527ca](https://github.com/SilentFlower/flower-trellis/commit/70527ca2372c22d124a6a38ab3331be5c2119bc0))

## [0.6.10-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.4...v0.6.10-beta.5) (2026-09-23)


### ✨ 新功能 Features

* **task:** 支持精确收敛未跟踪旧任务 ([4b6871e](https://github.com/SilentFlower/flower-trellis/commit/4b6871e22abc3566aca9373d480ab9bf3d516bd3))

## [0.6.10-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.2...v0.6.10-beta.4) (2026-09-23)


### ✨ 新功能 Features

* **aliyun-ops:** 集成 ACK Workbench 只读查询 ([224ef02](https://github.com/SilentFlower/flower-trellis/commit/224ef029beb82e032bb4e336bdc7febe29a96982))
* **session:** 精简 SessionStart 开场注入 ([2b68c13](https://github.com/SilentFlower/flower-trellis/commit/2b68c1367199cdb3254d0adc639db20cc0b2b648))
* **task:** 重构 Close 与物理 GC 生命周期 ([20c14f0](https://github.com/SilentFlower/flower-trellis/commit/20c14f032825eac226887c4334ef6e6e69ffc3dd))


### 🐛 修复 Bug Fixes

* **aliyun-ops:** 完善 SLS 引导与跨平台回归 ([e146855](https://github.com/SilentFlower/flower-trellis/commit/e146855122f91ef48c1155baf3aaf63681a0557b))
* **release-ci:** 修复无依赖发布快照同步 ([a5c954a](https://github.com/SilentFlower/flower-trellis/commit/a5c954aee20d85d455f74583a0597e6b859223c3))

## [0.6.10-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.2...v0.6.10-beta.3) (2026-09-23)


### ✨ 新功能 Features

* **aliyun-ops:** 集成 ACK Workbench 只读查询 ([224ef02](https://github.com/SilentFlower/flower-trellis/commit/224ef029beb82e032bb4e336bdc7febe29a96982))
* **session:** 精简 SessionStart 开场注入 ([2b68c13](https://github.com/SilentFlower/flower-trellis/commit/2b68c1367199cdb3254d0adc639db20cc0b2b648))
* **task:** 重构 Close 与物理 GC 生命周期 ([20c14f0](https://github.com/SilentFlower/flower-trellis/commit/20c14f032825eac226887c4334ef6e6e69ffc3dd))


### 🐛 修复 Bug Fixes

* **aliyun-ops:** 完善 SLS 引导与跨平台回归 ([e146855](https://github.com/SilentFlower/flower-trellis/commit/e146855122f91ef48c1155baf3aaf63681a0557b))

## [0.6.10-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.1...v0.6.10-beta.2) (2026-09-17)


### 🐛 修复 Bug Fixes

* **workflow:** 阻止新会话继承旧任务 ([156e63f](https://github.com/SilentFlower/flower-trellis/commit/156e63f668d94d0a35f5f15c9b98998f4cddd411))

## [0.6.10-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.10-beta.0...v0.6.10-beta.1) (2026-09-17)


### ✨ 新功能 Features

* **hooks:** 优化 workflow-state 条件注入 ([ecd9555](https://github.com/SilentFlower/flower-trellis/commit/ecd9555f9c8959a3f3c862f9cda8bf8e7153fbd5))

## [0.6.10-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.6.9...v0.6.10-beta.0) (2026-09-17)


### 🧰 维护 Maintenance

* 以 `0.6.9` 正式版为基线，包含升级性能优化、Windows 更新退出与跨平台兼容修复，发布到 `beta` 通道，供持续使用 beta 的用户升级。

## [0.6.9](https://github.com/SilentFlower/flower-trellis/compare/v0.6.8...v0.6.9) (2026-09-17)


### 🐛 修复 Bug Fixes

* **ci:** 修复跨平台初始化、检出与迁移兼容 ([a06facc](https://github.com/SilentFlower/flower-trellis/commit/a06faccdcd7a6e8bd1829f4b41d35c252e814dd5))
* **ci:** 补齐原生依赖构建并修正 Windows 迁移夹具 ([99ff392](https://github.com/SilentFlower/flower-trellis/commit/99ff392299612912c028686ff9b3c7204bf67aec))
* **cli:** 修复 Windows 非交互完成后挂起 ([8c71a2b](https://github.com/SilentFlower/flower-trellis/commit/8c71a2b393288b1d7b5530c3d91510d72992fbc1))
* **compat:** 修复 Windows/Linux Python 运行与跨平台回归 ([311c4ea](https://github.com/SilentFlower/flower-trellis/commit/311c4eac99c7fd9269f62d2b10a36fdda7618b40))
* **hooks:** 修复跨平台 SessionStart 分段注入 ([5f6a0d4](https://github.com/SilentFlower/flower-trellis/commit/5f6a0d4325e6e8e4d39f230c7ac3a1de9fd0c9af))
* **test:** 修复 SessionStart CI 对本地身份文件的依赖 ([28d8bcf](https://github.com/SilentFlower/flower-trellis/commit/28d8bcff8bdde2dbcb0b37468ec3937e9d17d543))
* **update:** 修复共享超时状态与 PTY 受管提示 ([7c2c4dc](https://github.com/SilentFlower/flower-trellis/commit/7c2c4dc8a25c755cfd79864e80bd4a8305f362f5))


### ⚡ 性能 Performance

* **update:** 缩短升级等待并补充阶段耗时诊断 ([94788f4](https://github.com/SilentFlower/flower-trellis/commit/94788f4023b2af047e71b4689bc3716bed32fd21))


### 📝 文档 Docs

* **spec:** 要求跨平台脚本和指令通过 GitHub Actions 验收 ([87aa9b8](https://github.com/SilentFlower/flower-trellis/commit/87aa9b8936167d422f3752d4bb9f5cd958a41471))

## [0.6.9-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.6.8...v0.6.9-beta.0) (2026-09-16)


### 🧰 维护 Maintenance

* 以 `0.6.8` 正式版为基线，延续全部修复（包括 Windows 更新检查入口与路径参数修复），发布到 `beta` 通道，供持续使用 beta 的用户升级。
## [0.6.8](https://github.com/SilentFlower/flower-trellis/compare/v0.6.7...v0.6.8) (2026-09-16)


### 🐛 修复 Bug Fixes

* **trellis:** 减少重复确认与输出，修复技能之间的流程衔接 ([01f79eb](https://github.com/SilentFlower/flower-trellis/commit/01f79eb94dc61b1283f35187b1756f0d2fbe1206))
  - **任务 Brief**：避免进入实现或恢复会话时重复展示、确认已批准的内容。
  - **任务恢复**：Start 统一交给 Continue 恢复进度，复用已加载的有效上下文。
  - **收尾提交**：归档与会话日志合并为一次精确提交，保留原有自动推送条件。
  - **输出精简**：Push 成功后简要显示结果；Check-All 的问题处置选项只展示一次。
  - **规范更新**：统一 Check-All、Update-Spec 和 Break-Loop 的承接规则；已有规范覆盖时允许无需修改。
  - **需求处理**：修正 PRD 创建顺序、需求准确性与覆盖率检查方向，避免把必要的实现细节误判为需求扩张。
  - **平台与入口**：创建命令时遵循实际平台目录；修正普通检查和软件发版的入口指引。
* **auto-loop:** 同步恢复自纠与回归验证 ([288bd9f](https://github.com/SilentFlower/flower-trellis/commit/288bd9f1fd029203243cc41cb8bdf7858d831c77))
* **auto-loop:** 同步框架冲突修复与回归验证 ([f240a17](https://github.com/SilentFlower/flower-trellis/commit/f240a172d16abb6e7826b4ae79e37d8ce9ff5fcc))
* **check-all:** 同步报告落盘规则与规范 ([0477456](https://github.com/SilentFlower/flower-trellis/commit/04774560d8cde20b6bb6abe025bcaa0bf1bb5514))
* **codex:** 强化 Astra 工作流确认边界 ([fd14a49](https://github.com/SilentFlower/flower-trellis/commit/fd14a49df6f5086b3097a06a1d1355fd7e0a6915))
* **hooks:** 修复 Windows 更新检查入口与路径参数 ([ed7e68f](https://github.com/SilentFlower/flower-trellis/commit/ed7e68f0cfac6cead9c88817d82ab795450bd724))
* **push:** 同步保留变更展示与落盘规则 ([9bcd747](https://github.com/SilentFlower/flower-trellis/commit/9bcd74761777f108be0a7286f0e253c06b0cb0ba))
* **skills:** 迁移通用技能到共享 agents 目录 ([7ebdf05](https://github.com/SilentFlower/flower-trellis/commit/7ebdf0560ccc53ecd252f6e8b259d417d0a53d78))
* **trellis:** 同步风险展示优化与回归验证 ([07f17a8](https://github.com/SilentFlower/flower-trellis/commit/07f17a8ea40c72fe62d3c99ffef37beb36c06101))


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 0.6.7 与插件安装记录 ([690f1b4](https://github.com/SilentFlower/flower-trellis/commit/690f1b4e87d4bffdb02800e576acf882382de566))
* **trellis:** 同步 Flower 0.6.8-beta.0 安装记录 ([2ea16ed](https://github.com/SilentFlower/flower-trellis/commit/2ea16ed3f0ddfe8a7d34d1b132fb3cb55d419344))

## [0.6.8-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.6.8-beta.1...v0.6.8-beta.2) (2026-09-15)


### 🐛 修复 Bug Fixes

* **auto-loop:** 同步恢复自纠与回归验证 ([288bd9f](https://github.com/SilentFlower/flower-trellis/commit/288bd9f1fd029203243cc41cb8bdf7858d831c77))
* **auto-loop:** 同步框架冲突修复与回归验证 ([f240a17](https://github.com/SilentFlower/flower-trellis/commit/f240a172d16abb6e7826b4ae79e37d8ce9ff5fcc))
* **codex:** 强化 Astra 工作流确认边界 ([fd14a49](https://github.com/SilentFlower/flower-trellis/commit/fd14a49df6f5086b3097a06a1d1355fd7e0a6915))
* **trellis:** 同步风险展示优化与回归验证 ([07f17a8](https://github.com/SilentFlower/flower-trellis/commit/07f17a8ea40c72fe62d3c99ffef37beb36c06101))

## [0.6.8-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.8-beta.0...v0.6.8-beta.1) (2026-09-10)


### 🐛 修复 Bug Fixes

* **trellis:** 减少重复确认与输出，修复技能之间的流程衔接 ([01f79eb](https://github.com/SilentFlower/flower-trellis/commit/01f79eb94dc61b1283f35187b1756f0d2fbe1206))
  - **任务 Brief**：避免进入实现或恢复会话时重复展示、确认已批准的内容。
  - **任务恢复**：Start 统一交给 Continue 恢复进度，复用已加载的有效上下文。
  - **收尾提交**：归档与会话日志合并为一次精确提交，保留原有自动推送条件。
  - **输出精简**：Push 成功后简要显示结果；Check-All 的问题处置选项只展示一次。
  - **规范更新**：统一 Check-All、Update-Spec 和 Break-Loop 的承接规则；已有规范覆盖时允许无需修改。
  - **需求处理**：修正 PRD 创建顺序、需求准确性与覆盖率检查方向，避免把必要的实现细节误判为需求扩张。
  - **平台与入口**：创建命令时遵循实际平台目录；修正普通检查和软件发版的入口指引。


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 0.6.8-beta.0 安装记录 ([2ea16ed](https://github.com/SilentFlower/flower-trellis/commit/2ea16ed3f0ddfe8a7d34d1b132fb3cb55d419344))

## [0.6.8-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.6.7...v0.6.8-beta.0) (2026-09-10)


### 🐛 修复 Bug Fixes

* **check-all:** 同步报告落盘规则与规范 ([0477456](https://github.com/SilentFlower/flower-trellis/commit/04774560d8cde20b6bb6abe025bcaa0bf1bb5514))
* **push:** 同步保留变更展示与落盘规则 ([9bcd747](https://github.com/SilentFlower/flower-trellis/commit/9bcd74761777f108be0a7286f0e253c06b0cb0ba))
* **skills:** 迁移通用技能到共享 agents 目录 ([7ebdf05](https://github.com/SilentFlower/flower-trellis/commit/7ebdf0560ccc53ecd252f6e8b259d417d0a53d78))


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 0.6.7 与插件安装记录 ([690f1b4](https://github.com/SilentFlower/flower-trellis/commit/690f1b4e87d4bffdb02800e576acf882382de566))

## [0.6.7](https://github.com/SilentFlower/flower-trellis/compare/v0.6.6...v0.6.7) (2026-09-07)


### ✨ 新功能 Features

* **bootstrap:** 完善团队版本记录与 CLI 安装引导 ([e86217c](https://github.com/SilentFlower/flower-trellis/commit/e86217c5a121b35509ad972540c2c0adf3763b64))


### 🐛 修复 Bug Fixes

* **worktree:** 补齐 Flower 安装记录继承与版本诊断 ([17ad63e](https://github.com/SilentFlower/flower-trellis/commit/17ad63efd9f56ecf491c9402ef92469c70db3ea1))


### ♻️ 重构 Refactor

* **check-all:** 同步检查优化与回归验证 ([1409d42](https://github.com/SilentFlower/flower-trellis/commit/1409d421884cfe35a95342b6e68b3b7b80496e29))


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 0.6.6 工作流与 hooks ([11ae2b9](https://github.com/SilentFlower/flower-trellis/commit/11ae2b96b543da1a01e8a1871471d0752f1a04af))
* **trellis:** 同步本地安装产物与 Flower 记录 ([5a78ca0](https://github.com/SilentFlower/flower-trellis/commit/5a78ca01434e26287caaed8b3e68321a1efd7cc7))

## [0.6.6](https://github.com/SilentFlower/flower-trellis/compare/v0.6.5...v0.6.6) (2026-09-07)


### 🐛 修复 Bug Fixes

* **codex:** 明确 Astra 规划授权边界 ([07428f8](https://github.com/SilentFlower/flower-trellis/commit/07428f8c4406449656edfe2e6dd6463d4540370a))

## [0.6.5](https://github.com/SilentFlower/flower-trellis/compare/v0.6.4...v0.6.5) (2026-09-05)


### ✨ 新功能 Features

* **cli:** 优化调用契约与帮助体验 ([b7a39db](https://github.com/SilentFlower/flower-trellis/commit/b7a39dbda2042643c3e15dd47caebe7c83242548))
* **codex:** 为 Astra 添加 SessionStart 工作流提示 ([1d79835](https://github.com/SilentFlower/flower-trellis/commit/1d79835f4bea1782f5774ff8c14a6263742b1677))
* **telemetry:** 采集平台活跃与核心操作质量 ([08598bf](https://github.com/SilentFlower/flower-trellis/commit/08598bf26638567b9183150d7c258e2f801046a4))


### 🐛 修复 Bug Fixes

* **hooks:** 分段注入启动上下文并保留额度 ([5eaf6af](https://github.com/SilentFlower/flower-trellis/commit/5eaf6afd7c7b088e8421f3b176d0d79ccb9cdba2))
* **plugin:** 兼容旧 RD Guide 离线升级 ([fcec390](https://github.com/SilentFlower/flower-trellis/commit/fcec3905629dd31bc3f113ac28bf64139311324e))

## [0.6.4](https://github.com/SilentFlower/flower-trellis/compare/v0.6.3...v0.6.4) (2026-08-28)


### 🐛 修复 Bug Fixes

* **plugin:** 支持离线冻结未更新的外部 Plugin ([6210cfa](https://github.com/SilentFlower/flower-trellis/commit/6210cfae8d459a3e7b105043e4ecbc23d1b5bed9))

## [0.6.3](https://github.com/SilentFlower/flower-trellis/compare/v0.6.2...v0.6.3) (2026-08-28)


### ✨ 新功能 Features

* **plugin:** 对齐 RD Guide 的 Marketplace 包模型 ([e399d6e](https://github.com/SilentFlower/flower-trellis/commit/e399d6e70042256258431a4629f5efa15ba2f417))
* **plugin:** 支持在非 Trellis 项目中管理通用 Skill ([0a9cd62](https://github.com/SilentFlower/flower-trellis/commit/0a9cd62ff3cd37971f5d65ea8500e4f51ed3a280))
* **plugin:** 复用 GitLab 全局凭据 ([a3c6b16](https://github.com/SilentFlower/flower-trellis/commit/a3c6b1616b123ff0f7328ce5b2eace5eb631ae5b))
* **plugin:** 支持 Marketplace Skill 子集选择 ([6406ccb](https://github.com/SilentFlower/flower-trellis/commit/6406ccbdbe982a885069a6a4af133fc132565a1c))


### 🐛 修复 Bug Fixes

* **plugin:** 加速 GitLab RD Guide Skill 清单读取 ([8bd1eac](https://github.com/SilentFlower/flower-trellis/commit/8bd1eac86ac32680d52c6fa715ece1b4c4ba99ef))

## [0.6.2](https://github.com/SilentFlower/flower-trellis/compare/v0.6.1...v0.6.2) (2026-08-26)


### 🐛 修复 Bug Fixes

* **flower:** 修正遥测上报地址并忽略上游 npm 升级提示 ([3030472](https://github.com/SilentFlower/flower-trellis/commit/303047282032270267cf3b26ffc20c13f9892324))

## [0.6.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0...v0.6.1) (2026-08-26)


### ✨ 新功能 Features

* **flower:** 同步 Check-All 门禁规则 ([739a07e](https://github.com/SilentFlower/flower-trellis/commit/739a07ee05211ab74a565892d277afb34dc3abdd))
* **flower:** 同步任务完成态与检查报告优化 ([bb364bc](https://github.com/SilentFlower/flower-trellis/commit/bb364bc6af341ec23368ab94b798e677cc9580bb))
* **flower:** 接入 Maven 验证并同步 continue 文案 ([3819d75](https://github.com/SilentFlower/flower-trellis/commit/3819d759ecdd3bf067d02c8eac48d38b787ba037))
* **trellis:** 升级上游至 0.6.14 ([556285b](https://github.com/SilentFlower/flower-trellis/commit/556285b68c5723e13f7d55f4c801022c82e3b011))


### 🐛 修复 Bug Fixes

* **flower:** 同步 completedAt 归档兼容 ([78f715f](https://github.com/SilentFlower/flower-trellis/commit/78f715f3a0f2a9eaf9d0fde07b1f906a6b4548f7))
* **flower:** 同步 Maven 验证修复 ([7d656af](https://github.com/SilentFlower/flower-trellis/commit/7d656af2a7975f7f1ffd5cff307f72cc482e9062))
* **flower:** 同步实现后检查交接规则 ([6ff3e48](https://github.com/SilentFlower/flower-trellis/commit/6ff3e48821c1b5f2bd679440a045fa7fa9a16295))
* **plugin:** 恢复 rd-guide 内置来源 ref ([c399f86](https://github.com/SilentFlower/flower-trellis/commit/c399f868a6ea96bf1beca616dc9548ef9a86bfb0))
* **telemetry:** 更新安装监控上报地址 ([53d8b79](https://github.com/SilentFlower/flower-trellis/commit/53d8b79b374db095094f0fe8b107d54719d1c94f))
* **telemetry:** 补全开发者身份回退 ([1f95dfe](https://github.com/SilentFlower/flower-trellis/commit/1f95dfea26ce8117e437d973369ad6140fa17843))


### ♻️ 重构 Refactor

* **flower:** 同步 Push 输出模板分层 ([b340825](https://github.com/SilentFlower/flower-trellis/commit/b340825036a782679e14f74f8064664966f0a1bf))


### 📝 文档 Docs

* 更新开发日志 ([29cdbc0](https://github.com/SilentFlower/flower-trellis/commit/29cdbc0dd0f7cf323f714f08270d08ef5dd8a107))

## [0.6.1-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.6.1-beta.4...v0.6.1-beta.5) (2026-08-19)


### 🐛 修复 Bug Fixes

* **plugin:** 恢复 rd-guide 内置来源 ref ([c399f86](https://github.com/SilentFlower/flower-trellis/commit/c399f868a6ea96bf1beca616dc9548ef9a86bfb0))
* **telemetry:** 更新安装监控上报地址 ([53d8b79](https://github.com/SilentFlower/flower-trellis/commit/53d8b79b374db095094f0fe8b107d54719d1c94f))

## [0.6.1-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.6.1-beta.3...v0.6.1-beta.4) (2026-08-17)


### ✨ 新功能 Features

* **flower:** 同步 Check-All 门禁规则 ([739a07e](https://github.com/SilentFlower/flower-trellis/commit/739a07ee05211ab74a565892d277afb34dc3abdd))


### 🐛 修复 Bug Fixes

* **flower:** 同步 completedAt 归档兼容 ([78f715f](https://github.com/SilentFlower/flower-trellis/commit/78f715f3a0f2a9eaf9d0fde07b1f906a6b4548f7))

## [0.6.1-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.6.1-beta.2...v0.6.1-beta.3) (2026-08-16)


### 🐛 修复 Bug Fixes

* **flower:** 同步实现后检查交接规则 ([6ff3e48](https://github.com/SilentFlower/flower-trellis/commit/6ff3e48821c1b5f2bd679440a045fa7fa9a16295))

## [0.6.1-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.6.1-beta.1...v0.6.1-beta.2) (2026-08-13)


### ✨ 新功能 Features

* **flower:** 接入 Maven 验证并同步 continue 文案 ([3819d75](https://github.com/SilentFlower/flower-trellis/commit/3819d759ecdd3bf067d02c8eac48d38b787ba037))


### 🐛 修复 Bug Fixes

* **flower:** 同步 Maven 验证修复 ([7d656af](https://github.com/SilentFlower/flower-trellis/commit/7d656af2a7975f7f1ffd5cff307f72cc482e9062))


### 📝 文档 Docs

* 更新开发日志 ([29cdbc0](https://github.com/SilentFlower/flower-trellis/commit/29cdbc0dd0f7cf323f714f08270d08ef5dd8a107))

## [0.6.1-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.1-beta.0...v0.6.1-beta.1) (2026-08-12)


### ✨ 新功能 Features

* **flower:** 同步任务完成态与检查报告优化 ([bb364bc](https://github.com/SilentFlower/flower-trellis/commit/bb364bc6af341ec23368ab94b798e677cc9580bb))

## [0.6.1-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0...v0.6.1-beta.0) (2026-08-12)


### ✨ 新功能 Features

* **trellis:** 升级上游至 0.6.14 ([556285b](https://github.com/SilentFlower/flower-trellis/commit/556285b68c5723e13f7d55f4c801022c82e3b011))


### 🐛 修复 Bug Fixes

* **telemetry:** 补全开发者身份回退 ([1f95dfe](https://github.com/SilentFlower/flower-trellis/commit/1f95dfea26ce8117e437d973369ad6140fa17843))


### ♻️ 重构 Refactor

* **flower:** 同步 Push 输出模板分层 ([b340825](https://github.com/SilentFlower/flower-trellis/commit/b340825036a782679e14f74f8064664966f0a1bf))

## [0.6.0](https://github.com/SilentFlower/flower-trellis/compare/v0.5.5...v0.6.0) (2026-08-07)


### ✨ 新功能 Features

* **auto-loop:** 打通本地提交到归档的生命周期断链 ([3abbd94](https://github.com/SilentFlower/flower-trellis/commit/3abbd9410edc4bff7997e2f06e6406b0adb19c1f))
* **auto-loop:** 支持依赖型多仓提交 ([618cfae](https://github.com/SilentFlower/flower-trellis/commit/618cfaef5fd8bff9f45122b424b4cec1b82a7874))
* **check-all:** 同步 Check-All fact-status 文档修复规则 ([8b48a5c](https://github.com/SilentFlower/flower-trellis/commit/8b48a5c5b074ad614351726a85525853352da990))
* **check-all:** 同步判定契约与专项验证 ([f930148](https://github.com/SilentFlower/flower-trellis/commit/f930148c47b16af98290f6ce1d7a29cd2e2d72ea))
* **cli:** status/enable/disable 提升为顶层命令 ([5b74c62](https://github.com/SilentFlower/flower-trellis/commit/5b74c62a296c2d962a61d68e3b67508f9f9b4964))
* **common:** 升级 humanize-writing 去 AI 味流程 ([c02910c](https://github.com/SilentFlower/flower-trellis/commit/c02910c0e9bb7f31c221f0f927df2254309f8e92))
* **guard:** 新增输出模板渲染契约守卫并修复 hook 测试环境隔离 ([49865c1](https://github.com/SilentFlower/flower-trellis/commit/49865c1cad14977d3aed45d81a8aeca4cb53f244))
* **guard:** 输出模板守卫补齐语义级检测并同步渲染契约 spec ([4877436](https://github.com/SilentFlower/flower-trellis/commit/48774369718911b708be2c8eaf4462ca03a0d996))
* **skill-garden:** 将 DMS、SLS、MSE/Nacos 整合为阿里云运维查询 Skill ([44ba195](https://github.com/SilentFlower/flower-trellis/commit/44ba195a5cbc8943fe0f38bbcff94ae4d940791e))
* **skill:** 集成阿里云 DMS 查询 Skill ([a582d1c](https://github.com/SilentFlower/flower-trellis/commit/a582d1cc45ea38b8288b75bd4511f378eb5997a2))
* **skill:** 集成阿里云 SLS 查询 ([b8c611f](https://github.com/SilentFlower/flower-trellis/commit/b8c611fd5b8cc2369843401eb5fce8d7643a3769))
* **telemetry:** 添加匿名安装遥测 ([dbc6ab2](https://github.com/SilentFlower/flower-trellis/commit/dbc6ab24289f502fd0a66bf0a71e3da0d1700213))
* **trellis:** 将 Check-All 可选问题收敛为统一兜底分类 ([eda90ec](https://github.com/SilentFlower/flower-trellis/commit/eda90ecc3fd3e92317cb15f054f837900fb2467e))
* **trellis:** 支持接受 Check-All 检查风险 ([589dd9a](https://github.com/SilentFlower/flower-trellis/commit/589dd9ad14e0755ea47da46345f14567b1632285))
* **trellis:** 新增 Check-All 可选问题分类 ([839904e](https://github.com/SilentFlower/flower-trellis/commit/839904e3d584f3f71190d95fb623612673f9b210))
* **trellis:** 新增 linked worktree 入口准备能力 ([5af8e7a](https://github.com/SilentFlower/flower-trellis/commit/5af8e7ad3f5fcbe839a27fd518a4d0341da9bc5d))
* **trellis:** 新增 Trellis 项目级关闭与恢复能力 ([a27b5c2](https://github.com/SilentFlower/flower-trellis/commit/a27b5c2966a29f394d1dc98341e4c3be5ac7a030))
* **update:** 增加启动更新提示节流控制 ([d341841](https://github.com/SilentFlower/flower-trellis/commit/d34184194e260359a427da72205621579577ab65))
* **update:** 新增对话内 Flower 手动升级入口 ([b1df949](https://github.com/SilentFlower/flower-trellis/commit/b1df949cfc42bee5fd2d2b98fef5dd2870386bbb))
* **workflow:** 集成稳定无任务完成流程 ([a4a02c0](https://github.com/SilentFlower/flower-trellis/commit/a4a02c068b95c2949de355fe2b7394e099b9a114))
* **worktree:** 完善多仓预检与会话交接 ([362d42c](https://github.com/SilentFlower/flower-trellis/commit/362d42c4d78e3bd544554975c10fa2db3b1d9729))
* **worktree:** 让 Trellis worktree 状态按分支隔离 ([dde2fbb](https://github.com/SilentFlower/flower-trellis/commit/dde2fbb792714f326d9f48a85e055229eb4bd4bb))
* 升级 Patch Engine 适配 Trellis 0.6.12 ([3b1a32e](https://github.com/SilentFlower/flower-trellis/commit/3b1a32e1bdf6d532b467e786df5c0c5ff69e6f85))


### 🐛 修复 Bug Fixes

* **plugin:** 修复 GitLab 私有来源安装 ([4ba3cf6](https://github.com/SilentFlower/flower-trellis/commit/4ba3cf610f8fef99ef0297654d1859510be8f07e))
* **plugin:** 修复 Plugin 管理器加载、预览噪音与更新链路 ([ee45d43](https://github.com/SilentFlower/flower-trellis/commit/ee45d433810c2eca90a6622bd7b5cca56b7bb027))
* **plugin:** 受管目录漂移判定与内容投影忽略运行时字节码缓存 ([29c5e76](https://github.com/SilentFlower/flower-trellis/commit/29c5e762040cb1eea18781d85dc153bf1fa1ac27))
* **telemetry:** 将匿名遥测上报默认超时延长至 10 秒 ([5397204](https://github.com/SilentFlower/flower-trellis/commit/539720442676bca21b1d31662d28fbdf2aa9cb6d))
* **trellis:** 同步 untracked_flow 入口限制 ([4732835](https://github.com/SilentFlower/flower-trellis/commit/47328352035b9d4c5e9972a95dd457e4d7eb9217))
* **trellis:** 衔接 untracked 检查、规范更新和推送链路 ([9f1e3b1](https://github.com/SilentFlower/flower-trellis/commit/9f1e3b16af627b9c95a373047a146d07c6ecda72))
* **workflow:** 恢复内置 Plan Mode 禁令并加防回归断言 ([6da9021](https://github.com/SilentFlower/flower-trellis/commit/6da9021a4e36d7fc5913e52259094037080b704b))
* 修复 Skill-Garden update 平台状态污染 ([787d4c7](https://github.com/SilentFlower/flower-trellis/commit/787d4c797834b4a0bb909e4eb20afe0be281fde1))
* 同步 Trellis 0.6.12 工作流修复 ([239ce16](https://github.com/SilentFlower/flower-trellis/commit/239ce1688d8d13af6cef2bfe64a5d8d1b5226136))
* 同步简化 untracked 流程与 Push 路由 ([26ce73a](https://github.com/SilentFlower/flower-trellis/commit/26ce73a0a9a5dbcc3b8a623ca08b062a54a1e810))
* 完善 Trellis 0.6.12 升级与平台适配 ([aefda43](https://github.com/SilentFlower/flower-trellis/commit/aefda431e4af59e15afbad4d98a598522b7916bc))


### 📝 文档 Docs

* **spec:** 固化能力守恒的上下文控制契约 ([dd7af55](https://github.com/SilentFlower/flower-trellis/commit/dd7af5572455e08c47259ee7a4b2a4bcbd8cdd02))

## [0.6.0-beta.9](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.8...v0.6.0-beta.9) (2026-08-07)


### ✨ 新功能 Features

* **auto-loop:** 打通本地提交到归档的生命周期断链 ([3abbd94](https://github.com/SilentFlower/flower-trellis/commit/3abbd9410edc4bff7997e2f06e6406b0adb19c1f))
* **cli:** status/enable/disable 提升为顶层命令 ([5b74c62](https://github.com/SilentFlower/flower-trellis/commit/5b74c62a296c2d962a61d68e3b67508f9f9b4964))
* **guard:** 新增输出模板渲染契约守卫并修复 hook 测试环境隔离 ([49865c1](https://github.com/SilentFlower/flower-trellis/commit/49865c1cad14977d3aed45d81a8aeca4cb53f244))
* **guard:** 输出模板守卫补齐语义级检测并同步渲染契约 spec ([4877436](https://github.com/SilentFlower/flower-trellis/commit/48774369718911b708be2c8eaf4462ca03a0d996))


### 🐛 修复 Bug Fixes

* **plugin:** 受管目录漂移判定与内容投影忽略运行时字节码缓存 ([29c5e76](https://github.com/SilentFlower/flower-trellis/commit/29c5e762040cb1eea18781d85dc153bf1fa1ac27))
* **workflow:** 恢复内置 Plan Mode 禁令并加防回归断言 ([6da9021](https://github.com/SilentFlower/flower-trellis/commit/6da9021a4e36d7fc5913e52259094037080b704b))

## [0.6.0-beta.8](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.7...v0.6.0-beta.8) (2026-08-06)


### ✨ 新功能 Features

* **worktree:** 完善多仓预检与会话交接 ([362d42c](https://github.com/SilentFlower/flower-trellis/commit/362d42c4d78e3bd544554975c10fa2db3b1d9729))


### 🐛 修复 Bug Fixes

* **plugin:** 修复 Plugin 管理器加载、预览噪音与更新链路 ([ee45d43](https://github.com/SilentFlower/flower-trellis/commit/ee45d433810c2eca90a6622bd7b5cca56b7bb027))

## [0.6.0-beta.7](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.6...v0.6.0-beta.7) (2026-08-06)


### ✨ 新功能 Features

* **trellis:** 支持接受 Check-All 检查风险 ([589dd9a](https://github.com/SilentFlower/flower-trellis/commit/589dd9ad14e0755ea47da46345f14567b1632285))


### 🐛 修复 Bug Fixes

* **plugin:** 修复 GitLab 私有来源安装 ([4ba3cf6](https://github.com/SilentFlower/flower-trellis/commit/4ba3cf610f8fef99ef0297654d1859510be8f07e))

## [0.6.0-beta.6](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.5...v0.6.0-beta.6) (2026-08-05)


### ✨ 新功能 Features

* **skill-garden:** 将 DMS、SLS、MSE/Nacos 整合为阿里云运维查询 Skill ([44ba195](https://github.com/SilentFlower/flower-trellis/commit/44ba195a5cbc8943fe0f38bbcff94ae4d940791e))
* **skill:** 集成阿里云 DMS 查询 Skill ([a582d1c](https://github.com/SilentFlower/flower-trellis/commit/a582d1cc45ea38b8288b75bd4511f378eb5997a2))
* **trellis:** 将 Check-All 可选问题收敛为统一兜底分类 ([eda90ec](https://github.com/SilentFlower/flower-trellis/commit/eda90ecc3fd3e92317cb15f054f837900fb2467e))
* **trellis:** 新增 Check-All 可选问题分类 ([839904e](https://github.com/SilentFlower/flower-trellis/commit/839904e3d584f3f71190d95fb623612673f9b210))
* **trellis:** 新增 Trellis 项目级关闭与恢复能力 ([a27b5c2](https://github.com/SilentFlower/flower-trellis/commit/a27b5c2966a29f394d1dc98341e4c3be5ac7a030))
* **worktree:** 让 Trellis worktree 状态按分支隔离 ([dde2fbb](https://github.com/SilentFlower/flower-trellis/commit/dde2fbb792714f326d9f48a85e055229eb4bd4bb))

## [0.6.0-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.4...v0.6.0-beta.5) (2026-08-04)


### ✨ 新功能 Features

* **update:** 新增对话内 Flower 手动升级入口 ([b1df949](https://github.com/SilentFlower/flower-trellis/commit/b1df949cfc42bee5fd2d2b98fef5dd2870386bbb))

## [0.6.0-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.3...v0.6.0-beta.4) (2026-08-04)


### ✨ 新功能 Features

* **common:** 升级 humanize-writing 去 AI 味流程 ([c02910c](https://github.com/SilentFlower/flower-trellis/commit/c02910c0e9bb7f31c221f0f927df2254309f8e92))
* **trellis:** 新增 linked worktree 入口准备能力 ([5af8e7a](https://github.com/SilentFlower/flower-trellis/commit/5af8e7ad3f5fcbe839a27fd518a4d0341da9bc5d))

## [0.6.0-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.2...v0.6.0-beta.3) (2026-08-04)


### ✨ 新功能 Features

* **check-all:** 同步 Check-All fact-status 文档修复规则 ([8b48a5c](https://github.com/SilentFlower/flower-trellis/commit/8b48a5c5b074ad614351726a85525853352da990))
* **update:** 增加启动更新提示节流控制 ([d341841](https://github.com/SilentFlower/flower-trellis/commit/d34184194e260359a427da72205621579577ab65))


### 🐛 修复 Bug Fixes

* **trellis:** 同步 untracked_flow 入口限制 ([4732835](https://github.com/SilentFlower/flower-trellis/commit/47328352035b9d4c5e9972a95dd457e4d7eb9217))
* **trellis:** 衔接 untracked 检查、规范更新和推送链路 ([9f1e3b1](https://github.com/SilentFlower/flower-trellis/commit/9f1e3b16af627b9c95a373047a146d07c6ecda72))

## [0.6.0-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.1...v0.6.0-beta.2) (2026-08-03)


### 🐛 修复 Bug Fixes

* 修复 Skill-Garden update 平台状态污染 ([787d4c7](https://github.com/SilentFlower/flower-trellis/commit/787d4c797834b4a0bb909e4eb20afe0be281fde1))

## [0.6.0-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.6.0-beta.0...v0.6.0-beta.1) (2026-08-03)


### 🐛 修复 Bug Fixes

* 同步简化 untracked 流程与 Push 路由 ([26ce73a](https://github.com/SilentFlower/flower-trellis/commit/26ce73a0a9a5dbcc3b8a623ca08b062a54a1e810))

## [0.6.0-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.5.6-beta.1...v0.6.0-beta.0) (2026-08-03)


### ✨ 新功能 Features

* 升级 Patch Engine 适配 Trellis 0.6.12 ([3b1a32e](https://github.com/SilentFlower/flower-trellis/commit/3b1a32e1bdf6d532b467e786df5c0c5ff69e6f85))


### 🐛 修复 Bug Fixes

* 同步 Trellis 0.6.12 工作流修复 ([239ce16](https://github.com/SilentFlower/flower-trellis/commit/239ce1688d8d13af6cef2bfe64a5d8d1b5226136))
* 完善 Trellis 0.6.12 升级与平台适配 ([aefda43](https://github.com/SilentFlower/flower-trellis/commit/aefda431e4af59e15afbad4d98a598522b7916bc))

## [0.5.6-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.5.6-beta.0...v0.5.6-beta.1) (2026-08-01)


### 🐛 修复 Bug Fixes

* **telemetry:** 将匿名遥测上报默认超时延长至 10 秒 ([5397204](https://github.com/SilentFlower/flower-trellis/commit/539720442676bca21b1d31662d28fbdf2aa9cb6d))

## [0.5.6-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.5.5...v0.5.6-beta.0) (2026-07-31)


### ✨ 新功能 Features

* **auto-loop:** 支持依赖型多仓提交 ([618cfae](https://github.com/SilentFlower/flower-trellis/commit/618cfaef5fd8bff9f45122b424b4cec1b82a7874))
* **skill:** 集成阿里云 SLS 查询 ([b8c611f](https://github.com/SilentFlower/flower-trellis/commit/b8c611fd5b8cc2369843401eb5fce8d7643a3769))
* **telemetry:** 添加匿名安装遥测 ([dbc6ab2](https://github.com/SilentFlower/flower-trellis/commit/dbc6ab24289f502fd0a66bf0a71e3da0d1700213))
* **workflow:** 集成稳定无任务完成流程 ([a4a02c0](https://github.com/SilentFlower/flower-trellis/commit/a4a02c068b95c2949de355fe2b7394e099b9a114))

## [0.5.5](https://github.com/SilentFlower/flower-trellis/compare/v0.5.4...v0.5.5) (2026-07-29)


### 🐛 修复 Bug Fixes

* **cli:** 修复 Windows PTY 交互状态泄漏 ([e14ffc9](https://github.com/SilentFlower/flower-trellis/commit/e14ffc922e052120a0b0993420e0b2bb5c11a8f2))
* **cli:** 修复 Windows 完成页退出挂起 ([ae2fd30](https://github.com/SilentFlower/flower-trellis/commit/ae2fd30ed9e0f378ec34a60ad1167766979539ce))

## [0.5.4](https://github.com/SilentFlower/flower-trellis/compare/v0.5.3...v0.5.4) (2026-07-29)


### ✨ 新功能 Features

* **cli:** 优化 init 与 update 交互体验 ([1248456](https://github.com/SilentFlower/flower-trellis/commit/12484563bb9f5b7f6842879c38adca02c9697584))
* **craft-rpa:** 同步网络采集与页面控制升级 ([4827e20](https://github.com/SilentFlower/flower-trellis/commit/4827e2043a2123ba331ff82c0b59ce03cbb29f6c))


### 🐛 修复 Bug Fixes

* **workflow:** 防止发布请求误触 trellis-release ([e3e4add](https://github.com/SilentFlower/flower-trellis/commit/e3e4addd953059bdaa5135ac527432f4c0f8838a))

## [0.5.3](https://github.com/SilentFlower/flower-trellis/compare/v0.5.2...v0.5.3) (2026-07-29)


### 🐛 修复 Bug Fixes

* **plugin:** 修复 Craft RPA 运行时软链重放 ([3a68641](https://github.com/SilentFlower/flower-trellis/commit/3a686414c0941ca365b9443328064ab6143cd6f8))

## [0.5.2](https://github.com/SilentFlower/flower-trellis/compare/v0.5.1...v0.5.2) (2026-07-29)


### ✨ 新功能 Features

* **0.6:** 同步 Push 门禁与意图识别 ([8abf3b1](https://github.com/SilentFlower/flower-trellis/commit/8abf3b1439d7a5dd2af0d698c4094aa6c7207fb3))
* **brief:** 同步 Brief 显式预授权流程 ([7c179af](https://github.com/SilentFlower/flower-trellis/commit/7c179affd7389cac053d28104e0d624773159c72))
* **spec-router:** 同步章节感知加载能力 ([0d51a24](https://github.com/SilentFlower/flower-trellis/commit/0d51a24e6136bb9b167cd5716eeb9958b5d8412e))
* **trellis:** 补全 Meta 架构并修复 Auto-Loop 自恢复 ([943179f](https://github.com/SilentFlower/flower-trellis/commit/943179f42e3e3d068bf98f8ff60b2aa324acc4dd))
* **plugin:** 建立契约与项目状态存储 ([3c664c3](https://github.com/SilentFlower/flower-trellis/commit/3c664c337806849d7bf040f269eb0f1ebed115f0))
* **plugin:** 支持 GitHub 外部格式与交互来源管理 ([8701039](https://github.com/SilentFlower/flower-trellis/commit/8701039ea8f8018e7e8d017c0ac5f545b9b2549b))
* **plugin:** 新增 GitLab 市场外部来源 ([3688744](https://github.com/SilentFlower/flower-trellis/commit/3688744d7663952d437f4bc4e5c8187798c45453))
* **plugin:** 新增插件能力授权策略 ([32ec993](https://github.com/SilentFlower/flower-trellis/commit/32ec993de77686fb411451c4165ca17367cf5e33))
* **plugin:** 新增插件运行时生命周期 ([0d7c5b1](https://github.com/SilentFlower/flower-trellis/commit/0d7c5b1ae4821e8cbadcd857608399c2e725c560))
* **plugin:** 添加作者工具与 CI 契约 ([4e34b87](https://github.com/SilentFlower/flower-trellis/commit/4e34b878f37fddb3732b2264b90f79b3610c82d0))
* **plugin:** 迁移 skill-garden 到插件运行时 ([2e9fd18](https://github.com/SilentFlower/flower-trellis/commit/2e9fd18123e3164a68971725269619401b2625b4))
* 增加 Check-All 下一步引导 ([fa488f8](https://github.com/SilentFlower/flower-trellis/commit/fa488f83c85983b8b8c545b85e4e42d20b290bdf))


### 🐛 修复 Bug Fixes

* **trellis:** 移除旧更新检查 marker ([a33f376](https://github.com/SilentFlower/flower-trellis/commit/a33f376d7efe15441cba8fbe0b0a67c6f1a15f6c))
* **plugin:** 优化外部来源交互与 archive 安全检测 ([4699a22](https://github.com/SilentFlower/flower-trellis/commit/4699a2211cb280e5a085c852950fda52af28c456))
* **plugin:** 修复远程更新并完成集成验收 ([3db8320](https://github.com/SilentFlower/flower-trellis/commit/3db83208a6da12c3bbcad1730e144271ff02a96a))
* **trellis:** 优化 auto-loop 重试预算与跟踪状态 ([19d7a1a](https://github.com/SilentFlower/flower-trellis/commit/19d7a1ae5302af56085e1053706442ad7cb347b0))
* **trellis:** 支持跳过 Check-All 并修复 update -y ([1bd0a12](https://github.com/SilentFlower/flower-trellis/commit/1bd0a126f91f6b915d2253f1a497bda40fc41edb))
* 修复 Windows Trellis Patch 命令漂移 ([5892e7f](https://github.com/SilentFlower/flower-trellis/commit/5892e7f7629be0a7ee075a3758f594a220c7db1f))


### ♻️ 重构 Refactor

* **trellis:** 拆分 Check-All 检查档位并同步快照 ([ef1a8c4](https://github.com/SilentFlower/flower-trellis/commit/ef1a8c434244c06cf565c449173c6d6763a0a160))


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 0.5.1-beta.1 清单 ([d3dfc27](https://github.com/SilentFlower/flower-trellis/commit/d3dfc2759927b0759b10e2ae246b68438dc3d339))
* **trellis:** 执行 Flower 自更新同步 ([f79ce33](https://github.com/SilentFlower/flower-trellis/commit/f79ce33bcc409129a054f1b59a016cdbe1ea991b))

## [0.5.2-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.5.2-beta.0...v0.5.2-beta.1) (2026-07-29)


### ✨ 新功能 Features

* **0.6:** 同步 Push 门禁与意图识别 ([8abf3b1](https://github.com/SilentFlower/flower-trellis/commit/8abf3b1439d7a5dd2af0d698c4094aa6c7207fb3))
* **brief:** 同步 Brief 显式预授权流程 ([7c179af](https://github.com/SilentFlower/flower-trellis/commit/7c179affd7389cac053d28104e0d624773159c72))
* **spec-router:** 同步章节感知加载能力 ([0d51a24](https://github.com/SilentFlower/flower-trellis/commit/0d51a24e6136bb9b167cd5716eeb9958b5d8412e))
* **trellis:** 补全 Meta 架构并修复 Auto-Loop 自恢复 ([943179f](https://github.com/SilentFlower/flower-trellis/commit/943179f42e3e3d068bf98f8ff60b2aa324acc4dd))


### 🐛 修复 Bug Fixes

* **trellis:** 移除旧更新检查 marker ([a33f376](https://github.com/SilentFlower/flower-trellis/commit/a33f376d7efe15441cba8fbe0b0a67c6f1a15f6c))

## [0.5.2-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.5.1-beta.1...v0.5.2-beta.0) (2026-07-29)


### ✨ 新功能 Features

* **plugin:** 建立契约与项目状态存储 ([3c664c3](https://github.com/SilentFlower/flower-trellis/commit/3c664c337806849d7bf040f269eb0f1ebed115f0))
* **plugin:** 支持 GitHub 外部格式与交互来源管理 ([8701039](https://github.com/SilentFlower/flower-trellis/commit/8701039ea8f8018e7e8d017c0ac5f545b9b2549b))
* **plugin:** 新增 GitLab 市场外部来源 ([3688744](https://github.com/SilentFlower/flower-trellis/commit/3688744d7663952d437f4bc4e5c8187798c45453))
* **plugin:** 新增插件能力授权策略 ([32ec993](https://github.com/SilentFlower/flower-trellis/commit/32ec993de77686fb411451c4165ca17367cf5e33))
* **plugin:** 新增插件运行时生命周期 ([0d7c5b1](https://github.com/SilentFlower/flower-trellis/commit/0d7c5b1ae4821e8cbadcd857608399c2e725c560))
* **plugin:** 添加作者工具与 CI 契约 ([4e34b87](https://github.com/SilentFlower/flower-trellis/commit/4e34b878f37fddb3732b2264b90f79b3610c82d0))
* **plugin:** 迁移 skill-garden 到插件运行时 ([2e9fd18](https://github.com/SilentFlower/flower-trellis/commit/2e9fd18123e3164a68971725269619401b2625b4))
* 增加 Check-All 下一步引导 ([fa488f8](https://github.com/SilentFlower/flower-trellis/commit/fa488f83c85983b8b8c545b85e4e42d20b290bdf))


### 🐛 修复 Bug Fixes

* **plugin:** 优化外部来源交互与 archive 安全检测 ([4699a22](https://github.com/SilentFlower/flower-trellis/commit/4699a2211cb280e5a085c852950fda52af28c456))
* **plugin:** 修复远程更新并完成集成验收 ([3db8320](https://github.com/SilentFlower/flower-trellis/commit/3db83208a6da12c3bbcad1730e144271ff02a96a))
* **trellis:** 优化 auto-loop 重试预算与跟踪状态 ([19d7a1a](https://github.com/SilentFlower/flower-trellis/commit/19d7a1ae5302af56085e1053706442ad7cb347b0))
* **trellis:** 支持跳过 Check-All 并修复 update -y ([1bd0a12](https://github.com/SilentFlower/flower-trellis/commit/1bd0a126f91f6b915d2253f1a497bda40fc41edb))


### ♻️ 重构 Refactor

* **trellis:** 拆分 Check-All 检查档位并同步快照 ([ef1a8c4](https://github.com/SilentFlower/flower-trellis/commit/ef1a8c434244c06cf565c449173c6d6763a0a160))


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 0.5.1-beta.1 清单 ([d3dfc27](https://github.com/SilentFlower/flower-trellis/commit/d3dfc2759927b0759b10e2ae246b68438dc3d339))
* **trellis:** 执行 Flower 自更新同步 ([f79ce33](https://github.com/SilentFlower/flower-trellis/commit/f79ce33bcc409129a054f1b59a016cdbe1ea991b))

## [0.5.1](https://github.com/SilentFlower/flower-trellis/compare/v0.4.11...v0.5.1) (2026-07-28)


### ✨ 新功能 Features

* 将 Workflow Gate 原生融入 Trellis 全流程 ([d20b417](https://github.com/SilentFlower/flower-trellis/commit/d20b417048c438d7611228b6d8f9323b1257a1b8))
  - 将请求路由、任务规划、质量检查、提交发布、auto-loop 与进度恢复等 13 个 Workflow Gate 收敛到对应的原生 phase、state、skill、hook 或 helper。
  - Workflow Hub 缩减为轻量 owner 索引和必要的跨阶段顺序，减少重复规则、上下文占用与后续所有权漂移。
  - 为可确定判断的非法状态增加零副作用硬阻断，并通过 Patch 冲突检查、上下文预算和幂等安装测试保证升级兼容性。
* **0.6:** 统一 Patch Engine 与注入流程 ([db4f943](https://github.com/SilentFlower/flower-trellis/commit/db4f9430dfdafd807726df14c0f0b7b91dcf2b83))
  - 将 0.6 的 Workflow、Skill、Hook 与平台配置统一为 `insert / replace / remove` Patch schema v2。
  - 支持 Bundle 选择、全量 preflight、changed-only apply、首次备份、旧 marker 迁移和 manifest provenance。
  - Flower JS 与 Skill-Garden Python consumer 共享 Core Patch 声明和 fixture，并保持结构化结果 parity。
* **0.6:** 增加 Patch 冲突与兼容门禁 ([2472058](https://github.com/SilentFlower/flower-trellis/commit/2472058714f0986186a84de78b6fd7ad15a2f76b))
  - 对全部 0.6 Patch 目标执行上游 baseline、Patch 与最终产物三方冲突检查。
  - 运行时、`npm test`、`check-snapshot` 与维护者脚本复用同一套 compatibility/conflict evaluator。
  - 清理 route、Check-All、Update-Spec 与 Trellis Push 的互斥协议和重复流程，并区分 info、warning 与阻断错误。
  - 结构化配置只修改受管字段，损坏 JSON/YAML/TOML、required Patch 漂移或冲突检查失败时保持零写入。
  - Trellis `0.6.5` 已完成完整验证；未登记的同线 `0.6.x` 通过全量检查后 warning 放行，`0.7+`、`1.x` 或无效版本会阻断强化。
  - `0.5` / `old` 继续使用原有 legacy 注入路径，避免稳定版升级破坏旧项目。
* **0.6:** 升级 Check-All 智能检查与自动续跑 ([92a3372](https://github.com/SilentFlower/flower-trellis/commit/92a3372fbda723f444ce6defbb10cd9c77938e8d))
* **0.6:** 支持任务意图路由与声明式强化 ([64f06ac](https://github.com/SilentFlower/flower-trellis/commit/64f06ac01369aa5823c1f48213abcf8184c20295))
* **0.6:** 自动衔接 Update-Spec 与 Trellis Push ([74340ca](https://github.com/SilentFlower/flower-trellis/commit/74340ca1a644acb44659970864e209d86363a7ce))
* **0.6:** 首次实现默认检查，连续调整可暂缓后续 Check-All ([d8a3dcd](https://github.com/SilentFlower/flower-trellis/commit/d8a3dcdd7c9783af7ac1223a0b7be0c513d8bd00))
* **skill:** 优化 Trellis 提交与推送流程 ([4359607](https://github.com/SilentFlower/flower-trellis/commit/4359607156502e378ef83302105ca9f0e4f0f1ac))
* **skill:** 自动同步已启用的 common skill ([8b36bc7](https://github.com/SilentFlower/flower-trellis/commit/8b36bc7d24e76dd8973c35378e7bb6d9c8a60ff3))
* 优化 Direct Push 检查后自动续行 ([6d6582e](https://github.com/SilentFlower/flower-trellis/commit/6d6582e4b09fada7736e4059382efd93b1866d91))
* 升级 Auto-Loop 无人值守执行 ([d847439](https://github.com/SilentFlower/flower-trellis/commit/d847439da91bde53ab8ef0e8909431bf6b856202))
* 增加 Check-All 下一步引导 ([fa488f8](https://github.com/SilentFlower/flower-trellis/commit/fa488f83c85983b8b8c545b85e4e42d20b290bdf))
* 控制 Trellis 升级备份保留 ([cead9c0](https://github.com/SilentFlower/flower-trellis/commit/cead9c0e91dd99a6fe324081a71eb2801927131b))
* 集成 Patch 顺序与编译目标 ([a2a3996](https://github.com/SilentFlower/flower-trellis/commit/a2a3996a380ad08ba667eafa8a6ba6568b5ce67e))


### 🐛 修复 Bug Fixes

* 修复 Gate 迁移后的流程入口与跨平台兼容问题 ([b8dd135](https://github.com/SilentFlower/flower-trellis/commit/b8dd135cd93928828f337dc2d799ba221d49f223))
  - 发布、部署等项目工作流动作会先发现项目 SOP，再进入准确能力，避免将 beta 发布误路由到只生成上线操作单的 `trellis-release`。
  - 恢复 planning 与 in-progress 状态下的活动任务范围隔离，防止无关请求误入当前任务流程。
  - `trellis-continue` 会在判断阶段前读取并克制展示未完成进度，同时保持不自动绑定任务、不从进度推断阶段。
  - 恢复规划语义就绪检查与最新 brief 的显式确认，避免仅因规划文件存在就自动启动任务。
  - 实现完成后重新进入 Pre-Check；交互式提交在 Git 操作前校验当前 Update-Spec 结果。
  - 将 Workflow Gate Skill 与 Update-Spec、Finish-Work 入口同步到 17 个平台的原生目录，并统一安装、检测与卸载清理。
* **0.6:** 优化 Check-All 检查与修复体验 ([55b5f12](https://github.com/SilentFlower/flower-trellis/commit/55b5f12be925c078ac769981588712e12a558d68))
* **0.6:** 将当前任务产物纳入 Trellis Push ([462c6fd](https://github.com/SilentFlower/flower-trellis/commit/462c6fd54caa6fbc2ef4ad52e61806aad4909289))
* **0.6:** 支持 Trellis Push 完成已有 Merge ([bd68a8b](https://github.com/SilentFlower/flower-trellis/commit/bd68a8bda90e866a0f8e7e2ffecccc5bb5ff091b))
* **0.6:** 简化 Trellis Push 依赖型多仓确认 ([0172139](https://github.com/SilentFlower/flower-trellis/commit/0172139696e4e25fc5d14a2c4a6229af8a759208))
* **0.6:** 防止 Python 写入失败导致任务与 session 状态漂移 ([74d5d12](https://github.com/SilentFlower/flower-trellis/commit/74d5d12dd26e19133b591e24b1a762dac20ec17d))
* **enhancements:** 修复复杂 BUG 意图路由 ([e7877a3](https://github.com/SilentFlower/flower-trellis/commit/e7877a383efc7b840faad6175d2f15a2b7882a81))
* **enhancements:** 同步 missing_task 意图恢复 ([e1fae6d](https://github.com/SilentFlower/flower-trellis/commit/e1fae6d1adab0440371062b7f35316602d147c5e))
* **enhancements:** 补齐 session fallback 清理 ([b3884cb](https://github.com/SilentFlower/flower-trellis/commit/b3884cb9e3fac25ef504bbee722333f2d3d98c0e))
* **skill:** 简化 Trellis 提交与收尾流程 ([90220a6](https://github.com/SilentFlower/flower-trellis/commit/90220a671eb92ec9c3681e6efe4946aead5d0c39))
* **update:** 修复升级缓存竞争与状态滞后 ([0dc3dd9](https://github.com/SilentFlower/flower-trellis/commit/0dc3dd9ff7dd821c6926ef63f45826dcbcd7d593))
* **update:** 防止升级后绕过 trellis-push ([8a34b91](https://github.com/SilentFlower/flower-trellis/commit/8a34b91aa381c73ee56b9ba5bed960778ba2bbd3))
* **workflow:** 强制任务 brief 确认门禁 ([7750c62](https://github.com/SilentFlower/flower-trellis/commit/7750c62417cabdf519e249deae147e1ec0ec14ac))
* 优化 Check-All 暂缓引导 ([e794ef7](https://github.com/SilentFlower/flower-trellis/commit/e794ef792a36d34b9072f8ec1b0531662709f738))


### 🧰 维护 Maintenance

* **trellis:** 同步 Flower 0.5.1-beta.1 清单 ([d3dfc27](https://github.com/SilentFlower/flower-trellis/commit/d3dfc2759927b0759b10e2ae246b68438dc3d339))
* **trellis:** 同步项目 Flower 版本状态 ([c4e83ab](https://github.com/SilentFlower/flower-trellis/commit/c4e83ab94df110118129d1bf6f8ad9717454dd65))
* **trellis:** 同步项目 Flower 版本状态 ([a48b356](https://github.com/SilentFlower/flower-trellis/commit/a48b356dfe4afd1ff3bb716c6e4affd51a68c699))
* **trellis:** 同步项目 Flower 版本状态到 0.5.0-beta.2 ([855fc39](https://github.com/SilentFlower/flower-trellis/commit/855fc392eaa82cc15146a897d010bdc3a8dfbb93))

## [0.5.1-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.5.1-beta.0...v0.5.1-beta.1) (2026-07-24)


### ✨ 新功能 Features

* 优化 Direct Push 检查后自动续行 ([6d6582e](https://github.com/SilentFlower/flower-trellis/commit/6d6582e4b09fada7736e4059382efd93b1866d91))
* 升级 Auto-Loop 无人值守执行 ([d847439](https://github.com/SilentFlower/flower-trellis/commit/d847439da91bde53ab8ef0e8909431bf6b856202))
* 控制 Trellis 升级备份保留 ([cead9c0](https://github.com/SilentFlower/flower-trellis/commit/cead9c0e91dd99a6fe324081a71eb2801927131b))
* 集成 Patch 顺序与编译目标 ([a2a3996](https://github.com/SilentFlower/flower-trellis/commit/a2a3996a380ad08ba667eafa8a6ba6568b5ce67e))


### 🐛 修复 Bug Fixes

* 优化 Check-All 暂缓引导 ([e794ef7](https://github.com/SilentFlower/flower-trellis/commit/e794ef792a36d34b9072f8ec1b0531662709f738))

## [0.5.1-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.7...v0.5.1-beta.0) (2026-07-23)


### ✨ 新功能 Features

* 将 Workflow Gate 原生融入 Trellis 全流程 ([d20b417](https://github.com/SilentFlower/flower-trellis/commit/d20b417048c438d7611228b6d8f9323b1257a1b8))
  - 将请求路由、任务规划、质量检查、提交发布、auto-loop 与进度恢复等 13 个 Workflow Gate 收敛到对应的原生 phase、state、skill、hook 或 helper。
  - Workflow Hub 缩减为轻量 owner 索引和必要的跨阶段顺序，减少重复规则、上下文占用与后续所有权漂移。
  - 为可确定判断的非法状态增加零副作用硬阻断，并通过 Patch 冲突检查、上下文预算和幂等安装测试保证升级兼容性。


### 🐛 修复 Bug Fixes

* 修复 Gate 迁移后的流程入口与跨平台兼容问题 ([b8dd135](https://github.com/SilentFlower/flower-trellis/commit/b8dd135cd93928828f337dc2d799ba221d49f223))
  - 发布、部署等项目工作流动作会先发现项目 SOP，再进入准确能力，避免将 beta 发布误路由到只生成上线操作单的 `trellis-release`。
  - 恢复 planning 与 in-progress 状态下的活动任务范围隔离，防止无关请求误入当前任务流程。
  - `trellis-continue` 会在判断阶段前读取并克制展示未完成进度，同时保持不自动绑定任务、不从进度推断阶段。
  - 恢复规划语义就绪检查与最新 brief 的显式确认，避免仅因规划文件存在就自动启动任务。
  - 实现完成后重新进入 Pre-Check；交互式提交在 Git 操作前校验当前 Update-Spec 结果。
  - 将 Workflow Gate Skill 与 Update-Spec、Finish-Work 入口同步到 17 个平台的原生目录，并统一安装、检测与卸载清理。

## [0.5.0-beta.7](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.6...v0.5.0-beta.7) (2026-07-23)


### ✨ 新功能 Features

* **0.6:** 首次实现默认检查，连续调整可暂缓后续 Check-All ([d8a3dcd](https://github.com/SilentFlower/flower-trellis/commit/d8a3dcdd7c9783af7ac1223a0b7be0c513d8bd00))


### 🐛 修复 Bug Fixes

* **0.6:** 防止 Python 写入失败导致任务与 session 状态漂移 ([74d5d12](https://github.com/SilentFlower/flower-trellis/commit/74d5d12dd26e19133b591e24b1a762dac20ec17d))

## [0.5.0-beta.6](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.5...v0.5.0-beta.6) (2026-07-22)


### 🐛 修复 Bug Fixes

* **update:** 防止升级后绕过 trellis-push ([8a34b91](https://github.com/SilentFlower/flower-trellis/commit/8a34b91aa381c73ee56b9ba5bed960778ba2bbd3))
* **workflow:** 强制任务 brief 确认门禁 ([7750c62](https://github.com/SilentFlower/flower-trellis/commit/7750c62417cabdf519e249deae147e1ec0ec14ac))

## [0.5.0-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.4...v0.5.0-beta.5) (2026-07-22)


### 🐛 修复 Bug Fixes

* **enhancements:** 修复复杂 BUG 意图路由 ([e7877a3](https://github.com/SilentFlower/flower-trellis/commit/e7877a383efc7b840faad6175d2f15a2b7882a81))

## [0.5.0-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.3...v0.5.0-beta.4) (2026-07-20)


### 🐛 修复 Bug Fixes

* **enhancements:** 补齐 session fallback 清理 ([b3884cb](https://github.com/SilentFlower/flower-trellis/commit/b3884cb9e3fac25ef504bbee722333f2d3d98c0e))

## [0.5.0-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.2...v0.5.0-beta.3) (2026-07-19)


### 🐛 修复 Bug Fixes

* **enhancements:** 同步 missing_task 意图恢复 ([e1fae6d](https://github.com/SilentFlower/flower-trellis/commit/e1fae6d1adab0440371062b7f35316602d147c5e))


### 🧰 维护 Maintenance

* **trellis:** 同步项目 Flower 版本状态到 0.5.0-beta.2 ([855fc39](https://github.com/SilentFlower/flower-trellis/commit/855fc392eaa82cc15146a897d010bdc3a8dfbb93))

## [0.5.0-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.1...v0.5.0-beta.2) (2026-07-19)


### ✨ 新功能 Features

* **0.6:** 统一 Patch Engine 与注入流程 ([db4f943](https://github.com/SilentFlower/flower-trellis/commit/db4f9430dfdafd807726df14c0f0b7b91dcf2b83))
  - 将 0.6 的 Workflow、Skill、Hook 与平台配置统一为 `insert / replace / remove` Patch schema v2。
  - 支持 Bundle 选择、全量 preflight、changed-only apply、首次备份、旧 marker 迁移和 manifest provenance。
  - Flower JS 与 Skill-Garden Python consumer 共享 Core Patch 声明和 fixture，并保持结构化结果 parity。
* **0.6:** 增加 Patch 冲突与兼容门禁 ([2472058](https://github.com/SilentFlower/flower-trellis/commit/2472058714f0986186a84de78b6fd7ad15a2f76b))
  - 对全部 0.6 Patch 目标执行上游 baseline、Patch 与最终产物三方冲突检查。
  - 运行时、`npm test`、`check-snapshot` 与维护者脚本复用同一套 compatibility/conflict evaluator。


### 🐛 修复 Bug Fixes

* **workflow:** 清理 route、Check-All、Update-Spec 与 Trellis Push 的互斥协议和重复流程。
* **config:** 结构化配置只修改受管字段，损坏 JSON/YAML/TOML 时失败且不覆盖用户配置。
* **install:** required Patch 或冲突检查失败时，Patch、资产、stale 清理和 manifest 保持零写入。
* **diagnostics:** 将未安装目标记为 info，并将 optional skip 与阻断错误分开报告。


### 🔒 兼容与安全

* Trellis `0.6.5` 已登记并通过完整验证。
* 未登记的同线 `0.6.x` 在完整 Patch 与冲突检查通过后 warning 放行。
* `0.7+`、`1.x` 或无效版本会阻断强化，并提示使用匹配版本或 `--no-enhance`。
* `0.5` / `old` 继续使用原有 legacy 注入路径。


### 🧰 维护 Maintenance

* **trellis:** 同步项目 Flower 版本状态 ([c4e83ab](https://github.com/SilentFlower/flower-trellis/commit/c4e83ab94df110118129d1bf6f8ad9717454dd65))

## [0.5.0-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.5.0-beta.0...v0.5.0-beta.1) (2026-07-18)


### ✨ 新功能 Features

* **0.6:** 升级 Check-All 智能检查与自动续跑 ([92a3372](https://github.com/SilentFlower/flower-trellis/commit/92a3372fbda723f444ce6defbb10cd9c77938e8d))
* **0.6:** 自动衔接 Update-Spec 与 Trellis Push ([74340ca](https://github.com/SilentFlower/flower-trellis/commit/74340ca1a644acb44659970864e209d86363a7ce))


### 🐛 修复 Bug Fixes

* **update:** 修复升级缓存竞争与状态滞后 ([0dc3dd9](https://github.com/SilentFlower/flower-trellis/commit/0dc3dd9ff7dd821c6926ef63f45826dcbcd7d593))


### 🧰 维护 Maintenance

* **trellis:** 同步项目 Flower 版本状态 ([a48b356](https://github.com/SilentFlower/flower-trellis/commit/a48b356dfe4afd1ff3bb716c6e4affd51a68c699))

## [0.5.0-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.4.12-beta.2...v0.5.0-beta.0) (2026-07-18)


### ✨ 新功能 Features

* **0.6:** 支持任务意图路由与声明式强化 ([64f06ac](https://github.com/SilentFlower/flower-trellis/commit/64f06ac01369aa5823c1f48213abcf8184c20295))
  - 自动识别 discuss、inspect、direct_edit、task_plan、workflow_action。
  - 支持“先讨论 / 不要任务 / 走任务 / 直接做”等当前请求内意图切换。
  - 高置信复杂请求可自动创建 planning task，但不越过 brief、start 和 route 门禁。
  - 新增 task_intent.py，记录 session 来源、Git dirty baseline 和自动创建元数据。
  - 支持安全 discard 自动 planning task，并清理 task、父引用和 session。
  - skill-garden 支持对 workflow、skill、command、hook 执行 insert / replace / remove。
  - 新增 required preflight、optional skip、首次备份和 managed marker 幂等升级。
  - JS 与 Python 双 consumer 使用同一份 transform 声明。
  - 新增 AI context budget，默认分级告警，支持 strict 发布审计。
  - 新增 Node/Python 零依赖测试体系。


### 🐛 修复 Bug Fixes

* **0.6:** 将当前任务产物纳入 Trellis Push ([462c6fd](https://github.com/SilentFlower/flower-trellis/commit/462c6fd54caa6fbc2ef4ad52e61806aad4909289))
* **hooks:** SessionStart 不再重新注入机械 task consent。
* **hooks:** Python hook 使用合法 hash marker，并支持旧 HTML marker 迁移。
* **install:** task-intent / intent-routing 精细安装会同步完整 intent unit。
* **install:** --scope all 在复制任何资产前完成 required preflight。
* **package:** npm 发布包不再包含 Python bytecode cache。
* **task:** create/discard 失败时补偿恢复 task、parent 和 session。
* **task:** 手工或历史 task 不会被 auto-discard 误删。
* **manifest:** 所有 required 强化步骤成功后才写成功 manifest。


### 🔒 兼容与安全

* 0.6 的 no_task 原正文改由 transform 接管，不再叠加重复 sentinel。
* 0.5、old 和官方 Trellis 源保持不变。
* required selector 漂移时零写入失败，不退化为猜测或追加。
* workflow、hub、state、Phase summary 和 SessionStart 均纳入上下文预算。

## [0.4.12-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.4.12-beta.1...v0.4.12-beta.2) (2026-07-14)


### 🐛 修复 Bug Fixes

* **0.6:** 优化 Check-All 检查与修复体验 ([55b5f12](https://github.com/SilentFlower/flower-trellis/commit/55b5f12be925c078ac769981588712e12a558d68))
* **0.6:** 支持 Trellis Push 完成已有 Merge ([bd68a8b](https://github.com/SilentFlower/flower-trellis/commit/bd68a8bda90e866a0f8e7e2ffecccc5bb5ff091b))
* **0.6:** 简化 Trellis Push 依赖型多仓确认 ([0172139](https://github.com/SilentFlower/flower-trellis/commit/0172139696e4e25fc5d14a2c4a6229af8a759208))

## [0.4.12-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.4.12-beta.0...v0.4.12-beta.1) (2026-07-14)


### 🐛 修复 Bug Fixes

* **skill:** 简化 Trellis 提交与收尾流程 ([90220a6](https://github.com/SilentFlower/flower-trellis/commit/90220a671eb92ec9c3681e6efe4946aead5d0c39))

## [0.4.12-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.4.11...v0.4.12-beta.0) (2026-07-13)


### ✨ 新功能 Features

* **skill:** 优化 Trellis 提交与推送流程 ([4359607](https://github.com/SilentFlower/flower-trellis/commit/4359607156502e378ef83302105ca9f0e4f0f1ac))
* **skill:** 自动同步已启用的 common skill ([8b36bc7](https://github.com/SilentFlower/flower-trellis/commit/8b36bc7d24e76dd8973c35378e7bb6d9c8a60ff3))

## [0.4.11](https://github.com/SilentFlower/flower-trellis/compare/v0.4.10...v0.4.11) (2026-07-09)


### ✨ 新功能 Features

* **update-check:** 迁移运行缓存到 tmp ([986659a](https://github.com/SilentFlower/flower-trellis/commit/986659a7d3678384be055dcae0067c2c31c836fb))

## [0.4.10](https://github.com/SilentFlower/flower-trellis/compare/v0.4.9...v0.4.10) (2026-07-08)


### 🐛 修复 Bug Fixes

* **flower:** 项目侧待更新提示会显示对应版本更新摘要 ([cc98c02](https://github.com/SilentFlower/flower-trellis/commit/cc98c021eb0536f693f50651854093a4795d9e93))

## [0.4.9](https://github.com/SilentFlower/flower-trellis/compare/v0.4.8...v0.4.9) (2026-07-08)


### 🐛 修复 Bug Fixes

* **flower:** 强化项目知识发现门禁 ([d21b17e](https://github.com/SilentFlower/flower-trellis/commit/d21b17e860d3b91bb5c69c3921620d60b49608d5))
* **flower:** 恢复 in_progress 完成门禁 ([304f5fa](https://github.com/SilentFlower/flower-trellis/commit/304f5fadfab139638cfa9658f168448a1f26f9e6))

## [0.4.8](https://github.com/SilentFlower/flower-trellis/compare/v0.4.7...v0.4.8) (2026-07-08)


### ✨ 新功能 Features

* **flower:** 支持从 skill-garden 分发 hook override,并在 Codex 已有 `SessionStart` 时去掉重复的 `trellis-start` 提示。


### 🐛 修复 Bug Fixes

* **flower:** 修复项目版本追平提示不展示 release notes 的问题。

## [0.4.7](https://github.com/SilentFlower/flower-trellis/compare/v0.4.6...v0.4.7) (2026-07-07)


### 🐛 修复 Bug Fixes

* **flower:** 同步 brainstorm planning gate ([3d2944e](https://github.com/SilentFlower/flower-trellis/commit/3d2944ebec9ae040a064d9974b170f046f4bf845))
* **flower:** 同步 workflow 提示压缩 ([b7083ce](https://github.com/SilentFlower/flower-trellis/commit/b7083ce553ed4fda8190e30d7882358f70cb0449))

## [0.4.6](https://github.com/SilentFlower/flower-trellis/compare/v0.4.5...v0.4.6) (2026-07-07)


### ✨ 新功能 Features

* **update:** 注入跨版本更新摘要并联动 push 确认 ([bbdb23c](https://github.com/SilentFlower/flower-trellis/commit/bbdb23c33eac9948235c65f6be6f18764f90a88d))

## [0.4.5](https://github.com/SilentFlower/flower-trellis/compare/v0.4.4...v0.4.5) (2026-07-07)


### 🐛 修复 Bug Fixes

* **update:** 修复自动更新检查链路,确保远端版本缓存可靠刷新,并强化 Codex 更新确认提示 ([d208917](https://github.com/SilentFlower/flower-trellis/commit/d20891791a93490f47022aa59485c401ac599322), [95eb10e](https://github.com/SilentFlower/flower-trellis/commit/95eb10e0c8e624662160897cd4bebe55e65b04bb), [f05f7bf](https://github.com/SilentFlower/flower-trellis/commit/f05f7bf0b75d07bd8ad4959b23720a425baa559b))

## [0.4.5-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.4.5-beta.2...v0.4.5-beta.3) (2026-07-07)


### 🐛 修复 Bug Fixes

* **update:** 修复失败缓存与 Codex 更新提示 ([f05f7bf](https://github.com/SilentFlower/flower-trellis/commit/f05f7bf0b75d07bd8ad4959b23720a425baa559b))

## [0.4.5-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.4.5-beta.1...v0.4.5-beta.2) (2026-07-07)


### 🐛 修复 Bug Fixes

* **update:** 主动更新时刷新远端缓存 ([95eb10e](https://github.com/SilentFlower/flower-trellis/commit/95eb10e0c8e624662160897cd4bebe55e65b04bb))

## [0.4.5-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.4.5-beta.0...v0.4.5-beta.1) (2026-07-07)

## [0.4.5-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.4.4...v0.4.5-beta.0) (2026-07-07)


### 🐛 修复 Bug Fixes

* **update:** 修正自动更新检查与 Codex hook 行为 ([d208917](https://github.com/SilentFlower/flower-trellis/commit/d20891791a93490f47022aa59485c401ac599322))

## [0.4.4](https://github.com/SilentFlower/flower-trellis/compare/v0.4.3...v0.4.4) (2026-07-07)


### 🐛 修复 Bug Fixes

* **hooks:** 修复启动更新 hook JSON 输出 ([7918e6c](https://github.com/SilentFlower/flower-trellis/commit/7918e6c62f921f293556df71168066c4a629be43))

## [0.4.3](https://github.com/SilentFlower/flower-trellis/compare/v0.4.2...v0.4.3) (2026-07-07)


### 🐛 修复 Bug Fixes

* **update:** 调整更新检查默认间隔 ([58a3ed3](https://github.com/SilentFlower/flower-trellis/commit/58a3ed302e7eed34bdcd840c05e5dd5b441078e4))

## [0.4.2](https://github.com/SilentFlower/flower-trellis/compare/v0.4.1...v0.4.2) (2026-07-07)


### ✨ 新功能 Features

* **update:** 新增启动自更新检查链路 ([2b98110](https://github.com/SilentFlower/flower-trellis/commit/2b98110861539204160070432be3f0bab5d3aea8))

## [0.4.1](https://github.com/SilentFlower/flower-trellis/compare/v0.4.0...v0.4.1) (2026-07-06)


### ✨ 新功能 Features

* **enhancements:** 新增任务范围守卫并精简工作流文案（同步 skill-garden 0.6 overrides） ([0bfcf74](https://github.com/SilentFlower/flower-trellis/commit/0bfcf7437927b741167704e2ff2af5140ddb3f83))

## [0.4.0](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1...v0.4.0) (2026-07-02)


### ✨ 新功能 Features

* **auto-loop:** 新增自动任务循环 runner ([268140a](https://github.com/SilentFlower/flower-trellis/commit/268140a04df98cfe7ab70c44aabc3032b6359893))
* **push:** 支持 push snapshot helper 并同步强化包 ([da84a3c](https://github.com/SilentFlower/flower-trellis/commit/da84a3cf1482fd4f1fe46e36e1007f97fb6423a7))
* **skill:** 支持交互管理通用技能 ([48a1ff2](https://github.com/SilentFlower/flower-trellis/commit/48a1ff2a18fccdad85b56ea3a5e53b222b86b07c))
* **skill:** 支持安装 humanize-writing 增强技能 ([3413628](https://github.com/SilentFlower/flower-trellis/commit/341362881d6ccd123dbef14e080aec975eef4b94))
* **skill:** 移除 sub2api 通用技能 ([f10a7d1](https://github.com/SilentFlower/flower-trellis/commit/f10a7d1278e4d8827a4758434cfdc7c728ac5e9a))
* **trellis:** 增加项目知识发现路由 ([961587a](https://github.com/SilentFlower/flower-trellis/commit/961587a88c530c6e37f02e0809c3a318ad5666d0))


### 🐛 修复 Bug Fixes

* **auto-loop:** 支持 blocked run 原地重试 ([b1137bb](https://github.com/SilentFlower/flower-trellis/commit/b1137bbdbab7637076b49aa67ff9ff29f5202a43))
* **auto-loop:** 简化路由选择提示 ([817dfa0](https://github.com/SilentFlower/flower-trellis/commit/817dfa029cbcede0d30351c9828c16fb4bc17b97))
* **auto-loop:** 精简默认状态输出 ([3849482](https://github.com/SilentFlower/flower-trellis/commit/384948273415b6156270b442430b6902290ae4f2))
* **enhancements:** 优化 spec_router 知识发现 ([ee59673](https://github.com/SilentFlower/flower-trellis/commit/ee59673c0820ede478998b29351933fbab2651da))
* **push:** 记录 push mode 并联动 finish-work ([54d4548](https://github.com/SilentFlower/flower-trellis/commit/54d4548e4c2901c6f6676a4e11450e10e646c0fe))
* **route:** 收紧裸数字 fallback 证据规则 ([328cf43](https://github.com/SilentFlower/flower-trellis/commit/328cf43285b1181f59e928757aacaa55e7b6a112))
* **spec-router:** 减少项目知识弱匹配噪音 ([1b9a6ea](https://github.com/SilentFlower/flower-trellis/commit/1b9a6ea5f4be1285d2f3e5e4091b0df66f16e335))
* **trellis:** 修复 auto-loop commit 与 route 状态边界 ([5cb8e6c](https://github.com/SilentFlower/flower-trellis/commit/5cb8e6c7d73cbf0580abe45c0ea2fdea71c90ca1))


### 🧰 维护 Maintenance

* **trellis:** 升级捆绑 Trellis 到 0.6.5，并修复 route_state.py 状态清理 ([e05c3cf](https://github.com/SilentFlower/flower-trellis/commit/e05c3cff591ddeb529daed8ccafb4c83bea802bc))

## [0.4.0-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.4.0-beta.4...v0.4.0-beta.5) (2026-07-02)


### ✨ 新功能 Features

* **push:** 支持 push snapshot helper 并同步强化包 ([da84a3c](https://github.com/SilentFlower/flower-trellis/commit/da84a3cf1482fd4f1fe46e36e1007f97fb6423a7))


### 🐛 修复 Bug Fixes

* **enhancements:** 优化 spec_router 知识发现 ([ee59673](https://github.com/SilentFlower/flower-trellis/commit/ee59673c0820ede478998b29351933fbab2651da))
* **push:** 记录 push mode 并联动 finish-work ([54d4548](https://github.com/SilentFlower/flower-trellis/commit/54d4548e4c2901c6f6676a4e11450e10e646c0fe))
* **route:** 收紧裸数字 fallback 证据规则 ([328cf43](https://github.com/SilentFlower/flower-trellis/commit/328cf43285b1181f59e928757aacaa55e7b6a112))

## [0.4.0-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.4.0-beta.3...v0.4.0-beta.4) (2026-07-01)


### ✨ 新功能 Features

* **skill:** 支持交互管理通用技能 ([48a1ff2](https://github.com/SilentFlower/flower-trellis/commit/48a1ff2a18fccdad85b56ea3a5e53b222b86b07c))

## [0.4.0-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.4.0-beta.2...v0.4.0-beta.3) (2026-07-01)


### ✨ 新功能 Features

* **skill:** 支持安装 humanize-writing 增强技能 ([3413628](https://github.com/SilentFlower/flower-trellis/commit/341362881d6ccd123dbef14e080aec975eef4b94))

## [0.4.0-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.4.0-beta.1...v0.4.0-beta.2) (2026-06-30)


### 🐛 修复 Bug Fixes

* **auto-loop:** 支持 blocked run 原地重试 ([b1137bb](https://github.com/SilentFlower/flower-trellis/commit/b1137bbdbab7637076b49aa67ff9ff29f5202a43))
* **auto-loop:** 简化路由选择提示 ([817dfa0](https://github.com/SilentFlower/flower-trellis/commit/817dfa029cbcede0d30351c9828c16fb4bc17b97))
* **auto-loop:** 精简默认状态输出 ([3849482](https://github.com/SilentFlower/flower-trellis/commit/384948273415b6156270b442430b6902290ae4f2))
* **spec-router:** 减少项目知识弱匹配噪音 ([1b9a6ea](https://github.com/SilentFlower/flower-trellis/commit/1b9a6ea5f4be1285d2f3e5e4091b0df66f16e335))

## [0.4.0-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.4.0-beta.0...v0.4.0-beta.1) (2026-06-29)


### ✨ 新功能 Features

* **trellis:** 增加项目知识发现路由 ([961587a](https://github.com/SilentFlower/flower-trellis/commit/961587a88c530c6e37f02e0809c3a318ad5666d0))


### 🐛 修复 Bug Fixes

* **trellis:** 修复 auto-loop commit 与 route 状态边界 ([5cb8e6c](https://github.com/SilentFlower/flower-trellis/commit/5cb8e6c7d73cbf0580abe45c0ea2fdea71c90ca1))

## [0.4.0-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1...v0.4.0-beta.0) (2026-06-29)


### ✨ 新功能 Features

* **auto-loop:** 新增自动任务循环 runner ([268140a](https://github.com/SilentFlower/flower-trellis/commit/268140a04df98cfe7ab70c44aabc3032b6359893))


### 🧰 维护 Maintenance

* **trellis:** 升级捆绑 Trellis 到 0.6.5，并修复 route_state.py 状态清理 ([e05c3cf](https://github.com/SilentFlower/flower-trellis/commit/e05c3cff591ddeb529daed8ccafb4c83bea802bc))

## [0.3.1](https://github.com/SilentFlower/flower-trellis/compare/v0.3.0...v0.3.1) (2026-06-28)

### ✨ 新功能 Features

* **enhancements:** 新增任务启动交接摘要流程，在 planning 切到 in_progress 前生成并展示 `brief.md`，实现前重述任务摘要。
* **enhancements:** 新增 `trellis-diff-brief` 技能，用于 check / push / review 前解释当前任务与 git diff 的实际改动。
* **enhancements:** 新增 `trellis-visualize` 可视化图解技能，并随包携带离线 HTML/SVG 模板。
* **update:** 升级 Trellis 时保留目标项目 `config.yaml` 的本地配置。

### 🐛 修复 Bug Fixes

* **cli:** 优化版本输出排版。
* **route:** 统一任务内路由决策复用机制，修正 check 后修复 / 复查时 implement/check 路由复用规则。
* **trellis:** 强化上线核对规则。
* **enhancements:** 使用 `.backup-flower` 保存回滚备份，避免升级注入时产生零散备份文件。
* **enhancements:** 支持上下文压缩后恢复本轮 route 选择，并将 route 状态读写下沉到 helper 脚本。
* **enhancements:** 修正 `trellis-visualize` 输出语言规则，确保中文对话下不残留无关英文模板文案。
* **enhancements:** 精简 route state helper 默认输出。
* **release:** 本地化 CHANGELOG 历史条目，并记录 CHANGELOG 中文说明约定。

### 📝 文档 Docs

* **spec:** 补充 AI 高频上下文、skill 与 helper 脚本职责边界。
* **spec:** 要求 release notes / CHANGELOG 用户可见说明使用中文。

## [0.3.1-beta.7](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1-beta.6...v0.3.1-beta.7) (2026-06-26)


### 🐛 修复 Bug Fixes

* **enhancements:** 精简 route state helper 默认输出 ([afa9282](https://github.com/SilentFlower/flower-trellis/commit/afa9282b102e5cabec31b87e16d3d85ffa2866b2))
* **release:** 本地化 CHANGELOG 历史条目 ([8b1db0c](https://github.com/SilentFlower/flower-trellis/commit/8b1db0c1116ec29467e33f9b3f1313dd91198f52))


### 📝 文档 Docs

* **spec:** 要求 CHANGELOG 使用中文说明 ([2e6cb15](https://github.com/SilentFlower/flower-trellis/commit/2e6cb157010382bb69234f917f436276ca25580b))

## [0.3.1-beta.6](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1-beta.5...v0.3.1-beta.6) (2026-06-26)

### ✨ 新功能 Features

* **enhancements:** `trellis-route` 支持压缩后复用本轮已选择的执行模式，减少重复询问，并将 route 状态读写下沉到随 skill 分发的 helper 脚本 ([123a1ae](https://github.com/SilentFlower/flower-trellis/commit/123a1ae2c10badf49bd6b9ba5231a75ef9e27995), [bbee078](https://github.com/SilentFlower/flower-trellis/commit/bbee07869ae56f2750823b26c0755db31c63020d))

### 🐛 修复 Bug Fixes

* **enhancements:** 使用 `.backup-flower` 保存回滚备份，避免升级注入时产生零散备份文件 ([c18370c](https://github.com/SilentFlower/flower-trellis/commit/c18370c8a471dfb01c4dbd19b21ba6b8e3eecdff))

### 📝 文档 Docs

* **spec:** 记录 AI 高频上下文、skill 与 helper 脚本的职责边界 ([d89e3b2](https://github.com/SilentFlower/flower-trellis/commit/d89e3b28b32b85f38c954c6e1e9557f78e73bf1a))

## [0.3.1-beta.5](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1-beta.4...v0.3.1-beta.5) (2026-06-26)

### ✨ 新功能 Features

* **enhancements:** 新增 `trellis-visualize` 可视化图解技能，用于生成架构、流程、业务逻辑和状态流转图。([dabd102](https://github.com/SilentFlower/flower-trellis/commit/dabd102d2fde33a5bd6cf137da8c48d40e19f802))
* **update:** 升级 Trellis 时保留目标项目 `config.yaml` 的本地配置。([b9dc4e8](https://github.com/SilentFlower/flower-trellis/commit/b9dc4e8a903c04f6c420c328e2deae08d8bbe4bd))

### 🐛 修复 Bug Fixes

* **enhancements:** 随包携带 `trellis-visualize` 的 HTML/SVG 模板，确保离线生成图解时能复用统一视觉结构。([9f431ac](https://github.com/SilentFlower/flower-trellis/commit/9f431acdf32680edf2611fcf0938e8e3cdb8fad0))
* **enhancements:** 修正 `trellis-visualize` 输出语言规则，中文对话下节点、图例和说明卡片不再残留无关英文模板文案。([f8e3a9f](https://github.com/SilentFlower/flower-trellis/commit/f8e3a9f778b3afb4736e848f457a81df9f6d667f))

## [0.3.1-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1-beta.3...v0.3.1-beta.4) (2026-06-25)

### ✨ 新功能 Features

* 新增任务启动交接摘要流程：在 planning 切到 in_progress 前生成并展示 `brief.md`，实现前重述任务交接摘要，降低重新细读三件套的成本。([350f254](https://github.com/SilentFlower/flower-trellis/commit/350f254b1f5a12b0277b3437b5e540217f9b9216))
* 新增 `trellis-diff-brief` 按需技能：在 check / push / review 前读取当前任务和 git diff，在对话中解释本轮实际改动，不拉长默认 workflow。([8ba0720](https://github.com/SilentFlower/flower-trellis/commit/8ba0720bb94ddb601ce2c687a0c35a1baacd9636))

## [0.3.1-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1-beta.2...v0.3.1-beta.3) (2026-06-25)


### 🐛 修复 Bug Fixes

* **route:** 统一任务内路由决策复用机制 ([43fd7ef](https://github.com/SilentFlower/flower-trellis/commit/43fd7ef9a773888a0e5249f021a985efa1435823))

## [0.3.1-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1-beta.1...v0.3.1-beta.2) (2026-06-25)


### 🐛 修复 Bug Fixes

* **trellis:** 强化上线核对规则 ([13f109a](https://github.com/SilentFlower/flower-trellis/commit/13f109a5a788de7b5e654d46604d6cce694f772c))

## [0.3.1-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.3.1-beta.0...v0.3.1-beta.1) (2026-06-25)


### 🐛 修复 Bug Fixes

* **cli:** 优化版本输出排版 ([2119845](https://github.com/SilentFlower/flower-trellis/commit/2119845a876884512ceb1db343f164bc8a7f9e6f))

## [0.3.1-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.3.0-beta.4...v0.3.1-beta.0) (2026-06-25)


### 🐛 修复 Bug Fixes

* **route:** 修正 check 后修复/复查时 implement/check 路由复用规则 ([d0749e1](https://github.com/SilentFlower/flower-trellis/commit/d0749e1458b37b0195ce412c3ed0b3ea7d16ff64))

## [0.3.0](https://github.com/SilentFlower/flower-trellis/compare/v0.2.4...v0.3.0) (2026-06-18)


### ✨ 新功能 Features

* **cli:** 支持 beta 发布通道与升级检测 ([4f5a274](https://github.com/SilentFlower/flower-trellis/commit/4f5a2748579dd1853650a7748583980fe655e942))
* **cli:** 同步全局 Trellis 版本 ([e20508d](https://github.com/SilentFlower/flower-trellis/commit/e20508d18470cd5bb664903baff10bf0e7986651))
* **codex:** 强制 Codex sub-agent 调度 ([bd81154](https://github.com/SilentFlower/flower-trellis/commit/bd811545adfe70ed8c367c9a582a3f07a27dcf01))
* **trellis-release:** 新增上线批次汇总技能 ([34ed425](https://github.com/SilentFlower/flower-trellis/commit/34ed425119f14540fe7b924e8ec2cb3f599ee424))
* **trellis:** 升级 Trellis 0.6.0 ([173a145](https://github.com/SilentFlower/flower-trellis/commit/173a14505d98bdb8149a27d1f8d96fa50dec802a))
* **trellis:** 注入 finish-work 上线事项覆写 ([535efcd](https://github.com/SilentFlower/flower-trellis/commit/535efcd87cd77f9f5f7dd38232f2d581b2918018))
* **trellis:** 优化 trellis-push 执行计划 ([c33ec7c](https://github.com/SilentFlower/flower-trellis/commit/c33ec7c24f799bf88caf443dd9c8a0720a57e7d2))
* **trellis:** 优化 trellis-route 路由偏好 ([d660f4c](https://github.com/SilentFlower/flower-trellis/commit/d660f4c66b9445f06de6a6c45d455ad69452b29b))
* **trellis:** 优化版本 task wave 规划 ([ab6f085](https://github.com/SilentFlower/flower-trellis/commit/ab6f0855322bbc0c808b7a2fe1e5a80978614c24))


### 🐛 修复 Bug Fixes

* **release:** 合并 beta 与稳定版发布 workflow ([0cd8cdc](https://github.com/SilentFlower/flower-trellis/commit/0cd8cdc9f0a50be83d0951f986019778b6764879))
* **route:** 修正 2.2 检查路由边界 ([da8ffe7](https://github.com/SilentFlower/flower-trellis/commit/da8ffe7b13adbb652afec769152f06f43e691b9a))
* **trellis-push:** 放宽 snapshot bookkeeping 脏工作区规则 ([33baf94](https://github.com/SilentFlower/flower-trellis/commit/33baf9459371f1d7b43c2d4df09ff9bfe5e52e17))
* **trellis:** 修正检查路由阶段边界 ([efaeea3](https://github.com/SilentFlower/flower-trellis/commit/efaeea38a71be4a5294a1868e21e9796abc754d2))
* **trellis:** 升级 0.6.1 并修正 skill-garden 覆盖 ([e5a6cd6](https://github.com/SilentFlower/flower-trellis/commit/e5a6cd67be4efc3cbb7c5ec75b3fe88b1e446adc))
* **trellis:** 升级 0.6.2 并修正 continue 路由 ([4dffb9f](https://github.com/SilentFlower/flower-trellis/commit/4dffb9f553bed077b6d2ed9afebebaaf4dd9a776))
* **workflow:** 精简 post-check 后 trellis-push 引导 ([101fed6](https://github.com/SilentFlower/flower-trellis/commit/101fed6d2d66fcb08aa036bb6c86b71f795a73c2))


### 📝 文档 Docs

* **release:** 记录发版前 changelog 预览门禁 ([7126598](https://github.com/SilentFlower/flower-trellis/commit/71265980a94e09ba11aa690bd51ecec58b0d625c))
* **trellis:** 按 wave 排序 task 创建顺序 ([2dc4f0c](https://github.com/SilentFlower/flower-trellis/commit/2dc4f0ce845178fc9221f06152fbce2c5f26c671))
* **workflow:** 明确 inline 模式仍需路由 ([be2c4e7](https://github.com/SilentFlower/flower-trellis/commit/be2c4e749f65aa3f5557ac9bc6c14c3e0af45ba1))

## [0.3.0-beta.4](https://github.com/SilentFlower/flower-trellis/compare/v0.3.0-beta.3...v0.3.0-beta.4) (2026-06-25)

### 📝 文档 Docs

* 错误发布版本，改用 0.3.1-beta.0。

## [0.3.0-beta.3](https://github.com/SilentFlower/flower-trellis/compare/v0.3.0-beta.2...v0.3.0-beta.3) (2026-06-17)


### 🐛 修复 Bug Fixes

* **trellis:** 升级 0.6.1 并修正 skill-garden 覆盖 ([e5a6cd6](https://github.com/SilentFlower/flower-trellis/commit/e5a6cd67be4efc3cbb7c5ec75b3fe88b1e446adc))
* **trellis:** 升级 0.6.2 并修正 continue 路由 ([4dffb9f](https://github.com/SilentFlower/flower-trellis/commit/4dffb9f553bed077b6d2ed9afebebaaf4dd9a776))

## [0.3.0-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.3.0-beta.1...v0.3.0-beta.2) (2026-06-17)


### ✨ 新功能 Features

* **cli:** 同步全局 Trellis 版本 ([e20508d](https://github.com/SilentFlower/flower-trellis/commit/e20508d18470cd5bb664903baff10bf0e7986651))
* **trellis-release:** 新增上线批次汇总技能 ([34ed425](https://github.com/SilentFlower/flower-trellis/commit/34ed425119f14540fe7b924e8ec2cb3f599ee424))
* **trellis:** 注入 finish-work 上线事项覆写 ([535efcd](https://github.com/SilentFlower/flower-trellis/commit/535efcd87cd77f9f5f7dd38232f2d581b2918018))


### 🐛 修复 Bug Fixes

* **route:** 修正 2.2 检查路由边界 ([da8ffe7](https://github.com/SilentFlower/flower-trellis/commit/da8ffe7b13adbb652afec769152f06f43e691b9a))
* **trellis:** 修正检查路由阶段边界 ([efaeea3](https://github.com/SilentFlower/flower-trellis/commit/efaeea38a71be4a5294a1868e21e9796abc754d2))
* **workflow:** 精简 post-check 后 trellis-push 引导 ([101fed6](https://github.com/SilentFlower/flower-trellis/commit/101fed6d2d66fcb08aa036bb6c86b71f795a73c2))


### 📝 文档 Docs

* **trellis:** 按 wave 排序 task 创建顺序 ([2dc4f0c](https://github.com/SilentFlower/flower-trellis/commit/2dc4f0ce845178fc9221f06152fbce2c5f26c671))

## [0.3.0-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.3.0-beta.0...v0.3.0-beta.1) (2026-06-16)


### ✨ 新功能 Features

* **codex:** 强制 Codex sub-agent 调度 ([bd81154](https://github.com/SilentFlower/flower-trellis/commit/bd811545adfe70ed8c367c9a582a3f07a27dcf01))

## [0.3.0-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.2.5-beta.2...v0.3.0-beta.0) (2026-06-16)


### ✨ 新功能 Features

* **trellis:** 升级 Trellis 0.6.0 ([173a145](https://github.com/SilentFlower/flower-trellis/commit/173a14505d98bdb8149a27d1f8d96fa50dec802a))


### 🐛 修复 Bug Fixes

* **trellis-push:** 放宽 snapshot bookkeeping 脏工作区规则 ([33baf94](https://github.com/SilentFlower/flower-trellis/commit/33baf9459371f1d7b43c2d4df09ff9bfe5e52e17))

## [0.2.5-beta.2](https://github.com/SilentFlower/flower-trellis/compare/v0.2.5-beta.1...v0.2.5-beta.2) (2026-06-16)


### 📝 文档 Docs

* **release:** 记录发版前 changelog 预览门禁 ([7126598](https://github.com/SilentFlower/flower-trellis/commit/71265980a94e09ba11aa690bd51ecec58b0d625c))
* **workflow:** 明确 inline 模式仍需路由 ([be2c4e7](https://github.com/SilentFlower/flower-trellis/commit/be2c4e749f65aa3f5557ac9bc6c14c3e0af45ba1))

## [0.2.5-beta.1](https://github.com/SilentFlower/flower-trellis/compare/v0.2.5-beta.0...v0.2.5-beta.1) (2026-06-15)


### 🐛 修复 Bug Fixes

* **release:** 合并 beta 与稳定版发布 workflow ([0cd8cdc](https://github.com/SilentFlower/flower-trellis/commit/0cd8cdc9f0a50be83d0951f986019778b6764879))

## [0.2.5-beta.0](https://github.com/SilentFlower/flower-trellis/compare/v0.2.4...v0.2.5-beta.0) (2026-06-15)


### ✨ 新功能 Features

* **cli:** 支持 beta 发布通道与升级检测 ([4f5a274](https://github.com/SilentFlower/flower-trellis/commit/4f5a2748579dd1853650a7748583980fe655e942))
* **trellis:** 优化 trellis-push 执行计划 ([c33ec7c](https://github.com/SilentFlower/flower-trellis/commit/c33ec7c24f799bf88caf443dd9c8a0720a57e7d2))
* **trellis:** 优化 trellis-route 路由偏好 ([d660f4c](https://github.com/SilentFlower/flower-trellis/commit/d660f4c66b9445f06de6a6c45d455ad69452b29b))
* **trellis:** 优化版本 task wave 规划 ([ab6f085](https://github.com/SilentFlower/flower-trellis/commit/ab6f0855322bbc0c808b7a2fe1e5a80978614c24))

## [0.2.4](https://github.com/SilentFlower/flower-trellis/compare/v0.2.3...v0.2.4) (2026-06-09)


### ✨ 新功能 Features

* **cli:** -v 增加 project flower 行,显示项目上次铺包的 flower 版本 ([9cbdc3b](https://github.com/SilentFlower/flower-trellis/commit/9cbdc3be48b0587a667ca1f51c29788dc2f43fec))
* **trellis:** check 后停止自动 finish-work ([7b6a4dc](https://github.com/SilentFlower/flower-trellis/commit/7b6a4dca0f612aeab7dbe82ca98a3c6aa7a07499))
* **trellis:** 正式 monorepo 化 — config.yaml 声明 packages + spec 迁移至 flower-trellis/cli ([8b153e6](https://github.com/SilentFlower/flower-trellis/commit/8b153e6c241cbd9fa03095241fc192391210f439))


### 🐛 修复 Bug Fixes

* **cli:** 平台多选/升级确认改用 @inquirer/prompts 消除 WSL 闪屏 ([2df7e41](https://github.com/SilentFlower/flower-trellis/commit/2df7e415472880ecd3dad3c88014cc4736eb26a5))
* **trellis:** 恢复 config.yaml 被 update 冲掉的 monorepo packages 声明 ([6c8320f](https://github.com/SilentFlower/flower-trellis/commit/6c8320f178037ddad986ee407bf626bbf4a89551))


### 📝 文档 Docs

* **spec:** 沉淀「交互 prompt 用 @inquirer/prompts、禁用经典 inquirer」约定 ([e637608](https://github.com/SilentFlower/flower-trellis/commit/e637608471187cf76e9109c23623b205fe22f7e5))


### 🔧 维护 Chores

* **trellis:** 更新 flower manifest 与 workflow 注入文案 ([34935e5](https://github.com/SilentFlower/flower-trellis/commit/34935e576596f554d8d9e0bedbf36663e808593f))

## [0.2.3](https://github.com/SilentFlower/flower-trellis/compare/v0.2.2...v0.2.3) (2026-06-08)


### ✨ 新功能 Features

* 同步 skill-garden 强化包(commit gate + commit-only)并重建快照 ([01f359d](https://github.com/SilentFlower/flower-trellis/commit/01f359d04d089fedeac9ffccb0b6b42722ec770a))
* 重叠加强化包刷新本仓 workflow/skills(commit gate + commit-only 生效) ([fdef47b](https://github.com/SilentFlower/flower-trellis/commit/fdef47b4bc10c157791081cf9bd169008da4e609))


### 📝 文档 Docs

* **spec:** 沉淀发版流程与 submodule 同步约定到 cli spec ([8e44924](https://github.com/SilentFlower/flower-trellis/commit/8e4492482256668404b28446fc76f6ee74b0c819))

## [0.2.2](https://github.com/SilentFlower/flower-trellis/compare/v0.2.1...v0.2.2) (2026-06-08)


### ✨ 新功能 Features

* 新增 tag 触发的 GitHub Actions 发布工作流(OIDC + provenance) ([bf6d1c7](https://github.com/SilentFlower/flower-trellis/commit/bf6d1c787c0e3b67ef37c8de868f5e868d493467))
* 新增本地一键发布流程(commit-and-tag-version + 快照一致性断言) ([e5c1c89](https://github.com/SilentFlower/flower-trellis/commit/e5c1c89b40f08107ae6cf97873e388928248fb1c))


### 🐛 修复 Bug Fixes

* 发布工作流改用 Node 22(npm trusted publishing 要求 Node ≥ 22.14.0) ([80b8ef9](https://github.com/SilentFlower/flower-trellis/commit/80b8ef9e1c338069ea0bcb9db7ecd147c538fa63))


### 📝 文档 Docs

* 补充发布流程与 submodule 使用说明 ([39db270](https://github.com/SilentFlower/flower-trellis/commit/39db2707de7148ddbc843ce47e82e545ea5e4a64))
