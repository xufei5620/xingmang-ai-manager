# 模块地图 · 主进程：IPC 边界、命令执行、配置、画布与平台层

> 总述、四套跨进程通道和其他分册见 [`../MODULE-MAP.md`](../MODULE-MAP.md)。每个模块一句话，**一律以代码为准**；加了新模块在这里补一行。

## IPC 边界与 URL 策略（主窗口那一套三件组）

- `ipc-contract.ts` — **主窗口业务通道的类型真相源**（另两套见总述）：`ipcInvokeChannels` / `ipcEventChannels` 两张通道表 + `XingmangApi` 接口，`as const satisfies` 让通道表和接口对齐。只许 `import type`；值导出只能来自零 Node 依赖的模块（现在是 `catalog.ts` 的 `providerIds` / `managedCliKeyProfiles` 和 `relay-sites.ts` 的一组站点常量），否则 Vite 会把 `node:fs` 打进渲染包（I6）。列在 CODEOWNERS 里，加通道要让 yoyo 看见（T1）
- `preload.ts` — 主窗口的 sandbox 桥，暴露 `window.xingmang`。sandbox 下不能 require 本地模块，所以**手抄了一份通道表**，用 `satisfies` 钉住契约类型，`preload.test.ts` 钉住内容；这份重复是有意的，别"消除"（I7、T1）
- `ipc.ts` — `registerIpcHandlers` 是主窗口业务通道的薄入口：建好 `registerTrustedHandler`（校验 sender URL、结构化日志、等账号、统一 dispose，I4），交给 `ipc/handlers/` 下各域注册，最后统一撤销。每条通道日志记什么、要不要等账号照 `ipc-channel-policy.ts` 那张表办（I3、I13）。`IpcRegistrationOptions`（main.ts 交进来的全部依赖）也定义在这里。`ipc.test.ts` 把实际注册的通道和契约排序比对，漏注册、多注册都会红
- `ipc/trusted-handler.ts` — 主窗口业务通道（`ipc.ts`）与 1.0 新界面隔离桥（`ui-bridge/register.ts`）共用的受信任 IPC 注册器 `createTrustedIpcRegistrar`：统一做发送方 URL 校验、等待账号恢复、按 `accountWork` 隔离重入并在需要时用 `mapError` 把失败收口成结构化返回值（I4）
- `ipc/handlers/` — 主窗口业务通道的处理器，按域一个文件（#1070 第 7 步从 `ipc.ts` 原样搬出）：`ipc/handlers/system.ts`（平台能力、本机检测）、`ipc/handlers/config.ts`（工具配置读写、切换账号来源、补模板、查型号）、`ipc/handlers/external-clients.ts`、`ipc/handlers/launch.ts`（选工作目录、打开命令行工具和 Codex 桌面端，敏感目录提醒和试写都在这）、`ipc/handlers/tools.ts`（Node.js、Python、Git、命令行工具和 Codex 桌面端的装卸与状态）、`ipc/handlers/window.ts`（窗口、外链、网络设置、画布窗口；画布项目的列出、打开和「新建画布」那条 `canvas:create-project`）、`ipc/handlers/updates.ts`、`ipc/handlers/sessions.ts`、`ipc/handlers/settings.ts`、`ipc/handlers/diagnostics.ts`、`ipc/handlers/runtime-logs.ts`（含反馈报告和「打开所在位置」）、`ipc/handlers/backups.ts`、`ipc/handlers/extensions.ts`、`ipc/handlers/account.ts`（登录、会话、本机账号、公告、密码）、`ipc/handlers/acceleration.ts`、`ipc/handlers/account-billing.ts`、`ipc/handlers/account-usage.ts`、`ipc/handlers/account-keys.ts`（签发、写进工具、撤销）、`ipc/handlers/ai-chat.ts`、`ipc/handlers/ai-video.ts`（视频剪辑页出视频片段、写分镜、存成片；作品库里视频的读字节、用播放器打开、另存，都按编号找文件，路径不出主进程；AI 作品文件夹里没有时经 `holderOf` 到当前账号的画布项目文件夹里找，`ai-chat` 的复制、另存、右键菜单同样）、`ipc/handlers/ai-library.ts`（主窗口作品库那一条 `library:list`，只列不读文件；融合第 5 步起经 `canvas-project-asset-manager.ts` 的 `listLibrary` 连画布项目里生成的一起列；同一个文件里还有「添加到画布」那一条 `canvas:add-project-image` / `canvas:add-project-media`，按当前登录的账号交给 `canvas-project-image-intake.ts` / `canvas-project-media-intake.ts`）、`ipc/handlers/data-transfer.ts`、`ipc/handlers/storage.ts`（「设置 › 备份迁移 › 星芒占用空间」统计与清理）、`ipc/handlers/codex-remote.ts` / `ipc/handlers/codex-remote-weixin.ts`（手机遥控 Codex 与微信扫码）、`ipc/handlers/antigravity.ts`（Antigravity 命令行和桌面端的检测、一键装、带着设置打开、切换账号来源；密钥在这里按需签）。各域的处理器通过 `register*Handlers` 注册；几个域都要用的（账号服务、签发包装、备份上下文、取密钥、导出记录、敏感剪贴板）在 `ipc/handlers/context.ts` 的 `createIpcHandlerContext` 里建一份，检测失败日志拼装由 `ipc/handlers/detection-failures.ts` 供首页与外部客户端共用，域文件之间不互相 import。入参一律用 `ipc/parsers/` 的手写 `parse*` 函数校验、出中文错误（I5，别换成 zod）
- `ipc/handler-log.ts` — 通道调用成功那一行日志的中文说法和字段（`ipcSuccessMessage` / `ipcLogDetail`），加速页轮询状态的去重键 `accelerationStateLogKey`；只给 `ipc.ts` 的包装用
- `ipc/parsers/` — 主窗口业务通道的入参解析，按域一个文件（#1070 第 6 步从 `ipc.ts` 原样搬出）：`ipc/parsers/common.ts`（`requiredString` / `optionalString` / `optionalBoolean` / `stringArray`，对象判断用 `input-guards.ts` 的 `isRecord`）、`ipc/parsers/system.ts`（窗口、诊断、更新、检测、渲染层报错）、`ipc/parsers/settings.ts`、`ipc/parsers/extensions.ts`（MCP、插件市场、Skill）、`ipc/parsers/tools.ts`（命令行工具和 Codex 桌面端的安装、配置、启动，选工作目录）、`ipc/parsers/sessions.ts`、`ipc/parsers/account.ts`（登录注册、密码、协议）、`ipc/parsers/account-billing.ts`（充值、订阅支付）、`ipc/parsers/account-usage.ts`（用量、看板、任务）、`ipc/parsers/account-keys.ts`（密钥增删改、写进工具）、`ipc/parsers/ai-chat.ts`（对话、生图、图片变清晰，生图带参考图时的图片编号）、`ipc/parsers/ai-video.ts`（出视频那份和画布共用 `canvas-request-parser.ts` 的 `parseVideoGenerateInput`，主窗口只收参考图）、`ipc/parsers/ai-library.ts`（作品库列表：从第几条起、一页几条、哪一类、搜索的字、页面交来的成片编号和搜到的编号，各有上限，编号只认作品库那一种样子；可选的画布项目编号只认项目编号那一种样子）、`ipc/parsers/canvas-project-image.ts`（「添加到画布」：收图片或音视频编号加项目编号或新建项目名，名字不收控制字符、最长 128 字，多一个字段就拒）、`ipc/parsers/codex-remote.ts` / `ipc/parsers/codex-remote-weixin.ts`（渠道名、飞书凭据与微信扫码）。只认已知字段、限长、拒 NUL，报错是能直接上屏的中文；路径、密钥、网址相关的几个在同目录的测试里直接钉住，其余经 `ipc.test.ts` 的处理器用例覆盖
- `ipc-channel-policy.ts` — 主窗口业务通道的策略表 `ipcChannelPolicies`：键是契约里的通道名，每条必填 `log`（成功、失败记不记，入参给不给日志）和 `account`（要不要等账号恢复、在不在账号工作里跑、跑完核不核对账号），可选 `label` 是日志里的中文名。漏一条、拼错一条是编译错（#1071 第 1 条）。`config:reveal-api-key`、记住密码两条通道和聊天记录读写都标了成功不记
- `security.ts` — URL 策略的单一来源：`isTrustedIpcSenderUrl`（IPC 发送方校验，主窗口、画布、platform 三套 handler 都用它，I4）、`isAllowedAppNavigationUrl`（窗口内导航）、`resolveAllowedExternalUrl` / `isAllowedExternalUrl`（外链白名单，只认 https 和 `ms-windows-store:`，要求 `href` **全等**，防 `xm.solov.cc.evil.com` 这类前缀绕过，I12；打开外链的地方交给浏览器的是前者返回的白名单那一条，不是调用方给的原文）、`resolvePackagedApplicationFile`（`xingmang://` 与 `xingmang-canvas://` 共用的防穿越解析，I15）；另有 `hasDisallowedPackagedDebugSwitch`，打包版由 `platform/entry.ts` 在分出任何一支之前调用，拒绝 `--inspect` / `--remote-debugging-*` 和能让 Chromium 拉起命令的 `--gpu-launcher`、`--*-cmd-prefix`、`--browser-subprocess-path`；照 Chromium 的读法，单短横线和 Windows 上的斜杠写法同样拦。Windows 打包版另有白名单 `resolvePackagedLaunchArguments`：只认开机自启、更新后重开、卸载清理、加速辅助、通知唤起、深链和 `--user-data-dir` 这几样，别的开关去掉后重新打开一次（不是打不开），黑名单上的照旧直接退出；Mac 不提权、Linux 不许 root，只用黑名单。残余风险写在源码注释里（#1065）
- `app-protocol.ts` — 主窗口 `xingmang://` 回包的安全策略响应头：和 `index.html` 的 `<meta>` 一字不差（测试钉住），页面本身规矩不变；视频剪辑拼片的后台线程只认自己脚本的响应头、不继承 `<meta>`，靠它才连不了外站（#1406 P3-2）。音视频只有一条 `media-src xingmang-asset:`（融合第 2 步，产品负责人 2026-11-09 亲手回「看片放开」）：页面里只放得了作品库里当前账号的音视频，`xingmang-asset://` 的每次读取主进程都按账号认过（`ai-asset-protocol.ts`）；没有 `'self'`、`blob:`、`data:`、远程地址，不许再扩大。只能在协议回包里带，`webRequest.onHeadersReceived` 注入的头到不了后台线程（Electron 43 实测）
- `input-guards.ts` — 最基础的输入检查（`isRecord`、`isStringArray`、`filterStrings`、`isPromiseLike`），零依赖、渲染层也能值导入（I6）；只判断不出报错文案。主进程和 renderer-v2 各文件自己那份 `isRecord` 已全部换成这一份（#1071 第 3 条、#1070），只有要和画布逐字一样的 `drama-parse.ts` 还留着；`codex-config-toml.ts` 的 `isTomlTable` 在它上面再排除 Date
- `pasted-api-key.ts` — 客户自己粘贴的密钥先去掉夹着的空格、零宽字符（`normalizePastedApiKey`，深查 J7）：页面 `manualKeyIssue` 查格式，主进程 `models:list`、`config:save`、`config:configure-external-tool` 检测和保存前都过这一遍；Tab、换行这类控制字符不去，照旧整串拒掉（`fetchAvailableModels`、`parseExternalClientConfigRequest`）。打码的那串（带 `*`、`•` 这类掩码字符，`isMaskedApiKey`）这几处都不拿去问服务端，直接说「这是打码后的密钥…」；格式不对的统一说 `pastedApiKeyFormatMessage`。零依赖、渲染层也能值导入（I6）
- `email-verification-code.ts` — 注册邮件里的验证码先去掉空白和零宽字符、全角字母数字换半角，整串是 6 位十六进制时转小写（`normalizeEmailVerificationCode`，表单 F8）：new-api 的验证码是小写十六进制、一字不差地比。renderer-v2 注册框提交前、主进程 `parseAccountRegisterInput` 收下时都过这一遍。零依赖、渲染层也能值导入（I6）

