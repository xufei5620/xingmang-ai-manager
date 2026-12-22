# Codex 启动代理与原生中文可行性

> **2026-12-22 归档，只当历史看。** 2026-09-14 的可行性研究；网络加速已于 2026-10-30 下线。

研究日期：2026-09-14。目标：星芒管理器在打开官方 Codex Desktop 时提供专属网络连接，尽可能只依赖官方中文资源与 `[desktop].localeOverride`，减少运行时汉化注入。

## 结论

可以实现仅供 Codex Desktop 使用的代理启动链路，无须修改系统代理或替换官方 app.asar。现有代码有 Windows MSIX 参数激活和 macOS bundle 启动入口，但没有内置节点/代理内核。

“代理可用 + 配置中文”仅在官方语言开关允许时成立；不能在缺少目标版本、登录模式和实际节点验证的情况下承诺彻底替代汉化注入。建议先实现可验证的纯原生启动模式，确认真实中文结果后关闭旧注入。

配置应放在实际 CODEX_HOME 的 `config.toml` 中：

```toml
[desktop]
localeOverride = "zh-CN"
```

已有 `[desktop]` 时只更新字段，沿用当前安全读写、备份和回读实现。

## 官方文档核对

本次先搜索官方 Codex 代理/语言说明并实际读取以下页面：

- https://learn.chatgpt.com/docs/config-file/config-reference （原 developers.openai.com 配置参考搜索结果重定向到此）
- https://learn.chatgpt.com/docs/config-file/environment-variables.md
- https://learn.chatgpt.com/docs/reference/settings.md
- https://learn.chatgpt.com/docs/reference/troubleshooting.md

这些页面没有建立“联网一次后永久中文”或“localeOverride 无条件打开翻译”的保证。配置参考中的 `features.network_proxy` 明确作用于沙箱命令网络，不能把它当作桌面前端/Statsig 的代理设置。下文的语言与请求机制来自本机安装包的只读检查，不宣称是公开稳定 API。

## 本机版本的语言机制

只读检查版本：Windows Codex **26.903.8094.0**，与之前客户的 **26.908.4834.0** 不同，后者须另行验证。

归档：`C:\Program Files\WindowsApps\OpenAI.Codex_26.903.8094.0_x64__2p2nqsd0c76g0\app\resources\app.asar`。

`webview\assets\app-initial-92cbfeba4f7c.js` 的 `rhs` 从动态配置 `72216192` 获取 `enable_i18n`（缺省 false）与 `locale_source`。`localeOverride` 优先于语言来源选择，但翻译资源加载与 IntlProvider messages 仍受 `enable_i18n` 控制。因此：

| 条件 | 预期结果 |
|---|---|
| 官方配置获取失败，无有效允许缓存 | 仅写中文偏好仍可能英文 |
| 官方开关为 true，偏好为 zh-CN，包有资源 | 可以使用原生中文 |
| 官方明确返回 false | 代理不会改变开关值 |

中文词条已经位于本地包，例如 `webview\assets\zh-CN-66f4921009e2.js`。代理解决的是官方配置初始化与刷新连接，不是重新下载整套翻译。

### 运行时汉化与调试端口的取舍（E-S3，2026-09-18）

前端 `enable_i18n` gate 只能在运行时绕过，所以 `--remote-debugging-port` 启动的 CDP 注入每次冷启动都要重来一次；而这个端口在 Codex 整个进程生命周期都开着，loopback 上没有认证（`--remote-allow-origins` 只约束带 Origin 头的握手）。因此**不能**把 `config.toml` 里的 `localeOverride = "zh-CN"` 当成用户同意开这个端口 —— 那个值是本程序自己写的默认值。

2026-09-18 到 12-03 的规则：是否带调试端口启动，只看 `settings.json` 的 `codexDesktopChineseRuntimePatch`。它是三态：`'enabled'` 才带端口，`'disabled'` 是用户明确拒绝，**缺省表示还没问过**。缺省时同样不带端口，但 Windows 上第一次打开 Codex 会弹一次询问，答案写进设置后不再问。12-03 起缺省改成默认打补丁，见下一节。`localeOverride` 仍会为新装自动写成 `zh-CN`，因为原生菜单链路不需要任何端口就能吃到它。

### 改成默认打补丁（2026-12-03，yoyo 亲手打字同意「同意 Codex 默认开调试口」）

起因：Codex 读到 Statsig 开关以后，用密钥、没登 ChatGPT 的客户一打开它的设置，`hostId=durable` 那条「云端对话」连接每秒失败重连上百次（报 `Sign in to ChatGPT to start a durable thread.`），界面卡死 3～8 分钟，「配置」「个性化」点不开。读不到开关就不卡。干净 Windows 机器上真装官方 Codex 26.1120 / 26.1123 复现，过程和数字见项目文件「Codex桌面端设置页卡住/结论.md」。

