# M0-02 三区目录与门禁

落点 `docs/1.0/02-directory-and-gates.md`。状态：已验收（主控 M · Claude-win，2026-12-22）。基线 [v1-orca @ 79806382](https://github.com/xufei5620/xingmang-ai-manager/tree/798063824c3382a7dc6574ec89616e591c3941f8)，依据 [99b53f10 §3.1、§3.3](https://github.com/xufei5620/xingmang-ai-manager/blob/99b53f10983975ffb56edfb83d27aa95dd511b39/docs/XINGMANG-AI-1.0-SPEC.md#L89-L122)、§2.4、§6.1、§8.1 第 2 项和 §8.3。勾选表示实施方交出对应测试记录，当前均待实施。

## 1. 目录和依赖

| 路径 | 允许 | 阻断 |
| --- | --- | --- |
| `electron/` | 根 tsc 唯一桌面宿主，沿用 platform 安全分流。认证、凭据、计费、更新、文件、遥控和会话撤销由宿主负责。只在 `electron/adapters/` 装配工作台子包、Broker 和画布桥 | 直接导入 vendor 源树、另起桌面生命周期、从 UI 接收任意路径或执行脚本 |
| `vendor/{orca,infinite-canvas}/` | 分别钉住上游 2c4d6387、8f53e360，独立依赖与产物，保留各自 MIT LICENSE/NOTICE | 跨项目深导入、运行时打补丁、把星芒业务写入上游、套用根专有许可 |
| `xingmang/` | `core/` 纯协议，`panels/` 自研界面，`overlays/` 主题、文案与去云替换。设置 `@xingmang/core/*` 的 TS 和构建别名，宿主使用类型或独立编译的契约产物 | core 引入 Node/Electron、循环依赖、界面绕过 IPC 接触密钥。不能让根 tsc 跨 rootDir 误编译 |
| 根辅助目录 | `bundled-catalog/` 只放通用兜底数据，`scripts/` 放门禁，`src/` 迁移期保留 | 任何旧产物、预览账号、商业配置、调试绝对路径和未登记资源混入成品 |

补丁预算建议以受审上游快照为起点，未登记差异预算为零。逐文件登记上游 SHA、路径、变更原因、负责人、允许增删行数、到期复核点及测试，代码修改标 `// XINGMANG-HOOK:`，不可注释文件按摘要登记。增删、改名、二进制及生成物须可追溯。超额或漂移阻断，不能在同一次构建自动重置基线。01 的依赖补丁清单另验。

## 2. 旧画布退役清单

**M0 先断开旧写入和发布依赖，再移除内核。M2 接入新视图并完成行为验收。** 仅对 1.0 分支生效。空壳阶段未就绪能力须隐藏且拒绝调用，缺能力不可判首发通过。

- [ ] 先存上游版本、旧门禁断言清单和只读样本。按 §3.4 完成本机未提交资产备份核对，保留 [#2561](https://github.com/xufei5620/xingmang-ai-manager/pull/2561) 登录、导航、设置、画布切换及上游更新冲突对照，禁止带入原型 host.cjs、预览目录或补丁队列。删除源码不删用户项目、媒体与兼容解析器。
- [ ] 按 T13 退役 `canvas-v2/` 全目录、`KERNEL_SOURCE.json` 与旧 token/codec 引用。按 T14 专列 [src/App.tsx:1892](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/src/App.tsx#L1892) 冻结树调用。优先在宿主兼容层安全拒绝旧入口，确需改 legacy 时由主控先确认最小范围并留测试。保留 legacy 两套启动/编译入口和回归，禁止残留可触发旧写入的路径。
- [ ] [electron/ipc-contract.ts:1811–1837](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/electron/ipc-contract.ts#L1811-L1837) 及 2288–2295、`preload.ts:203–210`、`ipc.ts`、`ipc-channel-policy.ts:290–301`、`ipc/handlers/{window,ai-library}.ts`、`main.ts:3097–3130`、`preload.test.ts` 与 IPC 测试同步变更。逐条处置 `canvas:` 下 open、list-projects、open-project、add-project-image、add-project-media、open-video-project、create-project。清掉旧 handler，按新契约重绑列表、打开、新建及媒体写入，视频旧项目只读。保留夹在其中的 `library:list`。核对 invoke 清单、权限、入参、调用点一一对应，禁用旁路注册。
- [ ] [CreatePage.tsx](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/src/renderer-v2/features/create/CreatePage.tsx#L365-L391) 去掉 549、661–668 片段合成卡片及操作，删除失联时自动迁移分支。退役 `electron/video-studio-to-canvas-migration.ts:535–558` 的建目录、create/save/open 链。替换 `canvas-blank-project.ts`、`canvas-project-{image,media}-intake.ts` 的旧目标，新媒体只进 04 的当前租户新库。同步 `CreatePage.test.tsx`、`canvas-intake{,.test}.tsx`、`src/renderer-v2/testing/app-fixture.tsx`、`video-studio/canvas-timeline/codecs.ts` 与 `browser-check.mjs`。缺失关联连续打开两次，旧项目和新项目数量均不得增加。
- [ ] 历史预览独立只读。避开 `canvas-project-store.ts:634–640` 更新 lastOpenedAt、`ai-video-task-store.ts:403–423` 可能改名、旧聊天索引清理和自动修复。只读及可写副本各测两遍，记录文件清单、摘要、时间字段、损坏占位、项目数与写调用计数，差异和写尝试均为零。显式另存才写新副本。
- [ ] `electron-builder.config.cjs` 的三平台 .xingcanvas 关联、`electron/main.ts:972–989,3487–3510`、`canvas-project-file-launch.ts` 和 [canvas-window.ts:1901–1938](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/electron/canvas-window.ts#L1901-L1938) 同步替换。冷启动、second-instance、open-file **接收时**绑定 (siteId,userId,sessionRevision)，异步读前后、展示及提交前复验。撤销立即清空旧队列、取消在途、丢弃迟到结果。未登录文件只保留待确认意图，登录后明确选定目标才读。重启去重，保留过期和路径检查。挂起首份再投第二份，测 A→B、同 ID 跨站、A→B→A 和登出，第二份读/展/写均为零。若取消关联，则三平台注册和入口一起撤除并测安装覆盖。
- [ ] 退役 `scripts/{sync-canvas-kernel.mjs,canvas-kernel-source.cjs,trim-canvas-lockfile.cjs,build-canvas.mjs,copy-canvas-assets.mjs}` 及旧复制测试。根 `package.json` 逐查 canvas:prepare、test:canvas、dev:v2:runtime、predev:runtime、dev:runtime 的 wait-on、precompile:runtime、compile:runtime、start、test:scripts、test:ui 及间接调用。用 01 的独立 UI 构建和清洁 staging 取代旧复制，核对 `electron-builder.config.cjs` 的 dist-canvas 清单。清理旧专用依赖并重验根锁，保留仍被引用项。
- [ ] 更新 `vite.config.ts`、`vitest.config.ts` canvas project、`scripts/{vitest-shards.mjs,renderer-single-copy.mjs}` 及测试，取消旧内核共享根依赖的假设，按各自构建树验证单实例。迁移 `electron/fixtures/canvas-kernel-contract/`、`canvas-kernel-contract.test.ts` 及兼容样本。`scripts/third-party-collector.mjs`、`third-party-notices.cjs` 及测试改读新产物，核对 `docs/CANVAS-THIRD-PARTY.md` 与 `docs/canvas-third-party.json`，删除失效豁免，保留真实归属。
- [ ] 替换 `e2e/canvas-kernel-smoke.mjs`，核对 `e2e/canvas-close-*`、`canvas-timeline-export-fixture.{html,ts}`、`harness.mjs`、`scripts/manual-acceptance/canvas-window-smoke.mjs`。新测试逐断言生成实测证据，不得硬编码通过或以删测试降门槛。
- [ ] 更新 `.github/workflows/quality.yml` 的构建后双边界、桌面冒烟、证据上传、分片及汇总，`release-build.yml`、`publish-release.yml` 与 `scripts/run-release-build.cjs` 同步新构建顺序。更新 `scripts/{ci,release,package,publish}-workflow-config.test.cjs`，特别是 ci 的 370、573、769、2781 附近。改 `ci-change-scope.cjs` 将新锁、vendor、adapters、panels 及构建脚本纳入 Mac 打包检查，涉及安装/升级的输入联动 upgrade smoke。保留未知差异全检。`report-removed-guards.cjs` 更新受保护脚本及旧跳过项，禁止整树豁免 vendor。同步 AGENTS 的 T13、可靠性与手验说明。
- [ ] [CODEOWNERS](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/.github/CODEOWNERS) 删除旧 index.html、KERNEL_SOURCE.json 路径，保留 IPC、platform、canvas-contract、request-parser、project-package、preload、prompt-preset-store 或逐一迁移到继任路径。新增 adapters、协议/CSP、两棵 vendor 的入口/锁/补丁、core、站点清单与新门禁归属。验证样例变更命中审查人，单独核对分支保护。

## 3. 新 WebContentsView

- 仅右侧独立 View，四视图与分屏可切换。固定 `xingmang-canvas://app/`、独立 rendererRoot、独立 session、受限 `canvas-preload.ts`，sandbox 和 contextIsolation 开，nodeIntegration 关。仅在所属 session 装协议和权限策略，资源交给 `resolvePackagedApplicationFile`，响应头强制 CSP 与 nosniff。继承 [canvas-protocol.ts:17–32](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/electron/canvas-protocol.ts#L17-L32) 的 script/worker self、connect 仅 xingmang-asset、禁止 frame/object/form。拒绝站外导航、新窗口、下载、权限、目录穿越和错误 origin。
- 断言 `window.xingmang === undefined`，只暴露 `canvasHostChannels` 最小子集。校验发送方 WebContents、主 frame、精确 origin、字段白名单、大小与会话。凭据只在宿主静态适配器内使用。禁用 [动态脚本入口](https://github.com/basketikun/infinite-canvas/blob/8f53e3604398534558bf799d9eeb67c7b6e80e0e/packages/model-runtime/src/script.ts#L234-L240)。保留 I15 原生对话框与拖放特例的路径、链接、打开后复验，不新增路径通道。
- 下拉、弹窗、设置、确认卡出现时由宿主隐藏或移开原生 View 并移交焦点，覆盖嵌套弹层、缩放、DPI、最小化恢复。最后一层关闭才复位，断言无穿透。画布聚焦时粘贴、撤销、滚轮各生效一次。同账号切换工作台保留未保存内容，切号销毁旧视图并撤销待审批和旧租约。退出显式清理 WebContents 与监听器。

## 4. 门禁迁移表

以下脚本均相对 `scripts/`。新门禁及测试必须接入 CI 和最终汇总。迁移前后逐项映射断言，只有继任门禁已能拦截对应反例才退役旧项。

| 门禁 | 现状 | 1.0 处置 |
| --- | --- | --- |
| verify-canvas-renderer-boundary.test.cjs、verify-canvas-network-boundary.test.cjs | 旧源码与 dist，缺 dist 时有条件跳过 | 迁移至新 UI 源、worker 和最终资源。保留主窗凭据检查。构建后强制 XINGMANG_REQUIRE_CANVAS_DIST=1，缺件失败 |
| verify-canvas-external-links.test.cjs | 旧内核链接和主窗分表 | 保留分表，改验新源、实际导航和空白名单 |
| verify-canvas-provenance.test.cjs、verify-canvas-kernel-source.test.cjs | 根锁裁剪、旧内核 tag/文件清单 | 退役旧假设，迁到 verify-vendor-licenses、verify-vendor-diff-budget，保留逐文件来源、链接拒绝和补丁复核 |
| verify-drama-parse-parity.test.cjs | 两份解析代码镜像 | 确认镜像消失后退役字节比较，保留旧数据只读金样和拒绝样本 |
| verify-renderer-{boundary,style}.test.cjs、verify-app.test.cjs | 双渲染树边界、风格与应用冒烟 | 保留，扩展自研区与独立画布导入限制，保留 legacy 检测 |
| verify-package-site.cjs、publish-guard.cjs | 元数据、feed 与跨站文件摘要 | 保留并增加下节成品四项及错包反例 |
| verify-packaged-hardening、verify-release-{environment,artifacts}、verify-macos-free-{artifacts,signing}、verify-linux-deb、verify-update-feed、verify-chatgpt-cos-index | 加固、分发、平台和索引 | 保留原适用范围及测试，按 03/08 衔接，禁止绕过旧流程 |
| verify-toolchains、verify-main-ownership、verify-vendor-diff-budget、verify-vendor-licenses、verify-brand-scrub | 新增 | 按 01、本契约和 07 查工具链、生命周期、上游差异、归属及源码与包内去品牌 |
| verify-canvas-view、verify-canvas-retirement、verify-package-site-runtime | 新增 | 检查实际 View、旧写入不可达与站点行为。缺输入、无断言、超时或应跑未跑均失败 |

## 5. 双站成品防混装

Windows 与 macOS 逐站逐架构，在隔离配置、生产网络阻断的安装包上运行。由独立 CI 矩阵显式提供预期 site/version/platform/arch，不能从被测包或同一构建环境变量反推。保留 `verify-package-site.cjs --site <xm|api> --version <版本> --resources <目录>`、版本与签名、`publish-guard.cjs --other-site`。xm 包应无站点字段，api 包必须精确写 api，异常值拒绝。构建脚本严检和运行期缺省行为要分开测试。

| 项目 | 独立实测判据 | 负向 |
| --- | --- | --- |
| 服务入口 | 从最终服务启动到模拟传输层，捕获实际 realm、账号域和首个目标，xm→solov、api→solov-api，另一域登录和恢复均拒绝 | 只互换两包服务 JS，元数据、feed 和 UI 原样，两个方向都必须报选站错误 |
| 欢迎页客服 | 未登录打开客服，解码实际二维码并核对复制链接，均须匹配独立审定站点表 | 单换图、单换链接、缺图各失败 |
| 工作台反馈 | 同站模拟登录后打开反馈，解码渲染结果，核对实际目标 | 仅换反馈资源或编译选站值须失败 |
| 更新源 | generic、规范化完整目录、运行时最终请求与站点状态源一致，使用模拟传输 | 同域换目录、另一站 feed、错误 provider 或运行时改道须失败 |

反例在隔离副本或测试包上做。若签名先拦截，另用可启动的预签测试夹具证明行为门禁能独立捕获服务错站。共享 panel.js 同字节而四项正确须放行。记录输入摘要、预期/实测站点、失败断言和退出码，不记令牌、客户数据或二维码内容。

建议新增 `node scripts/verify-package-site-runtime.cjs --site <站点> --version <版本> --platform <平台> --arch <架构> --resources <目录>`。在专用无生产访问作业执行 `node --test scripts/verify-package-site.test.cjs scripts/verify-package-site-runtime.test.cjs scripts/verify-canvas-view.test.cjs scripts/verify-canvas-retirement.test.cjs`，保留旧正反例并加入上述故障注入。逐例核验拒绝原因，不能把启动崩溃当成拦截成功。

**证据与限制**　[现门禁:63–88](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/scripts/verify-package-site.cjs#L63-L88) 只读更新配置与包元数据。[原型 build.mjs:44](https://github.com/xufei5620/xingmang-ai-manager/blob/2c8a6cf8efc24344cda83308552fc23abd936bd6/integrations/orca/build.mjs#L44) 和 `host/entry.ts:16` 注入服务站点，`panel/welcome/index.tsx:45–46` 按站生成客服码，[反馈补丁:3904–3915](https://github.com/xufei5620/xingmang-ai-manager/blob/2c8a6cf8efc24344cda83308552fc23abd936bd6/integrations/orca/patches/integrated-settings.patch#L3904-L3915) 另读编译变量。三处须独立验。

- Node 24.24.0 离线抽取基线 assertPackageSite 与版本、URL 函数，用 JSON 子集夹具代替 YAML 解析和 asar。两站各单换服务、欢迎、反馈、feed、元数据，共 10 例。原判定放过服务、欢迎、反馈共 6 例，拟议行为比较模型拒绝 10/10，两个同 panel 正样本通过。未交换真实包。
- 同环境抽取 `canvas-window.ts:798–809,1901–1938`，模拟首读挂起后切号，读取桩记录后主动中止。A→B 第二份以 B 开始读，A→B→A 以 A 新会话开始读。未模拟写库。另测旧 inbox 连投两份只取最后一份，不能用它代替排队测试。
- 离线调用 `ci-change-scope.cjs` 文件判定函数，单改 `vendor/orca/pnpm-lock.yaml` 或 `electron/adapters/orca.ts` 都触发一般检查，但不命中 Mac 特殊打包与升级冒烟路径。根锁命中两者。新增路径必须补分流测试。
- 未运行完整 CI、真实 WebContentsView、双站包、签名、安装、升级和真机切号。交付为契约，实施验证另行验收。