### 第四套 IPC 组（1.0 新界面隔离桥）
- `ui-bridge/contract.ts` — 1.0 新界面隔离桥的通道名（`uiBridgeInvokeChannels` / `uiBridgeEventChannels`）与 `XingmangUiApi` 类型契约真相源（只许 `import type`，I6、T1，列入 CODEOWNERS）
- `ui-bridge/preload.ts` — 1.0 新界面专属 sandbox preload，暴露 `window.xingmangUi`；通道表为 sandbox 约束下的字面量副本（I7、T1，由 `preload.test.ts` 钉住，列入 CODEOWNERS）
- `ui-bridge/policy.ts` — 1.0 隔离桥全量通道策略表 `uiBridgeChannelPolicies`（标明每条通道日志策略 `normal`/`quiet-success`/`secret` 与账号作用域 `none`/`scoped`/`scoped-may-end-session`）
- `ui-bridge/validators.ts` — 1.0 隔离桥每条通道的严格入参白名单校验器（`uiBridgeValidators`，I5），拒绝未知字段、越界长度与示例专用字段
- `ui-bridge/register.ts` — `registerUiBridgeHandlers`：复用 `ipc/trusted-handler.ts`，只放行主窗口主框架（I4），按策略记录成功与 `ok:false`/异常摘要日志，并把校验/切号/内部异常统一收口为结构化 `UiResult` 错误返回给新界面
- `ui-bridge/registrar.ts` — 上面四个最早的领域和 `ui-bridge/domains/` 共用的注册器 `createUiBridgeRegistrar`：主窗口主框架校验、日志、切号判断、`sendToUiMainFrame` 发事件
- `ui-bridge/core/` — `xingmang/core` 契约的原样副本，由 `scripts/sync-ui-contracts.cjs` 抄，不要手改（`core.test.ts` 逐份核对）
- `ui-bridge/domains/` — 1.0 其余领域：`define.ts`（`defineUiDomain`，漏方法、漏日志策略、漏入参核对都是编译错）、`registry.ts`（总表，每个领域一行，列入 CODEOWNERS）、`register.ts`（登记方法和事件，每次请求核对界面显示的是不是当前这次登录）、`types.ts`（从总表推出界面拿到的类型）。加领域照 `docs/1.0/17-add-a-domain.md`
- `bootstrap/ui-domains/` — 各领域在主进程这一半：`types.ts`（公用环境 `UiDomainEnvironment` 和运行时要实现的几个口子）、`registry.ts`（接通了的才登记）、`host.ts`（建服务、换账号前最多等 10 秒、断网恢复、窗口释放、退出前还有几件在跑、收尾；一个领域出错不影响别的）
- `bootstrap/ui-support-host.ts` — 帮助、检测、日志、诊断包要用的本机能力（跑检测、读日志、截图、剪贴板、确认框）合成一份，交给 `ui-domains` 的 `support`
- `app-center/` — 1.0 应用中心：`choice-store.ts`（左侧栏放哪几个，每个账号一个文件）、`service.ts`（各应用在做的和等客户点头的一次取全、哪一页开着、弹窗时画布让位）
- `diagnostic-bundle/` — 1.0 诊断包和给客户看的检测、日志文字：`bundle.ts`（只收列好的几项）、`redactor.ts`（去密钥、用户名、路径，写出前再整份查）、`zip.ts`、`check-presentation.ts`、`log-view.ts`
- `bots/` — 1.0 的 Bot：`bots-service.ts`（对界面的接口）、`bot-session.ts`（一个账号的一套：排队、定时、停止、断电恢复）、`bot-store.ts`（加密存盘）、`tidy-*.ts`（文件整理和还原）、`custom-*.ts`（自己建）、`news-engine.ts` 和 `web-reader.ts`（只读客户加的网站）。这个文件夹里不许启动别的程序，用例盯着
- `bootstrap/ui-domains/unattended.ts` — 没人看着的几个领域共用的模型入口和 60 秒计数器；`print-page-window.ts` 是打印用的隔离窗口，`start-at-login.ts` 只读“开机自动启动”开没开

## 命令执行与安全边界（本项目真正的复杂度在这里）

- `command-runner.ts` — **全仓最关键模块**，所有子进程从这里起：`runCommand` 只走 `execFile`/`spawn` + argv 数组、硬编码不开 shell（I1）；`trustedCommandEnvironment` 剥掉 `NODE_OPTIONS`、`PSModulePath`、`LD_PRELOAD` 这类几十个能让子进程启动即加载外来代码的变量并重建机器级 PATH，跨提权边界必须配 `trustedOnly:true` 用它（I2，只能加禁止项，T4）；`commandEnvironment` 是同用户路径的净化基底；`findExecutable` 不调 `where`/`which`/shell，`windowsSystemExecutable` 给系统程序绝对路径（I14）；`redactCommandText` 是日志脱敏第一层（I13）；停命令（超时、取消、输出超限）时 Windows 用 System32 的 `taskkill /T` 连整棵树一起停，Mac / Linux 让命令自成进程组、整组发信号，星芒退出时还没跑完的也整组收掉（C-5）
- `trusted-temp.ts` — Windows 上受 ACL 保护的临时目录与安装包缓存根（`XingMangAI\InstallerCache`）：`createTrustedTemporaryDirectory` / `ensureTrustedDirectory` 建目录后用 icacls 或 PowerShell 收紧权限、核对属主，提权安装只从这里拿下载物，防低权限进程在下载与执行之间偷换文件
- `system-shell.ts` — 替主进程"打开网址 / 打开文件夹"：Windows 上不在（可能提权的）Electron 进程里直接 ShellExecute，而是用从可信 SystemRoot 定位的 `explorer.exe` + 可信环境转交给交互式外壳（I14、I2）；只有微软商店 URI 例外走 `shell.openExternal`。ipc、画布窗口、外部客户端、Codex 桌面端等都用它
- `trusted-native-cli.ts` — Windows 原生 CLI（`.exe`）的 Authenticode 签名核对与暂存：按工具钉发布者主体名，Grok 还钉签发 CA（X.AI LLC 与 X Corp. 两张证书都认，名单与 `scripts/sync-grok-cos.cjs` 的 SIGNERS 是同一份、改要两处一起改）；Antigravity 的 agy 也在这张表里（不是 `ProviderId`，钉 Google LLC 和 DigiCert 那张签发 CA，与 `scripts/sync-antigravity-cli-cos.cjs` 的 WINDOWS_SIGNER 同一份，那边的测试逐条核对）；只认单链接普通文件，核过签名再算 sha256 放进受管目录。由 `grok-installer.ts`、`antigravity-cli-installer.ts` 使用；Antigravity 桌面端的 Windows 安装包也是这张 Google LLC 证书签的，`antigravity-desktop-windows.ts` 用同一条核它
- `system-certificate-trust.ts` — 公司审计网关、杀软网页扫描会换掉 HTTPS 证书，Chromium 信系统证书库所以登录正常，Node 写的 npm 却装不上。这里只给同用户路径的子进程环境加 `NODE_USE_SYSTEM_CA=1`（用户自己设过就不动），并在仍失败时判断是哪种情况好给对下一步提示；`trustedCommandEnvironment` 会剥掉它，因为跨提权边界时当前用户的证书库是低权限一侧可写的（I2）
- `manual-redirect-fetch.ts` — 让 Electron `net.fetch` 的 `redirect:'manual'` 表现得和 undici 一样（返回不带正文的 3xx，并当场取消请求）。不包这一层时，安装包下载的第一跳重定向必定报 "Redirect was cancelled"，账号与中转请求也认不出强制门户、没法切线路（#1064）；`main.ts` 给它发出去的每个 Chromium 会话 fetch 都包了这一层（I10）
- `fresh-connection-fetch.ts` / `chromium-session-fetch.ts` — POST 这一类请求每次从新建的连接发出：Chromium 重用旧连接时会自己把同一个请求再发一次，可能扣两次钱（#2562 A4-1）。借一个空着的内存会话，先关掉它的旧连接再发，代理跟着原来的会话；`main.ts` 的 `chromiumSessionFetch` 就是它。真发几次由 `e2e/fresh-connection-smoke.mjs` 数
- `direct-first-fetch.ts` — 1.0 首页对话的请求怎么连出去：先用 Node 的 fetch 直接连（不看系统代理，代理软件坏了也不碍事），连接根本没建起来（解析不出、连不上、证书不认）才改走跟随系统代理的 Chromium 会话，下一句从走通的那条开始；说不清送没送到的失败不重发，免得扣两次钱。`bootstrap/network-routes.ts` 的 `chatFetch` 就是它，真 Electron 加假代理那一遍也在 `e2e/fresh-connection-smoke.mjs`
- `third-party-user-agent.ts` — **发给第三方网站的请求不自报名字**（安全清单 安-1）：模块顶层把 `app.userAgentFallback` 换成去掉「xingmang-ai-manager/版本」那一段的 Electron 默认串，再给每个会话挂 `webRequest.onBeforeSendHeaders`，只对 `solov.cc`、`shenfengwl.fun` 和自家存储桶补回原样（登录设备、版本统计、服务端数装机量靠它）。调用方自己设的 UA 不动，CI 的「 ci」两边都留。Electron 同一会话只认最后一个 `onBeforeSendHeaders`，别处不许再挂（测试钉着）；新加不在这两个域名下的自家站点，要加进它的 `ownServiceHosts`
- `platform-capabilities.ts` — **判断"当前平台支持什么"的单一入口**（`platformCapabilitiesFor`）：Node/Python 由谁装、各 CLI 由谁装、要不要 Node、有没有加速、Codex 桌面端能不能装/开/卸等；Grok 按平台走哪条路装（`grokInstallStrategyFor`）也在这里；`processElevated` 不在这里算，由 `platform:get-capabilities` 通道叠上去。渲染层经这条通道拿结果，不自己猜平台。改跨平台代码前先读它