现在的规则（只 Windows）：
- `codexDesktopChineseRuntimePatch` 缺省（没回答过）时，Codex 带官方中文资源、语言是中文或还没设，就默认打补丁（`shouldDefaultToCodexDesktopChineseRuntimePatch`）；不再弹那次询问，答案也不替客户写。`'disabled'`（以前点过「暂不使用」、或者选了「跟随系统语言」）照旧不开端口。
- 这次要打补丁时，`codex-desktop-startup-route.ts` 不换票、不走代取，直接让开关请求立刻失败（`chineseByRuntimePatch`），开着梯子本来连得上的也一样；中文全靠补丁。干净机器上实测：中文、第一屏 11 秒（接通开关那一轮 10 秒）、补丁 9 秒打上、打开设置 0 次重连。
- 状态文件关掉 `codex-desktop-chinese` 时不打补丁，开关请求照旧走代取（回到改之前的样子）；只是默认打补丁的客户不弹「中文界面已暂时停用」那句，自己点过「启用中文界面」的照旧提醒。OpenAI 修好那条重连以后，用这个开关就能撤回。
- 试过不管用的：`config.toml` 加 `forced_login_method = "api"` 照样卡；Codex 主进程里那条连接的地址写死（`wss://codex-cloud-backend.chatgpt.com/`），没有能关它的配置或环境变量。
- Mac 不变：Mac 上没有这个补丁，照旧代取。Mac 上同样会卡（推测，没测）。

### 26.1201 复测（2026-12-06，GitHub 干净 Windows / Mac 机器真装官方 26.1201.5006.0 / 26.1201.41126）

- **网页界面挪出了 `app.asar`**：放在旁边单独的 `webview.asar`（Codex 主进程看 `app.asar` 同一文件夹下有这个文件，就只从 `webview.asar/webview` 读界面）。中文词条是 `webview/assets/locales/zh-CN.keys.<哈希>.<哈希>.json.codex-gzip`，目录头约 3.9 MB、一万四千多个文件。`app.asar` 里只剩主进程和 `native-menu-locales`。`codex-desktop-locale.ts` 已改成两处都认，不然新版上一直报没有中文资源、默认补丁不打。
- **开关还在**：网页界面里照旧是 `72216192` 的 `enable_i18n`（缺省 false）。读不到开关、又不打补丁时是英文（实测）；读得到开关时不打补丁也是中文；打补丁 6 秒内中文。
- **设置页卡住 OpenAI 修了**：不打补丁、开关读得到时「配置」「个性化」都 3 秒左右打开（Windows、Mac 都测了）。那条云端对话连接还是会因为没登 ChatGPT 连不上，但改成越等越久地重试（三分钟里四五次），不再每秒上百次。
- **`CODEX_APP_SERVER_FORCE_CLI=1`**（Codex++ 用的那个）：经当前用户环境变量或在包里起进程都能生效，让那条云端对话连接改成本机多起一个 `codex.exe app-server`，不再报要登 ChatGPT。新版既然不卡，没必要用它，还多占一个进程。
- **「ChatGPT 工作」栏**：新装第一次打开有一份「你从事什么工作」问卷，选「工程」进 Codex 栏，点「跳过」进「ChatGPT 工作」栏；`config.toml` 里写着 `conversationDetailMode = "STEPS_COMMANDS"` 也一样。星芒的「开关请求立刻失败」不会把已经在 Codex 栏的人挪去工作栏（先正常打开、聊一句、退出，再按 0.2.27 默认那样打开：还在 Codex 栏，上一条对话还在）。

本机原生菜单链路不同：`.vite\build\main-C8LNyWut.js` 读取 `localeOverride` 后调用原生 Intl；`.vite\build\window-all-closed-BKkx4ypf.js` 从 `native-menu-locales/<locale>.json` 加载菜单，相关实现没有上述前端 gate，并监听偏好变化。因此这个版本的原生菜单可能仅靠偏好即可中文，仍需目标平台视觉验收。

## 网络范围与有效期

| 模式 | 观察到的初始化请求 |
|---|---|
| API Key / 未登录 | `POST https://ab.chatgpt.com/v1/initialize` |
| ChatGPT 登录 | `POST https://chatgpt.com/backend-api/wham/statsig/bootstrap` |
| ChatGPT bootstrap 失败回退 | 普通 Statsig 初始化 |

安装包渲染器 `mXo → oD.fetch → pkn → YX.httpFetch` 最终由主进程 `electron.net.fetch` 发送。因此 Chromium 进程代理参数是有针对性的实现入口。

