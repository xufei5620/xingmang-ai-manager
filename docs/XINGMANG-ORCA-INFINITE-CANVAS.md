# 星芒 AI 开发交接方案

**Orca 主工作台 · 星芒服务 · Infinite Canvas 创作空间**

2026 年 12 月 21 日　｜　给电脑端开发 AI 的第一版任务书

## 先执行这一轮

在 [星芒原仓](https://github.com/xufei5620/xingmang-ai-manager) 继续开发，保留仓库、历史、正式版和发布渠道。以 Orca 为新客户端的主界面和运行基础，把星芒的服务和 Infinite Canvas 的真实画布接进来。首轮完成下面的 **第 0、1 阶段**，交付能本地启动、可以实际操作的开发版。界面细节留给产品负责人体验后调整。

**首轮演示路径**　打开星芒开发版 → 在 Orca 打开本地项目和终端 → 点左侧「无限画布」→ 新建画布、拖入本地图片、添加并连接视频节点 → 切回工作台，终端仍在 → 再进画布，节点和连线仍在。首轮生成接口可以模拟，必须标明「演示」，不能拿截图、静态 HTML 或假节点代替两个真实工作台。

## 1. 产品最终形态

一个星芒安装包、一个主窗口、一套登录与更新流程。新客户登录星芒后，自动检测 Codex，缺少时引导一键安装，按账号和线路自动配置。进入工作台即可选项目开始使用，无需填写服务地址、Key 或另注册 Orca 账号。

| 常驻左栏 | 打开后的内容 |
|---|---|
| 工作台 | 保留 Orca 完整项目栏、会话、终端、文件、Git、任务与审批。星芒原独立聊天退出主导航，历史数据保留。 |
| 无限画布 | 在同一窗口右侧占满内容区，收起 Orca 项目栏。保留 Infinite Canvas 的项目列表、画布、节点、连线、素材和参数面板。图片、视频、提示词、时间轴都从这里进入。 |
| 工具 | 星芒原有工具安装、更新、配置、修复和环境检查，优先打通 Codex。 |
| 插件、遥控 | 复用 Orca 的插件和手机能力。遥控里统一管理手机、飞书、微信。 |
| 底部 | 余额与用量、设置、星芒账户。清楚显示当前服务来源和扣费归属。 |

左栏用窄图标加中文短标签。统一主题、字体、标题栏、菜单和快捷键。工作台沿用 Orca 原有布局，画布沿用 Infinite Canvas 原有交互。进入画布后不再显示第二套全局导航、独立聊天、登录或渠道设置。此前原型只用于理解布局。入口顺序、图标、宽度和文案集中配置，方便后续调整。

## 2. 原仓和上游如何管理

| 代码 | 建议起点 | 用法 |
|---|---|---|
| [星芒](https://github.com/xufei5620/xingmang-ai-manager) | 从最新稳定的 `main` 建集成分支，以 [v0.2.27](https://github.com/xufei5620/xingmang-ai-manager/tree/v0.2.27) 做老用户回归 | 保留原有构建命令和旧版入口。先新增开发入口，验证完成后再切换正式包。 |
| [Orca v1.4.316](https://github.com/stablyai/orca/tree/v1.4.316) | `2c4d638` | 新版唯一的 Electron 主进程和工作台基础，保留桌面及手机工程。 |
| [Infinite Canvas v1.1.0](https://github.com/basketikun/infinite-canvas/tree/v1.1.0) | `8f53e36` | 复用工作台源码及所需依赖，单独构建画布前端。无需再运行它的 Electron、CLI 服务或公开网站。 |
| [星芒 Rust 分支](https://github.com/xufei5620/xingmang-ai-manager/tree/codex/rust-native) | 保留现有成果 | 暂停整套 UI 的 Rust 重写。安装、配置、媒体等模块经过兼容验证后按需复用。 |

**建议目录**　用 Git subtree 分别引入 `upstreams/orca/` 和 `upstreams/infinite-canvas/`，星芒新增逻辑集中在 `integrations/xingmang/`，上游仅保留必要挂接点。目录是建议值，先核对本地结构。三个工程各自保留构建环境和锁文件，先验证 Electron 原生依赖与打包路径。勿用任一上游覆盖仓库根目录、替换 origin、全量合并 Rust 分支或删除旧代码。

**跟进更新**　在 `docs/upstreams.md` 记录来源、完整提交号、许可、修改文件、同步命令与回滚点。每次只升级一个上游，在测试分支同步指定标签，核对本地改动，再跑回归。保留两个项目的 MIT 声明，核对依赖、商标、素材和模板授权，更新星芒第三方台账。画布来源限定为 `basketikun/infinite-canvas`，避免误用同名项目。

## 3. 四个开发阶段

### 第 0 阶段　核对本机和基线

- 先读星芒根目录 `AGENTS.md`、`docs/COLLABORATION.md`、`docs/MODULE-MAP.md`、`docs/CODEX-ACCOUNT-CONFIG.md` 和 `docs/CANVAS-THIRD-PARTY.md`。核对本机分支、未提交改动和已有集成工作。若正在开发 Rust，用独立 worktree，保留原目录原样。
- 按原仓规范开分支。验证旧版启动基线，记录已有失败。核对两个上游标签和完整提交号。开发版使用独立应用标识、用户数据目录、密钥命名空间和测试配置，关闭上游自动更新与对外发布。
- 盘点重复模块，明确每项由谁负责。Codex 安装、配置写入、会话启动、飞书收发、余额、更新器各只保留一个实际执行方。

### 第 1 阶段　先交付两个真实工作区

- 从 Orca 的 [AppWorkspaceShell.tsx](https://github.com/stablyai/orca/blob/v1.4.316/src/renderer/src/app-shell/AppWorkspaceShell.tsx) 接入左侧导航。保留工作台运行时，切换页面时隐藏工作区或保存视图，不销毁终端和执行中的任务。
- 参照 [画布路由](https://github.com/basketikun/infinite-canvas/blob/v1.1.0/apps/web/src/router.tsx) 复用 `packages/workbench` 的画布列表和项目页。它是内部工作区包，需要星芒自己的启动入口和存储适配。先让本地测试工程可以新建、编辑、保存、重开。
- 优先试用 [WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view) 将独立画布渲染区放在左栏右边。主进程管理显示、尺寸、焦点、弹窗遮挡与销毁。保留画布独立协议、资源根目录、沙箱、CSP 和专用 preload。复核 `electron/canvas-window.ts` 的发送方校验，只有主进程登记的画布实例能调用画布通道。禁止向画布开放终端、通用文件读写或主窗口 IPC。
- 增加独立开发启动命令，建议 `npm run dev:integrated`。旧版 `npm run dev` 仍可用。其余尚未接通的入口明确标注状态。

**验收**　跑通首页演示路径，重启后能打开所保存的测试工程。切换工作台和画布后，键盘焦点、窗口缩放、中文输入、快捷键和弹窗正常。交付真实截图或录屏、启动命令、测试结果和下一轮待确认的 UI 细节。

### 第 2 阶段　接星芒账号、Codex 和真实创作

- **账号与安装**　复用星芒现有登录、双站点线路、密钥签发、工具安装和余额逻辑。Orca 负责启动与恢复会话。接入星芒已有 Codex 安装路径，避免重复下载和改写客户的全局配置。
- **两种来源共存**　默认星芒 API，官方 ChatGPT 订阅可选，官方登录由用户完成。星芒的「新会话默认来源」独立实现。[Orca 原生切换](https://github.com/stablyai/orca/blob/v1.4.316/docs/site/content/docs/agents/codex-hot-swap.mdx) 会影响已打开聊天的下一条消息。按账号、来源、会话绑定独立运行目录和凭据，恢复沿用原来源。不可用时提示，禁止静默切换扣费。画布单独使用星芒图像、视频额度。
- **图片与视频**　对接 [ModelAdapter](https://github.com/basketikun/infinite-canvas/blob/v1.1.0/packages/workbench/src/services/api/models/types.ts) 的 `generateImages`、`createVideoTask`、`queryVideoTask`。复用星芒 `electron/canvas-contract.ts`、`canvas-preload.ts`、`canvas-request-parser.ts`、`canvas-run-service.ts` 等能力。画布只传参数、素材引用和任务编号。真实 Key、渠道和计费由主进程管理。首版关闭任意调用脚本、外部插件和浏览器直连。
- **工程与成片**　跑通提示词 → 图片 → 用作视频首帧 → 查询视频 → 时间轴 → MP4。逐项验证模型的上传、首尾帧、查询和下载协议。任务提交结果未知时先核对原任务，重启续查不得重复扣费。复用星芒 `canvas-v2/` 的时间轴和导出能力。旧工程先提供只读打开或副本导入，原件与素材保留。

**验收**　干净机器登录后能安装并启动 Codex。两个来源同时运行、切换默认值、重启恢复均不串号。用授权测试环境完成一次真实图生视频，断网重连不重复提交。模拟测试与实测结果分开记录。

### 第 3 阶段　手机、联动与升级

- 保留 Orca [移动端](https://github.com/stablyai/orca/tree/v1.4.316/mobile)。先做局域网扫码、查看任务、审批、追加指令、停止和撤销设备，再验证跨网中继、推送、iOS 与 Android 签名。官方 Relay 需要登录，单独确认服务接入与成本。飞书和微信沿用同一任务权限和去重逻辑。
- 让 Codex 通过受限 MCP 工具读取当前画布、创建节点和编排任务。提交付费生成前显示预计请求数并确认。手机首版先看进度和结果，完整手机画布编辑后续评估。
- Windows、macOS 分别验证安装、升级、恢复和卸载。正式包沿用星芒签名、应用身份和更新渠道，移除上游发布配置。先走小范围测试，保留旧版回退路径。

## 4. 电脑端 AI 的交付要求

按当前原仓规范执行相关检查，提交前至少运行 `npm run typecheck` 和 `npm test`。涉及 renderer-v2 时加跑 `npm run check:v2` 与 `npm run test:v2`，涉及画布时补跑 `npm run test:canvas`。合并前执行 `npm run selfcheck`、`npm run checklist`，另跑两个上游的相关构建与集成版冒烟测试。

本轮按第 0、1 阶段直接动手。交付时写明分支、改动文件、启动和回退方法、已通过的测试、尚未接通的服务及阻塞原因。无需改正式版默认入口、推送远端、发布安装包或调用客户付费接口。遇到缺少签名、真实账号或移动设备时，先完成能独立验证的部分。