## 本地文件与有界读写（I8 / I10 的工具库，写本地数据和读网络响应一律走这里）

- `safe-local-data.ts` — 用户可写区里读写数据文件的统一入口：`assertNoReparseComponents` 逐级拒绝符号链接与目录联接，`ensureSafeDataDirectory` / `assertSafeDataFile` / `readSafeUtf8File*` / `writeAtomicSafe*`（临时文件 + 原子改名）/ `appendSafe*` / `renameWithTransientRetry*`（扛 Windows 杀软短暂占用）。路径先过 `relocated-folders.ts`：只在 same-user 模式下跟随「C 盘搬家」留下的联接，trusted-only 下一律拒绝（I8 已登记的例外）
- `bounded-file.ts` — 有上限地读文件、只算摘要（几十兆的加速内核一块块算，不整个读进内存）、独占复制文件：要求单链接普通文件（`nlink === 1`），读前读后比对 dev/ino/大小/时间戳，路径校验期间被换掉就报错，防硬链接与 TOCTOU 重定向（I8）
- `bounded-directory.ts` — 有上限地列目录（`readDirectoryEntries*`），条目超过上限抛 `DirectoryEntryLimitError`，防被塞爆的目录拖垮主进程
- `open-directory.ts` — 主进程列文件夹都从这里开（`openDirectory*`）：Windows 上先确认打得开再列，绕开 Electron 自带 Node 的一处会让整个进程退掉的毛病
- `bounded-response.ts` — 有上限地读 HTTP 响应体（`readBoundedResponseText/Bytes`），先看 content-length 再边读边数，超了就取消；I10 四件套里"响应体上限"那一件
- `redirect-allowlist-fetch.ts` — 逐跳跟随下载跳转（`fetchWithRedirectAllowlist`）：强制 `redirect: 'manual'`，第一跳、每个 Location、响应自报的地址都过调用方给的校验，响应地址还必须正好是这一跳，另管循环与次数上限；I10 四件套里"重定向策略"那一件。`fetchLandingWithRedirectAllowlist` 另交回答话的那一跳（生产下载用的 fetch 不填 `response.url`），续传可设 `beyondLimit: 'return'` 不跟跳转；客户看得到的报错可用 `messages` 沿用原话。Node 运行时、Mac 桌面端安装器、Codex 插件目录、Git 运行时、Claude Desktop MSIX、Grok 版本查询、AI 图片下载在用（图片那处传进来的 fetch 每一跳按主机挑：`imgen.x.ai` 走跟随代理的会话，其余先查 DNS 再钉住地址）；Codex 桌面端那份按 AGENTS 第 7 节不收
- `bounded-operation-queue.ts` — 有并发上限和排队上限、可取消（AbortSignal）的通用任务队列；图片生成（`ai-image-service.ts`）和首页扫描的探测子进程（`system-scan-service.ts`）在用。注意它不是 I11 的 `InstallationQueue`，安装类操作不能拿它代替
- `schedule-timeout.ts` — 后台控制器默认用的延时器（`scheduleTimeout`，返回取消函数，计时器 `unref`）：应用线路、工具线路、系统代理复查、加速到期和中断提醒五处共用，测试各自注入假的；新控制器照用，别再抄一份（`schedule-timeout.test.ts` 钉住只此一份）
- `safe-storage-backend.ts` — `safeStorage.isEncryptionAvailable()` 只说明"能调"，不说明"有保护"：Linux 没有密钥环时 Chromium 退到 `basic_text`，密钥是编进程序里的常量。这里把这种情况认成 `plaintext` 并拒绝落盘，Linux 上改成只在本次运行内存里保存（`resolveCredentialPersistence`）。登录会话、记住密码、托管 CLI Key 缓存、聊天 Key 缓存、多账号保险箱都经它判断

## CLI 服务与首页扫描

- `system-service.ts` — **系统服务的门面**：`createSystemService` 只把各簇接起来、对外给 `SystemService` 那一整套方法，`SystemSnapshot` 等类型也从这里导出；`createSystemService` 之前仍是导出的纯函数区。#1070 第 2、3 步已按簇把闭包搬成各自的服务文件，新逻辑写进对应的那个文件（T3）（装和更新 CLI 已搬进 `cli-install-service.ts`、卸载搬进 `cli-uninstall-service.ts`、装运行环境搬进 `runtime-install-service.ts`、打开工具搬进 `provider-launch-service.ts`、三家外部客户端搬进 `external-client-route-service.ts`，见 [`main-cli-clients.md`](./main-cli-clients.md)；首页检测搬进下面的 `system-scan-service.ts`；换线路定点改写工具配置搬进 `tool-route-follow-service.ts`、官方账号来回切搬进 `official-credential-service.ts`，见 [`main-account-route.md`](./main-account-route.md)；保存配置搬进下面「配置与备份」里的 `config-save-service.ts`），搬走的导出名这里照旧转出
- `system-service-context.ts` — 系统服务各簇共用的那一份上下文（#1070 第 2 步从 `createSystemService` 开头原样搬出）：`createServiceContext` 把选项解析成实际用的那一份（测试替身或缺省实现，缺省往严里取：执行模式缺省 `trusted-only`），建几份记录文件、安装排队（I11 的 `InstallationQueue` 与取消登记）和保存配置的排队，外加只靠这些就能做的几样：找命令、跑 `--version`、下载临时走加速（计数决定安装源顺序）、建安装临时目录、装之前看盘、认托管 npm 布局、终端里直接敲工具名那套（`cliTerminalAccess`）、文件被占用时补一句（装和卸都用）；Mac 上核 Grok 签名的那个执行器（`buildDarwinTrustedVerificationRunner`，固定走 `trustedCommandEnvironment`）装和卸都用，也放这里；把几样探测结果拼成工具状态的 `buildToolStatusFromSettled` 首页检测和装运行环境都用，同样放这里；日志里记失败原因时遮掉用户目录的 `credentialFailureReason` 各簇都用，也在这里；打开工具和 Grok 钩子都看的 Windows 注册表里最新的 PATH（`refreshWindowsLivePath`），和打开工具、线路跟随都记的「这次从星芒打开过哪些工具、哪些等重开」两份记录，同样放这里；线路跟随（命令行工具和外部客户端两边）用的钟和定时器（`toolRouteNow`、`scheduleToolRouteTimer`，测试替身在这里换）也在这里；「保存前读到的那份配置一点没动」的口径（`sameNativeConfigSnapshot` / `untouchedSince`）保存配置和线路跟随都用，同样放这里；问中转这把密钥能用哪些型号的 `fetchAvailableModels`（带两分钟缓存，12 秒超时、1MB 上限、不跟重定向，I10）保存配置、打开前核对型号和外部客户端都用，也在这里。`system-service.ts` 正按簇把闭包搬成各自的服务文件，都只拿这一份上下文；它只 import `system-service.ts` 的类型，免得两个文件互相 require
- `system-scan-service.ts` — **首页检测的那一段**（#1070 第 3 步从 `system-service.ts` 原样搬出，`createSystemService` 照旧对外给 `scanSystem`、`cachedScan`、`inspectCliUpdate`、`inspectRunningTools`、`refreshNetworkLocation` 这些）：网络位置（Cloudflare trace 加三个备用地址，缓存 10 分钟）、Node / npm / Python / Git 和各家 CLI 装没装、装的哪一版、有没有新版（npm 查最新版走镜像和官方源，Grok 查自己的版本清单），哪些工具正开着，Codex 官方账号用量；整轮检测合并成一次（`createScanCoalescer`）、起子进程的探测限流（`scanProbeConcurrency`）、上次结果落盘先给界面看。探测出错落「检测失败」而不是「没装」，免得向导对正常的工具触发重装
- `system-snapshot-cache.ts` — 把上一次首页扫描结果留在本机，下次启动先画出首页、后台照常重扫。这份文件**只用来"先画个样子"**：主进程里任何要回答"装没装"的地方都不读它；别的版本写的文件照样认，但剥掉版本判断（`withoutVersionVerdicts`）
- `project-instructions.ts` — 打开工作目录时，若 `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` 一个都没有，就用随包模板生成一份 `AGENTS.md`（三个工具都读它），绝不覆盖、绝不追加；`PUBLISHED_PROJECT_INSTRUCTIONS_DIGESTS` 记着每一版模板的摘要，检查页靠它认出个人文件夹里那份还是星芒放的原样（已知36），改模板只能往表里加、不能删
- `manual-uninstall-visual-fixture.ts` — macOS 视觉验收专用的假快照（把 Codex/Grok 投影成「需要手动卸载」的样子），只在未打包且 `XINGMANG_E2E_MANUAL_UNINSTALL_FIXTURE=1` 时由 `main.ts` 启用，供 `e2e/macos-visual-qa.mjs` 截图；正式包里永远不生效

## 配置与备份