Statsig 开启 `enableLiveValuesAutoRefresh`，SDK 缺省 600 秒刷新（服务端可覆盖）。初始化可能使用稳定 ID 对应的缓存，但仍尝试联网；`analytics.enabled=false` 分支还设置 `disableStorage=true`。不能用一次有缓存的成功启动证明全新用户、下一次启动或账号切换也能不联网。

> 2026-12-13 补记（26.1209 真装核对）：统计开着时缓存确实留得住，读过一次开关后断网、从开始菜单打开也是中文；`analytics.enabled=false` 时不是。星芒从这天起不再写 `enabled=false`（改写 `[otel] metrics_exporter = "none"`），Windows 上 26.1201 及以后打补丁时也先经代取读一次开关（`codexDesktopReadsStartupGateSafely`）。全新用户、换了 Codex 登录的照旧要从星芒打开一次才有。

> 2026-12-14 补记：代取以前只有星芒账号有（票由 xm 发），历史账号从哪打开都读不到开关。从这天起历史站另开一套同样的代取服务，客户端按当前账号的站要票、只连同一个站的通道（`codex-startup-ticket.ts`、`codexStartupTunnelUrlsFor`）；历史站服务上线前，历史账号照旧没票、Windows 上靠补丁出中文。

HTTPS CONNECT / PAC 通常只能按主机选择路由，不能在不解密 TLS 的前提下保证仅代理同一主机上的某个 URL 路径。若选择 `chatgpt.com`，必须承认该主机其它流量也可能走节点。建议从实际初始化涉及的最小域名集合开始，保持星芒中转域名直连，避免直接全局通配。

## 离线实验

使用项目 Electron 依赖启动独立无窗口进程，`userData`/`sessionData` 指向 mkdtemp 目录，仅连接两个本地 HTTP 测试服务器。没有启动客户 Codex、读写登录状态或连接真实节点。

- 命令行指定 `--proxy-server=http://127.0.0.1:<port>`。
- 测试专用 `--proxy-bypass-list=<-loopback>`，使回环测试地址也参与代理；此项不建议直接带入产品。
- `electron.net.fetch` 由测试代理返回，Node 全局 `fetch` 则直接连接目标服务器。

脚本：`artifacts/codex-proxy/probe-run.mjs`、`probe-child.cjs`。结果：`artifacts/codex-proxy/network-stacks.json`。这验证了网络栈范围，**没有验证**真实上游 TLS/认证、MSIX 参数生效、中文显示或 Mac 原生行为。

## 建议实现

1. 点击“打开 Codex”时，主进程启动仅绑定 `127.0.0.1` 的网络辅助进程，等待端口就绪，再启动 Codex。远端可用 HTTPS CONNECT / SOCKS 节点；若输入 VLESS/VMess/Trojan 等配置，需对应跨平台协议内核、打包与更新，不能直接把分享链接传给 Chromium。
2. Windows 复用 `activateCodexDesktop(appId, arguments)`，单独构建代理启动参数；不再为了代理开启 CDP。Explorer AppsFolder 回退不保证参数送达，失败必须报告。
3. macOS 在验证过的 `.app` 启动计划中增加 `--args` 代理参数，保留已实现的 `CODEX_HOME` 与工作区深链；应在 Mac 实测 LaunchServices 参数传递。
4. 写入并回读中文偏好。先禁用当前运行时汉化注入，用官方初始化结果验证中文资源及实际界面/菜单。
5. 本地转发规则仅把所需官方主机转到上游，其它业务按既定直连策略处理；保持 TLS 端到端验证，不安装解密证书或修改官方回包。
6. 辅助进程与 Codex 生命周期绑定：关闭星芒但 Codex 仍在运行时不能立即断掉代理；Codex 全部相关进程退出后回收。已运行 Codex 仅唤起不会重新应用启动参数，需要保存工作后冷启动。
7. 面向客户的节点凭据由后台按账号下发、支持过期与轮换，主进程保管；不把同一份长期节点密码硬编码给所有安装包。出口流量/并发限制和节点健康状态属于服务运营的一部分。

当前星芒设置中的代理状态仅查询星芒自己的 Electron session；给这个 session 调 `setProxy()` 不会改变另一个应用 Codex 的网络。

## 进入产品前必须取得的结果

使用目标 Codex 版本、真实节点和隔离测试账号，在未打补丁的官方安装上验证：

- 全新用户数据且没有 Statsig 缓存：直连与代理分别冷启动对比。
- API Key 与 ChatGPT 登录分别确认真实开关值、中文资源加载和可见界面结果。
- 运行超过刷新周期、断网重连、关闭星芒而保留 Codex、Codex 重启和升级。
- Windows MSIX 与 macOS 各自确认参数生效和原生菜单。

当前没有为本方案指定真实节点，因此本次交付是可行性研究与离线网络实验；没有修改系统代理、用户 Codex 配置或现有汉化默认行为。