- `config-files.ts` — 各 CLI 配置文件的读写：**两阶段提交 + .bak 备份 + 失败回滚**（I9，Codex 一次要同时改 `config.toml` 和 `auth.json`）；`toNativeConfigSummary` 剥掉 `apiKey`，明文只走 `config:reveal-api-key`（I3）；切官方账号、路由跟随、钩子、状态行、工作区信任（字段实测见 `docs/WORKSPACE-TRUST.md`）也在这里；下线的 Gemini CLI 专用的那些在 `gemini-retired.ts`，这里只留各个 `switch` 里的 gemini 分支。按 provider 分支的几个 `switch` **没有 default 分支**，是新增 provider 时的穷尽性保障，别重构成策略类（T2）；用户自己设过的值不动；改 `providerConfigPaths` 要顾及备份、诊断、启动前校验等消费者（T10）
- `config-files.test-support.ts` — 测试专用：`config-files*.test.ts` 六个文件共用的夹具（临时家目录、四家测试模型、钩子与状态栏命令、Codex 的 ChatGPT 登录种子）。原来一个 359 条的文件在 Windows 上占三分钟上下、慢机器上近六分钟，分片拆不开，按 describe 拆成 `config-files.test.ts` 和 `.merge`、`.official-codex`、`.official-switch`、`.trust-hooks`、`.template` 五个兄弟文件；`tsconfig.electron.json` 排除 `*.test-support.ts`，不进发布包
- `config-files-context.ts` — `config-files.ts` 和从它拆出去的文件共用的读写底层（#1070 第 10 步原样搬出，`executeFilePlans`、`providerConfigPaths` 由 `config-files.ts` 照旧导出）：读配置文本（只认单链接普通文件、去掉字节顺序标记、2MB 上限），写之前的路径检查 `assertSafeConfigPath`（I8，含「C 盘搬家」那条例外），两阶段提交 + .bak + 失败回滚的 `executeFilePlans`（I9），各家配置的位置 `providerConfigPaths`（T10），几家都用的 JSON 小工具。只 import `config-files.ts` 的类型，免得两个文件互相 require
- `config-read-cache.ts` — `config:get` 从磁盘读的那部分（四家的配置和钩子、来源记录、线路跟随记录）留 3 秒（0.2.24 深查 R3，只在正式运行开，`main.ts` 传 `configReadCacheMs`）：星芒自己写过（`noteToolConfigWrite` / `trackToolConfigWrite`，`executeFilePlans`、Codex 定点改写、来源记录、线路跟随记录都记一笔）、读过的文件或各家配置文件夹动过（读之前取的身份/大小/修改时间，`config-files.ts` 的 `withRecordedConfigReads` 交回）、账号或站点线路换了都重读。**新加写工具配置、来源记录、线路跟随记录的地方要记这一笔**；新加进摘要、要从磁盘读的东西放进 `config-save-service.ts` 的 `readConfigFiles`，跟着内存状态变的放在它外面现算
- `gemini-retired.ts` — 下线的 Gemini CLI 在配置这一侧的专用代码（#1070 第 10 步从 `config-files.ts` 原样搬出，原来导出的名字 `config-files.ts` 照旧导出）：照 Gemini 的规矩读写 settings.json 与 trustedFolders.json（允许注释、改写时留住注释、重复键拒绝），保存配置时补的那几项（不自己升级、会话留一年、后台型号指到中转、关使用统计和旁边那笔记录），目录信任和项目说明文件名，收回星芒写进去的做完提醒和画图工具（`removeRetiredGeminiIntegrations`）。老客户电脑上的 Gemini 不卸不删，这些照旧要能读能写；`config-files.ts` 各个 `switch (provider)` 里的 gemini 分支留在原处调这里（T2）。整块删 Gemini 时删这个文件，再顺着编译错删那几个分支
- `config-save-service.ts` — **保存工具配置的那一段**（#1070 第 3 步从 `system-service.ts` 原样搬出，`createSystemService` 照旧对外给 `saveConfig`、`getConfig`、`revealApiKey`、`repairCliHooks`、`fillToolTemplateDefaults`、`checkToolModels` 这些）：保存配置（挪开官方 Console Key、写失败放回，记来源，换完星芒签的 Key 让外部客户端跟上）、换型号和刷新菜单的定点改写、配置摘要，打开前的型号核对（`tool-model-check.ts`），开机补模板缺省项，Codex 随包型号名单的写入和读不进时收回，写进各家工具的钩子和状态行（含 Grok 换终端后重写、这次启动替用户修过的钩子），退役 Gemini 留下的接入清理，设置里「仅允许 Claude Code 修改项目文件夹内的文件」「Claude Code 提交代码时不署名」拨动时当场对齐 Claude Code 配置（`setClaudeWriteBoundary` / `setClaudeCommitAttribution`，通道 `config:set-claude-write-boundary` / `config:set-claude-commit-attribution`，两个共用 `setClaudeToggle`，改前先备份，写进的那一项记成星芒填的）。首页检测、外部客户端、线路跟随、官方账号那几样由门面传进来
- `config-file-backups.ts` — 配置文件旁边那份 `.bak.<时间戳>` 怎么起名、「每个文件只留最近 5 份」该删哪几份；`config-files.ts` 的保存事务和 `codex-config-toml.ts` 往同一个目录放、一起数，名字只能出自这里（#1068）
- `backups.ts` — 配置备份与恢复（手动 / 保存前 / 恢复前三种），`ConfigBackupStore` 在用户数据目录下按 manifest 存每个文件的原样与 sha256；v2 manifest 额外记 Key 的 sha256（`apiKeyDigest`），恢复前能告诉用户备份里那把 Key 是不是当前账号的、会不会恢复出一把已作废的 Key；必须兼容老版本留下的 v1 备份（T10）
- `config-directory.ts` — 「打开配置文件夹」前的校验：拒绝经过符号链接/联接的路径，免得资源管理器被引去攻击者指定的位置（I8）；刻意不替用户建目录，"还没生成"就如实说。只有 `ipc.ts` 用
- `config-link-refusal.ts` / `config-write-blocker.ts` / `configuration-conflict.ts` — 写配置被符号链接拒绝、写入前置阻断原因、客户手改配置与当前账号连接冲突的识别与文案（均零依赖，渲染层值导入，I6）
- `standing-instructions.ts` — 「给 AI 的长期嘱咐」只改 Claude Code 全局 `CLAUDE.md` 及 Codex、Grok 全局 `AGENTS.md` 的标记区域。标记损坏就拒绝写入，正常写入走 `executeFilePlans`（I8、I9）

## 会话

- `provider-sessions.ts` — 各 CLI 统一的对话记录视图（列表、详情、导出 Markdown、删除）：Codex 交给 `codex-sessions.ts`（权威源是 `~/.codex/state_5.sqlite`），Claude 读 `~/.claude/projects`，Grok 读 `~/.grok/sessions`；退役的 Gemini 不再列出（`listedProviderSessionProviders`），记录本身留在客户电脑上
- `provider-session-probe-cache.ts` — 会话列表的探测缓存：只存从每个会话文件里提取的标题、目录、时间、条数等元数据，**对话正文永不进缓存**；版本对不上整份丢弃重建，坏了就退回逐个读文件。只被 `provider-sessions.ts` 使用
- `session-activity.ts` — 解析会话每一轮跑过的命令程序名与修改过的文件名（脱敏，不含命令参数和正文），供记录详情页展示「这一轮做了什么」
- `session-read-retry.ts` — `codex-sessions.ts` 和 `provider-sessions.ts` 读取会话时，文件占用、打开文件过多等瞬时错误分别等 100 和 400 毫秒再试。另列出路径已不存在时的错误码
- `session-markdown-export.ts` — Codex 和其他工具导出单条会话为 Markdown 时共用的文件名、存放位置、开头说明、记录不完整的标记和写入逻辑

## 扩展

- `provider-extensions.ts` — 各 CLI 统一的 MCP / Skill / Plugin 抽象（`ProviderExtensionService`）：列出、安装、卸载、启停、查更新、MCP 健康检查，都是在主进程以 argv 数组调用各家 CLI 自己的子命令（MCP 的 command/args 来自用户输入，I1）；Claude 官方插件市场在没开过终端的电脑上不存在，这里替它注册（要 git，缺 git 时给能照做的提示）。Claude Code 的插件已装的用 `plugin list --json` 读，可装的读各个已加市场自己的 `.claude-plugin/marketplace.json`（`claudePluginListWithMarketplaces`），不用 `--available`：它连带列出 3784 条的内置插件目录，超过命令输出上限。Codex 专用部分在 `codex-extensions.ts` 和 `codex-plugin-catalog*.ts`
- `mcp-copy.ts` — 外接工具页「也装到别的工具」的纯函数 `mcpCopyConfig`：Claude Code / Codex「我的（全局）」那份里一条连接原样写的内容 → 别的工具添加那条路收的样子；带着别的工具没有同样写法的设置、`${…}`、格式不对时抛中文原因，不悄悄丢一截。读那一条的是 `provider-extensions.ts` 的 `readUserMcpConnection`，通道 `extensions:copy-mcp` 只带名字，密钥不过 IPC（I3）
- `mcp-http-headers.ts` — 外接工具网络服务请求头的合格规矩（名字是不以 - 开头的 HTTP token，值不许换行和 NUL，最多 64 条），IPC 解析、`provider-extensions.ts` 拼 `--header`、`codex-extensions.ts` 写 `http_headers` 和渲染层填表共用；零依赖、渲染层也能值导入（I6）
- `extension-command-failure.ts` / `extension-command-output.ts` — 扩展安装/卸载命令失败输出的原因识别与尾部摘录（前者零依赖、渲染层值导入，I6）
- `skill-archive.ts` — 技能「从压缩包（.zip）导入」的有界解压、路径遍历拦截与 `SKILL.md` 根目录定位，解压后交给通用导入流水线核验

## 无限画布 + AI 工作区（全项目唯一运行第三方前端代码且有宿主桥的地方）

> 2026-08-12（PR #85）起**画布再也拿不到 API Key**：Key 只在主进程按账号和分组解析（`chat-credential-coordinator.ts`），全部 AI 调用、产物下载与落盘都在主进程完成，画布只能经 `canvas-host:*` 通道"请求"。这是 I15 的兑现方式：被投毒的画布连 Key 都摸不到，因为它从来没有过。给画布加任何能力前先回答"画布被供应链投毒后，这个能力能干什么"。画布源码在 `canvas-v2/`，其中 `src/`、`shared/` 是 xingmang-canvas 内核按 tag 同步进来的副本（`KERNEL_SOURCE.json` 记来源，不要在本仓直接改），`dist-canvas/` 是构建产物不入 git（T13）。

### 画布窗口与宿主桥
- `canvas-window.ts` — **画布窗口的总控**：独立 `BrowserWindow`，加固与主窗口同级（`sandbox` / `contextIsolation` / `webviewTag:false` / `navigateOnDragDrop:false`），拦 `will-navigate` 与 `setWindowOpenHandler`（I12）；用自己的 `registerCanvasHandler` + `assertTrustedCanvasSender` 注册全部 `canvas-host:*` 通道，只放行画布窗口自身（I4 的登记例外）；文件读写只走原生对话框，项目工作文件夹也由主进程弹框选；Linux 上打开前先确认渲染进程沙箱真的生效（`linux-renderer-sandbox.ts`），崩溃后自动恢复；素材操作都要先打开项目，唯一例外是项目中心的只读素材库（yoyo 2026-11-10「素材库放开」）：没开项目时只放开共享库里图片的列出和另存（`projectCenterAssetLibrary`），控制器的 `openAssetLibrary` 能从主进程直接打开它（主窗口原来那条 `canvas:open-asset-library` 随「创作 › 作品库」没了调用方，已删，现在主进程里也没人调它）；「开着哪个项目」记在 `activeProjects`，打开、新建项目时记下，换账号、关窗、归档或删除当前项目时清掉，客户点左上角回到项目中心时由内核经 `canvas-host:close-project` 告诉主进程清掉（Mac 验收 R3，只清这个窗口这个账号正开着的那一个），画布崩溃或卡死后重新加载、换上新页面时（`did-navigate`）也清掉；打开、新建项目途中换了页面的，不记到新页面头上
- `canvas-contract.ts` — 宿主通道名 `canvasHostChannels` 与各通道入参/返回类型的单一来源（主进程侧），通道清单以它为准
- `canvas-project-file-launch.ts` — 双击画布项目文件（`.xingcanvas`，D92）时系统交来的路径：认启动参数、`second-instance` 的 argv（Linux 的 `file:` 网址）和 Mac 的 `open-file`，只收绝对路径、只留最近一个、十分钟作废；重开软件时从参数里去掉它；打不开时的报错框字。路径由系统直接给主进程，不经渲染层，不是 I15 的路径例外；真正打开在 `canvas-window.ts` 的 `openProjectFile`（照拖放那套严查后导入成新项目），由 `main.ts` 接线
- `canvas-preload.ts` — 画布的隔离 preload，暴露 `window.xingmangCanvasHost`，拿不到 `window.xingmang`。通道名是与 `canvas-contract.ts` 有意重复的字面量（I7），由测试钉死；OS 拖放进来的文件路径**只能**由这里的 `webUtils.getPathForFile(File)` 取得，是 I15 唯一的路径例外。由 `canvas-window.ts` 按文件路径加载
- `canvas-protocol.ts` — `xingmang-canvas://` 协议：穿越与根包含检查全部委托 `resolvePackagedApplicationFile`，SPA 回退也重走同一函数，绝不手工拼路径；与主窗口**不共享 rendererRoot**；CSP 由主进程响应头强制注入（`canvasSecurityResponseHeaders`，连接只放行 `xingmang-asset:`，I15）
- `canvas-request-parser.ts` — 画布全部入参的字段白名单校验（生图、改图、生视频、素材查询与改名、提示词预设、运行图等），运行图的提示词总量也有上限，防被投毒的画布用超大图拖垮主进程（I5、I15）。由 `canvas-window.ts` 使用；生图入参的 `parseImageGenerateInput` 另给对话页的 `chat:generate-image`（`ipc.ts`）用，两边同一套标准（#1071）；生视频的 `parseVideoGenerateInput` 同理，另给主窗口的 `video:generate`（视频剪辑页）用，只是不收参考视频、参考音频
- `canvas-account-summary.ts` — 画布顶上余额条的回答（`canvas-host:get-account-summary`，不收参数）：只给账号类型、打码的账号名（邮箱只留第一个字）、余额、读到的时间，不给邮箱、用户编号、密钥；用托盘和余额提醒同一份余额，过了 15 秒才替画布读一次站点，读的时候一次只读一次，读回来换了账号就不要（I15，画布完善第 2b 条）
- `canvas-price-snapshot.ts` — 画布运行前检查「预计约 $x」用的价目（`canvas-host:get-price-snapshot`，不收参数）：星芒账号读这个账号的 `/api/pricing`，只留按次计价、桌面认得的型号的单价（视频标「估算」）和这个账号各分组的倍率；按 token 计价、按表达式或插件计价的型号不给，画布写「价格暂未获取」。历史账号没有价目，回 `null`。十分钟内只读一次，读失败一分钟内不再读，换了账号读回来的不要；扣费照旧由主进程和站点算，不看画布算出来的数（I15，画布完善第 2b 条）
- `canvas-generation-admission.ts` — 按画布窗口限流直接生成请求（同时进行数与每分钟发起数），防画布刷请求刷额度；主窗口的 `video:generate` 也套同一份（`ipc/handlers/ai-video.ts`）
- `canvas-byte-upload.ts` — 画布在页面里画好的图片（蒙版编辑器的黑白蒙版，画布完善第 7 条第一步）走 `canvas-host:import-asset-bytes` 交回主进程：只收一个 `Uint8Array`（不收不回路径），20 MB、长宽 8192 以内，按文件头认 PNG / JPEG / WebP；按画布窗口限流（同时 2 张、每分钟 20 张合计 100 MB）。

### 运行引擎（都在主进程）
- `canvas-run-contract.ts` — 画布运行的数据契约：节点种类（含漫剧节点）、运行范围、尝试与候选产物、事件时间线、运行记录
- `canvas-run-charges.ts` — 画布跑完写「实扣」：运行时每次真发到中转的请求记下回答里的请求号（发了没回答、回答没带号的单独记），运行结束后攒成一批，过 6 秒按型号和时间窗查这个账号自己的消费明细、按请求号对上，乘回美元写进运行记录并推给画布；还没记上就 40 秒时再查最后一次，对不上的记「待核对」，不拿预计冒充实扣。一次最多读 12 页，换了账号不查也不写；只有星芒账号做（画布完善第 2b 条第 3 步）
- `canvas-run-engine.ts` — DAG 执行引擎 `executeCanvasRun`：按依赖调度、按节点指纹命中缓存、记时间线；挑图、路由、输出和漫剧角色/场景/道具节点**不进缓存**（它们读用户当前绑定的图，换图后命中缓存会一直交出旧图，#541），也刻意不把绑定的图加进指纹，免得升级后全部下游缓存失效重复扣费；生图、生视频节点先认画布上正在用的那张图（`adoptedAssetId`）：运行记录能证明它是同样输入生成的就直接交出它，复制出来的项目按原项目编号重算指纹去比，所以切回旧候选、在副本里运行都不会重新付费（O04、O06），现有指纹一个不改
- `canvas-run-service.ts` — 运行的启动、取消与发布：同账号同窗口同项目的运行串行、节点加锁，限制并行运行数与单次运行的远程生成上限（防一次点击扣出大额费用），把事件推给画布窗口；推送失败不影响已落盘的运行，也不会重放付费节点
- `canvas-run-store.ts` — 按账号存运行记录、节点结果缓存与产物来源清单，有保留上限；解析好的状态留在内存里，进度只改内存、最迟 2 秒合并写盘（R-1），文件被别人改过就以文件为准；账号初始化时对账素材（`reconcileAssets`）；`resolveAssetOrigin` 在运行记录里找交出过某张图的那次尝试，给引擎核对「画布上那张图」能不能复用，只在核对通过后才读图
- `canvas-run-download-recovery.ts` — 画布生图下载中断后，按原请求号用内存里保留的链接重新下载，将结果补回运行记录
- `recovery-takeover.ts` — 1.0 首次接管老账号：旧视频任务、没存盘的图在暂存目录里登记完，再一次改名启用；中途断电、盘满、切号都仍由旧流程管，旧文件只读不改
- `recovery-stored-clips.ts` — 接管时查旧作品库里有没有「存好了却没登记」的同一段视频，有就留待核对，不再取第二份
- `media-root-setup.ts` — 登记账号的第一个素材文件夹（标记、清单、根表，根表最后写）；格式与 0.2.28 的 `recovery-media-root.ts` 互读
- `media-root-registry.ts` — 素材文件夹根表、账号清单、文件夹标记的读写格式，和按标记在本机内置盘里找文件夹
- `media-root-move.ts` — 换素材文件夹：整份复制核对后一次改名、换根表；失败当场退回，断电后继续或取消；旧文件夹只读不改。搬回一块丢过的盘时，两边都有的素材清单和生成记录合成一份（怎么合在 `canvas-projects/canvas-list-merge.ts`）
- `media-root-known-works.ts` — 记着在用的素材文件夹该有几件作品（`known-works.json`，跟根表放一起，只有 1.0 读），用来认出较早的备份；没有这份时照旧能用
- `media-root-tidy.ts` — 算出并清理来回换素材文件夹留下的旧副本；要客户点头，只删旁边还有同名、内容完全相同的那一份
- `media-root-find.ts` — 找回原来的素材文件夹：系统给硬盘换了编号时自动跟上，客户挪过位置、根表丢了时核对后重新登记
- `media-root-choice.ts` — 推荐放素材的文件夹（最空的内置非系统盘），认出同步盘和系统盘好提醒
- `media-storage/` — 素材文件夹给新界面用的主进程服务：登录后接管、选位置、搬家进度、继续或取消、找回；只把盘符和文件夹名给界面，契约在 `xingmang/core/storage-contract.ts`，接线在 `bootstrap/ui-domains/storage.ts`
- `vault-copy-target.ts` — 历史保险箱「另存一份」接到真的素材文件夹，用同一把锁、同一份清单
- `generation-desk.ts` — 1.0 扣费生图、生视频的唯一出口：先登记再发，一单只发一次；自动任务每分钟 12 次用共用的计数器排队、连败 3 次或满 1 小时停下；没存下的作品重新保存或取回，不重发
- `canvas-projects/` — 1.0 画布的主进程（不是经典画布窗口）：`canvas-service.ts` 是界面用的服务；`canvas-board-store.ts` / `kept-json-file.ts` 存工程和模板，`canvas-library.ts` 管图片，`canvas-generation.ts` 排队和轮次、`canvas-picture-sender.ts` 把请求交给 `ai-image-service.ts`，`canvas-video-sender.ts` 交给 `ai-video-service.ts`（服务端收下的任务号另由 `canvas-accepted-videos.ts` 在程序资料夹里留一份，素材盘没了也找得回来），`canvas-recipes.ts` / `canvas-pixels.ts` 做改图和本机像素处理，`canvas-classic-import.ts` 把旧画布抄过来。契约在 `xingmang/core/canvas-contract.ts`，接线在 `bootstrap/ui-domains/canvas.ts`
- `cloud-config/` — 画布的模型能力表、模板表：`envelope.ts` 验签名，`model-capabilities.ts` / `canvas-templates.ts` 核对内容，`store.ts` 取、存、撤回，读不到用 `bundled-catalog/` 随包那份
- `generation-records.ts` / `generation-store.ts` — 请求记录（跟素材文件夹走）、防重账本（留在应用数据里）、自动运行状态的格式和读写
- `generation-results.ts` — 生成结果先暂存、再存进素材文件夹并登记；发请求前真写一次试目录能不能写
- `canvas-node-executors.ts` — 把运行引擎的 text / image / video 节点接到主进程的文本补全、图片服务、视频服务上；漫剧解析节点用 `drama-parse-prompt.ts` 发提示、`drama-parse.ts` 校验结果
- `canvas-run-preparations.ts` — 视频抽帧节点的「页面抽、主进程核对」（画布完善第 7 条第二步）：主进程不解视频，执行器先核对视频是这个账号的、不超过 32 MB（只读文件头），再发 `run-waiting`（带 `framePreparations`）请画布抽那一帧；`CanvasRunPreparationBroker` 只收自己发出去、还在等的那次运行那个编号，同一个账号、一次，PNG 按文件头认、20 MB、边长 4096、1677 万像素以内（跟网页版同一套数）才存进当前项目素材库、来源记「导入」；两分钟没交回来、点停止、页面说抽不出来都让节点失败。画布经 `canvas-host:complete-run-preparation` 交回（只交编号和 PNG 字节，失败不带字），`canvas-run-service.ts` 的 `completePreparation` 另核对是这个窗口这个账号起的运行。抽帧那一步由内核 kernel-v0.1.9 起的 `runtime/host-run-preparations.ts` 做（读视频、解帧、交 PNG），开关 `features.frameExtract` 随它打开；关掉时解析器照旧拒抽帧节点，引擎也不会把它交给生视频执行器。第三步的图片工具走同一条路：`expectImages` 收 `kind: 'image'` 的 1 到 16 张 PNG，张数、长宽要跟节点参数对上（自动尺寸的拼图除外），单张 20 MB、边长 4096、合计 64 MB / 3355 万像素；`createCanvasImageToolProcessing` 先核对来源图是这个账号这个项目的、单张 20 MB 合计 64 MB，再等页面交图、按顺序存成「导入」的素材。做图那一步由内核 kernel-v0.1.11 起的同一个 `runtime/host-run-preparations.ts` 做（读来源图、按参数处理、交 PNG），开关 `features.imageTools` 随它打开；关掉时解析器照旧按名字拒这几种节点。宫格裁剪一个节点交回「行 × 列」张切片：张数照参数核、不核尺寸，每张记第几格（`outputIndex`），缓存里一份全留着（`CanvasRunCacheEntry.candidates`，老版本只读第一张）；单根连线往下传节点上选中的那一格（`imageOutputIndex`，不进指纹，跟网页版一样），`out:images` 批量口按顺序传全部切片
- `canvas-image-tools.ts` — 图片工具节点（画布完善第 7 条第三步：裁剪、拼图、宫格裁剪、平铺、图层合成，对比和全景只原样传图）：节点上的图片处理参数原样收、不解读，只量大小（256 KB、内核同样的 40 层深、跟整张图共用的预算、不许出现像密钥的键），从里面读出核对结果要用的张数（宫格裁剪是行 × 列，各 1 到 4）和输出宽高、有没有图层编组；拼图顺序、平铺选图照内核的写法解析，`orderCanvasCollageSources` / `selectCanvasTileSource` 按「连线 + 第几张」排序和挑图。参数里的配方可能很大，运行文件里不存（`canvas-run-store.ts` 存盘前去掉，等待事件也去掉），`canvas-run-service.ts` 在内存里记着、列运行记录时补上
- `canvas-fingerprint.ts` — 节点指纹与图修订号：规范化 JSON 后算 sha256，指纹包含模型能力与上游交出的文字/产物，决定能不能命中缓存
- `canvas-image-mask.ts` — 蒙版局部修改（画布完善第 5 条）：按内核同一套上限解析改图节点的蒙版笔画，发之前核对型号、唯一原图和尺寸，按内核同一套几何画成像素，做成透明处重画的 RGBA PNG 随 `/v1/images/edits` 发出（`canvas-image-mask.test.ts` 拿同步进来的内核对拍像素）
- `canvas-text-image-input.ts` — 文字生成节点连的图片（画布完善第 6 条）：只认内核确认过能看图的型号，按内核同一套上限（4 张、单张 4 MB、合计 8 MB、像素和边长）在发请求前从当前账号的项目素材库读图、转成 data URI；`canvas-text-image-input.test.ts` 拿内核 `runtime/text-image-input.ts` 对拍。
- `canvas-reference-order.ts` — 参考图角色和视频素材顺序（画布完善第 8 条第一步，开关 `features.referenceOrder`）：生图、改图、文字生成节点的 `imageReferenceOrder`（第 1 个位置是原图、其余是参考图，按「连线 + 第几张」认图，1 到 4 个）和视频节点的 `videoReferenceOrder`（最多 12 个，空的当没有）照内核逐字解析（`canvas-reference-order.test.ts` 拿内核 `commerce/image-reference-order.ts`、`commerce/image-task-configuration.ts`、`video-tools/video-reference-order.ts` 对拍）。运行开始时 `canvasRunDesktopUnsupportedReason` 一并核对角色和连线对得上（新接的图没分角色、位置失联、同一张图当两次、批量口不是宫格裁剪都整单拒），引擎在执行前按角色排好 `inputs.images` / `imageSources`（视频按保存的顺序排，没列进去的排后面，存过的位置找不到就让节点失败），执行器在提示词前加「第 1 张图片：原始主体图。……」。两样都进指纹和工作流版本，没设的节点指纹不变
- `canvas-scene-tasks.ts` — 四个场景任务（画布完善第 8 条第二步，开关 `features.scenarioTemplates`，要和 `referenceOrder` 一起开）：电商创作 `commerceTask`、室内渲染 `interiorTask`、室外创作 `exteriorTask`、故事板 `storyboardTask`，只在生图、改图节点上收。解析、写提示词、角色核对、自动提示 / 自动剧情那个文字节点的核对都照内核逐字搬（`canvas-scene-tasks.test.ts` 拿内核 `commerce/`、`interior/`、`exterior/`、`storyboard/` 对拍）。解析器收下时先核对任务和角色对得上，运行开始时 `canvasRunDesktopUnsupportedReason` 再核对写提示词的文字节点（提示词一字不差、看的是同几张图、同样的顺序），引擎执行前再查一遍。桌面自己另加两道，跟网页服务端一样：室外双图、故事板和替它们写提示词的文字节点，付费前按字节比一遍图（同一张图换个编号也认得出来，总共不超过 24 MB）；材质优化 B 的尺寸是原图乘倍率，桌面的出图规则给不出这个尺寸就付费前拒，出来的图尺寸不对就让节点失败（图留在素材库）。四样都进指纹和工作流版本
- `canvas-asset-references.ts` — 查一个素材被哪些运行用作输入或候选，删除素材前给用户看引用

### 画布项目
- `canvas-project-store.ts` — 画布项目的本机存储（按账号一个项目一个 JSON，有项目数上限），每个项目可绑定一个用户在原生对话框里选的工作文件夹；复制项目时连素材一起有界复制。`listLibrarySources` 给主窗口的作品库用（融合第 5 步）：只读没归档的项目，回每个项目的编号、洗过的名字（`displayCanvasProjectName`：一行、最长 128 字）、文件夹状态和节点上挂的作品编号
- `canvas-project-asset-manager.ts` — 按项目把素材分流：绑定了工作文件夹的项目，产物存进那个文件夹，否则存全局作品目录；两个站点账号的素材分开放，用户选了同一文件夹也不混。融合第 5 步起还替主窗口做两件只读的事：`listLibrary` 把 AI 作品文件夹和每个没归档项目的工作文件夹里生成的图片、视频合成一个列表（导入的素材、已归档的、文件夹连不上的不列；项目清单和每个文件夹各留 5 秒），`holderOf` 回一件作品放在哪个仓库，给主窗口的另存、用播放器打开、读片段、对话读回原图用；`listLibraryFolders` 按同一套规则报每个项目文件夹的位置和作品库从那里列出的编号，给「迁移到新电脑」带上画布作品用。主窗口往项目文件夹里写的只有「添加到画布」那一处（见下一条）
- `canvas-project-image-intake.ts` — 主窗口「添加到画布」（融合第 5 步的「放进画布」，yoyo 2026-11-22 亲手打字同意，范围只有客户点的那一张图）：经 `holderOf` 找到当前账号的这张图、按图片库的老规矩读出来（只认自己的、单链接的普通文件、64 MB 以内、按文件头认 PNG / JPEG / WebP），再用项目素材库自己的 `storeLocalBytes` 抄一份进客户选的项目，记成「导入」的素材（所以主窗口的作品库不会多列一张）。项目编号只在当前账号没归档的项目里认；项目里已经有这一张（它自己生成的，或没有工作文件夹的老项目）就不再抄，在回收站里的拿出来。选「新建画布项目」时文件夹建在「文档 › 星芒画布」（`canvas-default-project-folder.ts`，跟画布里的「新建项目」一样），图先放进去、最后才登记项目，中途出错把图和空文件夹收走。不收、不回任何路径；画布窗口的宿主通道没加，画布页面自己发起不了
- `canvas-project-media-intake.ts` — 主窗口「添加到画布」按当前账号核对图片、视频或音频后，复制到已有或新建的画布项目
- `video-studio-to-canvas-migration.ts` — 将旧视频剪辑工程（镜头、片段、配乐）迁移转换为新建画布项目与节点工作流
- `canvas-blank-project.ts` — 主窗口「创作」左栏的「新建画布」（yoyo 2026-11-28 回「新建画布按钮」）：经 `canvas:create-project`（`ipc/handlers/window.ts`，不收参数）给当前登录的账号建一个空白画布项目。名字由这里定（「未命名画布 11 月 27 日 14:30」，带点的那一刻），文件夹建在「文档 › 星芒画布」（`canvas-default-project-folder.ts`，跟画布里的「新建项目」一样，一个项目一个新文件夹），登记没成就把空文件夹收走。只回编号和名字；打开它走原有的 `canvas:open-project`。画布窗口的宿主通道没加
- `canvas-project-package.ts` — 项目导入导出包：导出时剔除凭据类字段、本机路径和远端 URL，导入时校验体积、素材数和 sha256，再把素材 id 重映射
- `canvas-prompt-preset-store.ts` — 画布提示词预设（按账号，有条数与体积上限），走 safe-local-data 原子写

### 漫剧（画布里的剧本分镜）
- `drama-model.ts` / `drama-parse-prompt.ts` / `drama-parse.ts` — 漫剧节点的数据模型与上限、给模型的"把剧本解析成角色/场景/道具/镜头表"系统提示、对模型输出的容错解析与校验（剥控制字符、截断、去重）。三者与 `canvas-v2/src/library/` 下同名文件逐字相同，主进程不 import 画布源码所以各留一份；`scripts/verify-drama-parse-parity.test.cjs` 钉住两边逐字一致（画布那份 `drama-parse-prompt.ts` 没有 import，只为两边一致而留）

### 我的作品（1.0，AI 做的网页和生成的图片、视频）
- `work-view.ts` — 打开一个作品的那一层（`WebContentsView`）：当成不可信的代码，没有 preload，断网、不能跳走、不能开新窗口，下载、权限、后台脚本全部拒绝；同一个作品再开时锁不拆，只换里面放着的是哪个；图片和视频每次启动共用一个内存分区，地址每次换
- `work-shortcuts.ts` — 光标在作品里时，从真的键盘输入里认出星芒自己的四个快捷键（设置、搜索、帮助、返回），别的归网页；网页作品里只认设置、搜索，另外两个会把作品关掉
- `work-dialogs.ts` — 作品里的 alert、confirm：接过 Electron 内部的弹框事件，写明是网页作品里的提示，网页自己的话放在引号里，作品没露出来时先不弹；对不上时退回 Electron 自己的框，换大版本要重新核对
- `work-storage.ts` — 在网页作品里填的内容留在这台电脑上：一个账号的一个作品一个本地分区，名字由主进程按站点、用户、作品算摘要；每份最多 200 MB 或 20000 个文件（自己量文件夹），已经超的照样打得开，只按再多写了多少来关；删作品时清空并删文件夹
- `work-package.ts` — 把客户选的网页文件或文件夹抄一份：文件数、大小、类型核对，空的、别的文件改名的不收，拒绝链接，整份存成一个文件；也管打开时说什么编码（不是 UTF-8 的让网页自己定）、名字怎么认、有没有引用网上的东西
- `bootstrap/ui-domains/works.ts` / `works-store.ts` — 上面几样接到新界面（`works` 领域）：名单按账号分开，删掉没清干净的记在 `clearing` 里，下次启动接着清；切换账号时网页作品先藏着，真换了人才收

### AI 服务（聊天、生图、生视频，与 CLI 共用同一账号额度）
- `ai-chat-protocol.ts` — AI 请求的协议层：端点（`/v1/chat/completions`、`/v1/images/generations`、`/v1/images/edits`、`/v1/videos`）、各种上限、型号能力表 `resolveAiModelCapability` 与请求体构造；聊天、生图、生视频、画布指纹和执行器都依赖它
- `ai-chat-service.ts` — 主进程的流式聊天：连接、空闲、总时长三道超时（长思考模型几分钟不出字也不截断，Q43），事件/输出/响应体都有字节上限，按窗口限并发；附图在主进程按账号读回转成 data URI；`completeOnce` 供画布文本节点和视频剪辑页的分镜用，没有窗口、不进并发表，但 `cancelAll`（换账号、退出登录）照样停它。Key 经 `chat-credential-coordinator.ts` 拿，渲染层只发"请求"
- `unattended-model/` — 没人看着时直接请求一次模型（Bot、每日邮件用）：不带工具、不自动重发，失败分「确定没发出去」「对方拒绝」「结果不明」三种；`families.ts` 按型号系列挑分组和型号，该用的分组没读到就停下，不换别的。
- `bootstrap/ui-domains/unattended.ts` — 没人看着的几个领域（Bot、每日邮件、自动任务）共用的模型入口和 60 秒计数器，用 `resolveUnattendedParts(environment)` 拿
- `ai-answer-cut-off.ts` — 回答没写完就停了（到了长度上限 / 被内容审核拦下）的判定：`resolveAnswerCutOff` 认 `finish_reason`，流式聊天把它放进 `complete` 事件的 `cutOff`、聊天页在回答下方提示；`completeOnce` 碰到就抛 `AiAnswerCutOffError`，不把半截当整段交给画布节点和分镜（D10）
- `ai-image-service.ts` — 生图与改图（multipart `/v1/images/edits`）：用有界队列限并发、可取消，响应体有上限；发请求前先试写保存位置，写不进就在扣费之前停下
- `ai-image-model-catalog.ts` / `ai-image-download-messages.ts` — 图片模型能力位与系列/别名目录、生图扣费后下载失败的统一中文提示（均零依赖，渲染层值导入，I6）
- `ai-video-service.ts` — 生视频：提交任务后退避轮询，完成后下载 mp4；下载前做 DNS 检查，拒绝回环、内网、链路本地等地址（只放行 Fake-IP 代理常用的 198.18.0.0/15），任务记进 `ai-video-task-store.ts`，重启或切回账号后能续上；同一个任务只查一份、只存一次，视频剪辑页可按原请求号接回（`resumeRequest`）；轮询最多等 30 分钟只算醒着的时间（`awakeVideoPollSpan`，合盖、休眠那段不算），到了时限先再查一次，还没好才停，停下时说「暂时查不到视频进度…请勿重复提交」（0.2.24 深查睡眠 S1）
- `ai-video-submission.ts` — 视频提交后未确认任务号或本机恢复记录写入失败时的中文提示与识别函数（零依赖，渲染层值导入，I6）
- `ai-video-task-store.ts` — 按账号存进行中的视频任务（模型、分组、所属项目/运行/节点、提示词），有条数上限，供续任务和把提示词写回成品；取回成品时另记一笔「请求号 → 片段」（最近 100 条），视频剪辑页重开时按请求号把片段挂回镜头
- `ai-chat-history-store.ts` — AI 聊天记录的文件存储（用户数据目录 `chat-history/<scope 的 sha256 前 32 位>/`，一个对话一个文件 + 最后写的 `index.json`）。渲染层负责脱敏与格式校验，这里只做入参校验、按账号串行的原子写、单文件/总量/账号目录数上限（防被攻破的渲染层换 scope 写满磁盘）；对话数上限与渲染层 `storage.ts` 是有意重复
- `chat-history-flush.ts` — 退出软件前通知主窗口聊天页立刻把尚未落盘的对话修改提交主进程，限时等待完成（C1）
- `ai-chat-attachments.ts` — 聊天里附带的图片只从系统选文件框和剪贴板在主进程里取，渲染层给不出任何路径或字节（I15 同一思路）；太大的用 nativeImage 压到长边 2048、2 MB 以内，存进本账号的图片素材目录
- `ai-chat-text-files.ts` — 聊天里附带本地纯文本/代码文件的扩展名白名单、有界读取与上限控制
- `image-upscale.ts` / `image-upscale-worker.ts` / `image-upscale-service.ts` — 「变清晰」（全面方案第 26 件）：在本机把一张作品放大 2 倍或 4 倍、另存一张，原图不动，不扣费、不连网。模型是随包带的 Real-ESRGAN general-x4v3（BSD-3，`bundled-catalog/image-upscale/`，`manifest.json` 记来源和哈希，服务读模型时按钉死的 sha256 核一遍），运行库是 onnxruntime-web 的 WASM 版：开发时读开发依赖，打包版读 `scripts/stage-image-upscale-runtime.cjs` 挑进 `dist-image-upscale/` 的那几个文件（少一样出包门禁 `verify-packaged-hardening.cjs` 就红）。`image-upscale.ts` 是纯函数（尺寸上限、分块 256 加 24 像素重叠、2 倍取 4 倍结果的 2×2 平均、透明通道另行双线性放大、自己写的 PNG 编码）；`image-upscale-worker.ts` 在 `worker_threads` 后台线程里跑模型，每块报一次进度；`image-upscale-service.ts` 排队一次只跑一张、每张一个后台线程、线程数 min(4, 核数−1)（两核以下 1 个）、两分钟没动静当卡住、出错的话只给中文。通道 `chat:upscale-asset`（`ipc/handlers/ai-chat.ts`）只收作品编号和倍数，从这个账号放着原图的那个作品库读字节，存成新作品并记来源
- `clipboard-image.ts` — 图片进出剪贴板（作品菜单「复制」、聊天粘贴截图）：Electron 44 起只剩按格式异步读写，一律以 `image/png` 进出
- `chat-key-store.ts` — AI 聊天按分组签发的 Key 的本机缓存（`ChatKeyStore`）：`safeStorage` 加密落盘，`basic_text` 后端时拒绝落盘、只在本次运行内存里留；有账号数、每账号 Key 数上限，支持按账号/分组/Key 失效，并把退役分组名改成新名。由 `chat-credential-coordinator.ts`、`account-key-options.ts` 使用

### 素材存储与读取
- `ai-asset-store.ts` — **图片素材的落盘与读取**（`AiAssetStore`）：按账号存进 `user-<id>/`，素材 id 由内容哈希派生；下载远端图片时只许公网地址、限重定向次数与超时、校验图片魔数（防 SSRF，I10）；提供复制、另存为、在文件夹中显示、右键菜单；`assertWritable` 让生成前先试写
- `ai-asset-missing.ts` — 作品文件在星芒外部被删除或移走时，三个作品库与界面共用的提示文案（零依赖，渲染层值导入，I6）
- `ai-asset-change-notifier.ts` — 向指定的存活窗口广播作品库变更（`ai-assets:changed`），只保留媒体类型、变更原因和格式合法的素材编号
- `ai-unsaved-image-stash.ts` — 付过钱的图存不进作品库时的暂存（深查 S-1）：先写进软件自己数据文件夹里的 `ai-unsaved-images/user-<id>/`（按内容哈希起名），那里也写不进就留在内存里，都有总量上限；重新登录时、软件开着时隔一阵（1、5、15、30 分钟封顶）走作品库的 `storeLocalFile` / `storeLocalBytes` 补存进账号作品库，存好了才删暂存文件。对话和画布项目两边的 `AiAssetStore` 都经 `keepUnsaved` 交给同一份
- `ai-video-asset-store.ts` / `ai-audio-asset-store.ts` — 视频（mp4）与音频素材的落盘与读取，同样按账号、内容哈希定 id，读出时长宽高等元数据；音频只来自用户导入（画布拖进来的，和视频剪辑页「加配乐」选的歌）。视频剪辑页拼好的成片走 `storeComposed`，和出的片段存在一处
- `video-studio-project-store.ts` — 视频草稿的文件存储（0.2.25 总单 #79）：一条视频一个文件，放在用户数据目录下按账号分开的文件夹里，另有一个「老草稿抄过了」的记号文件；编号只许字母、数字、`_`、`-`，每条 1 MB、每个账号 200 条和 64 MB、账号数 64 封顶；读写走 `safe-local-data`（原子写、不跟联接、只认单链接普通文件，I8），内容主进程不看、由渲染层自己校验
- `video-studio-plan.ts` — 视频剪辑「一句话出片」的分镜：给文字模型的提示词、读回答（多写的镜头只留要的几个，控制字符换空格、超长截断），上限和剪辑页共用一份；零依赖、渲染层能值导入（I6）
- `ai-asset-index.ts` — 枚举一个账号的全部素材文件而不读任何媒体字节，替代以前"读全文件、最多 500 条"的做法，让搜索和排序面对的是完整结果、只为当前页补元数据
- `ai-asset-locator.ts` — 按编号找作品在哪个日期文件夹：先问记下的位置（存入、找到过、索引列出的），没有再从最新的日期往回、每个候选一次异步 lstat；只答「在哪」，打开文件前的 I8 全套检查仍由各 store 做
- `ai-asset-metadata-store.ts` — 素材的逻辑元数据（显示名、收藏、标签、最近使用、来源、生成时的提示词、回收站），每个账号文件夹下 `asset-metadata/` 里按作品编号分 16 个分片（0.2.24 起；之前是单个 `asset-metadata.json`，2 MB / 5,000 条就写满，第一次用到时并进分片、原样改名留作 `.migrated-*.bak` 备份），每片 16 MB，加新信息的写入给回收站留出余量；删除是逻辑删除
- `ai-media-asset-service.ts` — 素材库：把图片/视频/音频三个仓库和元数据合成一个可分页、可搜索、可按收藏/最近/回收站/标签/来源筛选的列表，"找相似"按提示词精确匹配；画布窗口的素材库用它的全部读写；主窗口只经 `library:list` 用它的 `listOwnedLibrary`（融合第 3 步的作品库：只列当前账号图片和视频的编号、时间、名字和描述，不读文件、不碰回收站里的，成片由页面交来的编号认，搜索另认页面交来的一批编号；融合第 5 步起主窗口实际走的是 `canvas-project-asset-manager.ts` 的 `listLibrary`，它用这里的 `listOwnedLibraryRows` 取每个仓库的行、用纯函数 `pageAiMediaLibraryRows` 合起来筛选分页）。`readOwnedDetail` 按同一套读法读一条（回收站里的也读），给画布的 `canvas-host:get-asset-detail`（批量加入画布、核对蒙版和成品前先读一遍），有种类提示就只翻那一个仓库的索引
- `ai-asset-protocol.ts` — `xingmang-asset://` 协议处理（image / video / audio / thumb）：每次都在最后一次 await 之后重新核对当前账号再返回，响应 `no-store`，支持单段 Range；视频的 Range 只读要的那一段（`AiVideoAssetStore.readOwnedRange` 先照整读那套核对文件，0.2.24 深查 P-3），开放式的 `bytes=N-` 照旧回到结尾、不截短（截短了 Electron 的播放器不会再要下一截，0.2.24 Mac 验收 B1），图片和音频照旧整份读再切；主窗口（聊天图片、视频剪辑看片）和画布都靠它显示素材，CSP 只放行这个 scheme
- `ai-output-location.ts` — AI 作品保存位置：安装版放「文档/XingmangAI」，「文档」被云盘同步或不让写时改用主目录下的 XingmangAI（`chooseAiOutputRoot`，试写与权限判定在 `documents-fallback.ts`），开发环境用项目下的 output；启动时把老版本放在安装目录旁 output 里的作品搬过来、合并元数据
- `ai-operation-lifecycle.ts` / `ai-operation-progress.ts` — AI 操作的观察钩子：开始/结束回调（用量统计用，观察失败绝不影响生成结果）与处理中/下载中/保存中的进度阶段，以及画布对实扣用的「真发出去没有、回答带的请求号」
- `relay-request-id.ts` — 从中转的回答里取请求号（`X-Oneapi-Request-Id`，只认 64 字以内的字母数字和 `._:-`），交给上面那个观察钩子；钩子出错一律吞掉，记账失败不影响付过钱的生成

### 缩略图
- `asset-thumbnail.ts` / `asset-thumbnail-store.ts` / `asset-thumbnail-service.ts` — 素材缩略图：URL 格式与严格解析（版本号进 URL，升版即整代作废）、两档大小（作品库的 320 和聊天的 768，后者只有图片、文件名带 `.large`）、磁盘缓存（`<root>/user-<id>/<版本>/`，单张有上限）、生成服务（逐个串行解码免得卡主线程，同一素材的并发请求共用一次生成；视频封面只有 Windows 和 macOS 能取）。`asset-thumbnail.ts` 零依赖、进渲染层（I6）：视频剪辑读回存着的工程时按编号重拼当前版本的地址

## `electron/platform/` 平台层

> **`platform/entry.ts` 才是程序真正的入口**（`package.json` 的 `main` 是 `dist-electron/platform/entry.js`），`main.ts` 是最后才被 `platform/desktop-entry.ts` require 进来的。这一层还自带一套**和 `ipc-contract.ts` / `preload.ts` / `ipc.ts` 无关的第二套 IPC 三件组**：`platform/contract.ts`（`xingmang-platform:*` 通道契约）+ `platform/preload.ts`（自带字面量通道表，暴露 `window.xingmangPlatform`）+ `platform/ipc.ts`（`registerPlatformHandlers` 注册，`assertPlatformOwner` 只放行主窗口主框架，I4 的登记例外）。改系统设置类通道（主题、高对比度、开机自启、通知偏好、代理状态）改的是这一套，不是主窗口那套；它只在新界面（renderer-v2）时安装。

### 入口
- `platform/entry.ts` — **程序入口**，在加载任何桌面模块之前按顺序分流：打包版带了调试或拉起命令的开关就直接退出，Windows 打包版带了白名单外的开关就去掉它们重新打开一次（重开出来的还带着就退出，#1065）→ Linux 上以 root 或替别人运行就报一句原因后退出（Chromium 的缓存先指到临时目录，免得在客户主目录留下 root 文件）→ 卸载清理模式 → 加速辅助进程模式 → 都不是才 require `desktop-entry`。辅助进程不拿单实例锁、不开窗口、不注册渲染 IPC
- `launch-argument-relaunch.ts` — 上面那次「去掉开关重新打开」带给新进程的环境变量：新进程启动时取走并删掉（它启动的东西都继承不到），还带着不认识的开关就退出不再重开；去掉的开关名（只有名字、不带值）在 `main.ts` 写进运行日志 `launch-arguments.relaunched`，客户机上有没想到的正常启动方式时看得见。零 import
- `platform/desktop-entry.ts` — 桌面进程入口：判定用新界面还是旧回滚界面（文件构建看产物里的 `renderer-v2.flag`，只有 dev server 才看环境变量），新界面时装上 `renderer-v2.ts` 与 `install-system-api.ts`，然后 require `../main`
- `platform/renderer-v2.ts` — 新界面的主窗口外观：建窗口前换成 v4 外框，按窗口宽度和用户的缩放偏好设缩放（监听 `settings.json` 变化），Windows 上同步标题栏按钮那一条的高度，F11 / ⌃⌘F 切全屏
- `platform/frame-navigation.ts` — 主窗口里子框架（iframe）的导航守卫：除 `about:blank` / `about:srcdoc` 外一律拦下，主框架导航仍交给 `security.ts` 的白名单（I12）；由 `main.ts` 装在主窗口上

### 第二套 IPC 三件组（系统设置）
- `platform/contract.ts` — `xingmang-platform:*` 通道名 `platformChannels` 与 `XingmangPlatformApi`、偏好与状态类型；渲染层 `src/renderer-v2/platform-api.ts` 等只 `import type` 它。通知文案固定在主进程，渲染层只给事件编号与少量数字
- `platform/preload.ts` — 平台桥 preload，暴露 `window.xingmangPlatform`；sandbox 下不能 import，通道名是字面量副本（I7）。它被注册在整个 session 上，而画布窗口与主窗口共用默认 session，所以只在主窗口自己的文档（`xingmang://app` 或本机 dev server）的主框架里才露出桥，真正的闸门仍是主进程的 owner 校验（I15）
- `platform/ipc.ts` — `registerPlatformHandlers`：每个通道先过 `assertPlatformOwner`（发送方必须是主窗口的 webContents 和主框架、URL 可信且与窗口当前 URL 一致），入参逐项校验（I5），日志只按白名单记"切了哪个开关"、不记载荷（`summarizePlatformInvocation`，I13）；日志经 `log` 回调交给 `runtime-log-bridge.ts`
- `platform/install-system-api.ts` — 把这套系统设置服务装进进程：等标题为「星芒AI管理工具」、没有父窗口的那个窗口出现，就认定它是主窗口，在它的 session 上注册平台 preload、建设置存储、通知服务和 `PlatformSystemService`，状态变化只推给 URL 仍可信的主窗口；退出时全部撤掉

### 系统设置服务
- `platform/system-service.ts` — `PlatformSystemService`：主题与高对比度（`nativeTheme`）、开机自启（Windows/macOS 用登录项，Linux 用 XDG autostart）、只读的应用窗口代理状态、通知与隐私偏好、测试通知；另导出 `migrateLegacyWindowsLoginItem`（`main.ts` 启动时迁移旧登录项）和 `removeWindowsLoginItem`（卸载清理用）
- `platform/settings-store.ts` — 平台偏好文件 `userData/platform-settings.json` 的读写（走 safe-local-data 原子写）；老版本文件缺新的通知开关时按默认开启补齐，不当成坏文件，值类型不对才拒绝
- `platform/notifications.ts` — 系统通知：标题和正文全部由主进程按固定表拼（安装结果、余额、花费突增、CLI 更新、公告、加速、终端里 CLI 出错或做完、缩到托盘、支付到账），按 `事件:编号` 去重，按偏好开关，点击后叫回主窗口并跳到对应页

### 同进程转接口（`main.ts` 与 `install-system-api.ts` 互不 import，靠这几个小模块搭桥）
- `platform/runtime-log-bridge.ts` — 平台 handler 先于 `RuntimeLogStore` 注册，这里把早到的日志缓冲起来，等 `main.ts` 接上后补发（I4 要求的日志那一半）
- `platform/host-notification-bridge.ts` — 让 `main.ts` 一侧（加速快用完/已断开、终端事件）能发系统通知；**不缓冲**，没接上就如实返回 `unsupported`，因为晚到的"加速还剩 5 分钟"比不送更糟
- `platform/proxy-bypass-bridge.ts` / `platform/tray-availability-bridge.ts` — 把 `main.ts` 里"代理连不上已改直连 / 只对星芒改直连"和"托盘建没建出来"两个状态读给设置页；没接上时分别当作没绕过、不知道
- `platform/privacy-change-bridge.ts` — 方向反过来：设置页存好隐私开关后告诉 `main.ts`，关掉「匿名使用统计」时当场删掉本机攒的计数（`usage-stats-reporter.ts` 的 `discard`）；没接上就什么都不做，那边接上后每次记和发之前都重读开关
- `platform/appearance-change-bridge.ts` — 主题或高对比度发生变化时，通知主进程刷新主窗口标题栏按钮和画布外观

### 系统代理（给加速用，不在主窗口里跑）
- `platform/windows-system-proxy.ts` — Windows 上开关当前用户的系统代理：经可信 PowerShell（固定路径 + `trustedCommandEnvironment` + `trustedOnly`，I2、I14）调 WinInet 改设置，先写恢复记录与租约，只在整体状态仍等于预期时才写；被拦时退到预编译脚本。加速辅助进程和卸载清理使用
- `platform/macos-system-proxy.ts` — macOS 上经随包原生组件（`dist-native/macos-system-proxy-<arch>`）改系统代理：组件先校验再按内容哈希复制到 `~/Library/Application Support/XingMangProxy/helpers`（避开「文稿」类隐私保护导致授权失败），子进程只给最小环境，断开时让组件自己恢复、从不强杀。加速辅助进程使用

### 外观与平台事实
- `platform/zoom.ts` — 平台层对缩放公式的叫法，**只能委托** `window-preferences.ts` 的 `calculateUiZoom`：两个应用缩放的地方同时监听同一批事件，各留一份公式会由监听注册顺序决定用户看到哪个
- `platform/types.ts` — 平台层的类型（缩放偏好）
