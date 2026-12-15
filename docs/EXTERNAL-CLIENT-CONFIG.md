# 外部客户端安装、配置与打开

实现与验证日期：2026-09-17；WorkBuddy 安装恢复和桌面配置契约更新于 2026-09-18（2026-11-18 起不再给下载、两个版本都认、认出后自动连），Claude Desktop 本地第三方配置更新于 2026-09-19；「入口与操作」和「安装与启动」的安装表 2026-11-12 照代码重核。默认开发和生产构建均使用 v2 界面。

## 入口与操作

> **OpenCode 2026-12-06 下架**（yoyo「整个下架」）：首页、检查页、配置弹窗都不再有它，星芒不检测、不安装、不打开、不替它换线路换密钥，已经装着的和它的配置不卸不删。下文里讲 OpenCode 的部分留作历史，代码还在（`ExternalToolId` 里留着它读老数据，入口由 `isActiveExternalToolId` 拒掉），只是走不到。

首页「工具」区按厂商把 **WorkBuddy、Claude Desktop** 和命令行工具、Codex 桌面端排在同一组卡片里（`src/renderer-v2/features/tools/Home.tsx`）。卡片主按钮按实际状态显示「安装 → 确认连接 → 打开」（WorkBuddy 没装时说明写「装好 WorkBuddy 后，星芒会自动连上当前账号」、按钮是「重新检测」，星芒不给下载也不给安装指南；Windows 上 OpenCode 一键装不了的是「前往官网下载」），安装期间显示进度，检测失败显示「重新检测」。已安装的卡片在「…」菜单里留着「配置…」（主按钮已是「确认连接」时换成「打开」）。Codex 卡片「…」菜单里的「换用别家模型…」是原来的非 GPT 模型入口。

首次使用未安装的客户端时，先点击「安装」；安装完成并重新检测后，再从同一张卡片点击「确认连接」打开配置弹窗。保存配置会刷新工具状态；完成后回到卡片点击「打开」。已有其他来源配置的客户端保留可打开状态，要连接星芒就用「…」菜单里的「配置…」。

自动连一次（决定单 D7，0.2.24 起）：登录着账号装好这三家之一，或者登录（含注册后登录）以后，客户端要是从没配置过、没开着，默认密钥和型号也定得下来，就照配置窗口打开时默认的那套（`external-client-defaults.ts`）替客户保存一次，省掉「确认连接」→「检测并保存」。挑不准的不连：只剩要客户自己填的密钥、这把密钥里挑不出拿得准的型号（Claude Desktop 只认 Claude 型号），OpenCode 只在借 Codex 那把时连（「模型类型」只有那时拿得准）。「从没配置过」由主进程每次检测现看（`ExternalClientConnectionStatus.pristine`，不进开机快照）：WorkBuddy 的 `models.json` 里没有指向星芒任何一个站点的模型（没有这份文件也算），星芒也没替当前账号配过它（客户删了星芒那条就不再加回去，按账号记在 `external-client-ownership/`，`recorded`），配置位置也没被 `WORKBUDDY_CONFIG_DIR` / `WORKBUDDY_DATA_FOLDER_NAME` 另指过；OpenCode 全局配置一个都没有、没有它自己的 `auth.json`、也没用 `OPENCODE_CONFIG*` 另指配置；Claude Desktop 官方和第三方两个数据目录都不在（打开过的一律不碰，看不出客户是不是用自己的 Claude 账号登着）。写配置请求带 `automatic: true`，主进程排在写配置的队里、真要写之前再核一遍，不是从没配置过或者开着就整笔拒掉，不会盖掉客户这几秒里自己保存的那份。装好那次结果写在角落的提示里（只用配置窗口原有的那句），登录那次不提示、只进运行日志（`external-client-auto-connect`）；开机、切换账号都不做。

WorkBuddy 另有三处不同（2026-11-18，产品负责人回「改」）：一是星芒不装它，所以「装好那次」换成「认出来那次」——开机、点「重新检测」、回到星芒窗口时检测到它装着、符合上面的条件，就替他连一次（`external-client-auto-connect.ts` 的 `externalDetectedAutoConnectTarget`），要等这个账号的密钥那一轮写完（`accountKeysReady`），借的才是当前账号那把；同一份安装在同一个账号下只试一次（`externalAutoConnectAttemptKey`），跟登录那一轮共用一个「正在连」的标记，不同时写。二是开着也写：它监听 `models.json`、约 1 秒同步，不用关掉；`assertAutomaticTarget` 只对它放开「开着就拒」。三是自动那次只往文件里**追加**一条紧凑的星芒模型（jsonc `modify` 的数组插入，不带格式化选项），客户原来的每一条一个字节都不动；文件里已有同 `id` 或指向星芒站点的条目就整笔不写。连好了、读回来核过的，认出来那次和登录那次都在角落说「已连好 WorkBuddy，在它的模型列表里选「〈型号〉」」（配置窗口原有的那句）；Claude Desktop、OpenCode 照旧登录那次不说。

外部客户端配置步骤：

1. 选择密钥来源：已有工具当前站点的星芒密钥、已登录账号中的启用密钥，或“自己填写星芒密钥”。
2. 点击“检测模型”，从该 Key 返回的列表中选择模型。改变密钥来源后需要重新检测。
3. OpenCode 还需选择“模型类型”（界面上写「Codex / GPT 系列模型」即 Responses，「其他模型」即 Chat Completions），默认为 Responses。WorkBuddy 使用 Chat Completions；Claude Desktop 应选择支持 Anthropic Messages 的 Claude 模型。
4. 点击“保存配置”。结果显示本地配置路径、备份数量和后续操作；Claude Desktop 保存后需完全退出并重新打开客户端。取消未保存的修改不会写入客户端配置。

已有完整 Key 由主进程读取，不随配置摘要或操作结果返回界面；手动填写的 Key 经保存请求交给主进程。保存前重新查询模型权限，并在网络请求后、提交前检查账号和站点是否变化。写入地址固定来自当前账号站点，界面不能指定其他服务地址。

Claude Desktop 的“已配好”依据当前生效的本地第三方推理配置是否完整（`configurationReady`），原生窗口手动保存的完整配置也显示“已配好”和“打开”。没有显式模型列表时显示“自动获取模型”；配置缺失、内容不完整或存在阻止生效的管理策略时仍提示配置。此状态不证明 Key 属于工具箱当前账号、仍有余额或在线推理已经通过。WorkBuddy 和 OpenCode 保留原有状态规则。

首页账户余额卡的“工具已连接”仅计入当前账号归属已确认的配置（`configured`）。确认归属仍要求实际配置有效、地址属于当前站点，以及本工具曾在当前账号下显式保存相同 Key 的关联。关联在主进程数据目录 `external-client-ownership/` 持久化，以站点和 userId 隔离，仅保存指纹，不保存明文 Key。切换账号、退出、外部替换 Key 或缺少关联记录时，不把该配置计入当前账号；检测不会替换客户端 Key，唯一的例外是下面这段客户端跟着工具换 Key。Claude 本地配置完整时仍可保持“已配好”，回到原账号且关联匹配后才恢复账号连接计数。

关联记录同时记下这把 Key 的来源（`configured` 用某个工具当前那把、`account` 从账号里选的、`manual` 自己填的；0.2.20 以前保存的没有）。Claude Desktop 默认借 Claude Code 那把星芒密钥，WorkBuddy、OpenCode 也能选「使用某工具当前的密钥」：星芒替那个工具换了 Key（个人中心撤销后换新、失效重签、换组，包括历史账号买了订阅换进订阅分组）以后，客户端那份只换 Key，地址、型号和别的设置不动（#1113）。全都对上才换：那个工具现在用的就是托管 Key 缓存里那把；客户端正在用星芒那份，它的 Key 是缓存记着被那个工具换掉的旧 Key；关联是当前账号、地址是当前站点的线路；来源不是 `manual`；新 Key 支持它默认用的那个型号。用着的别的型号也逐个拿新 Key 的型号清单核一遍（0.2.24 起，之前只核默认那个）：Claude Desktop 一把 Key 管整个型号菜单，新 Key 不认的在同一笔写里从菜单拿掉，免得它开机检查挑中菜单里新 Key 没有的 Haiku、一打开就「型号被拒」，默认那个不认就整笔不换；WorkBuddy 每条各带各的 Key，换的是地址为这条线路、Key 是旧那把、型号新 Key 认的每一条，新 Key 不认的那条留着原来的 Key（换过去也发不通），一条都不认就不换；没跟过去的型号只记进运行日志（`external-client.key.followed` 的 `unsupportedModels`）。OpenCode 换的是星芒那一段里当前型号生效的 Key，改最后定义它的那个文件（同换线路，`external-tool-config.ts` 的 `followExternalToolKey`）。工具换完马上看一次，之后每次检测也看；客户端开着就等它退出（与换线路同一套，每 5 分钟和回到星芒窗口时看一眼），那一行写「还开着，完全退出后会自动换上新密钥」，星芒中途关了下次打开再补。

换账号也跟（已知37）：同一个站换到另一个账号、在「同步到工具」里勾上那个工具、它换成新账号缓存里那把以后，客户端手上要是上一个账号给这个工具的托管 Key（缓存里眼下那把或换掉过的那几把），关联记在上一个账号名下、来源不是 `manual`，就跟着换成新账号那把，关联改记到新账号名下（来源照旧）。先记新账号的关联再改客户端，中途断了下次检测照样认上一个账号那份再换。换账号时没勾那个工具的，客户端也不动；只认这台电脑上缓存过托管 Key 的账号（`managed-cli-key-store.ts` 的 `readOtherAccounts`，同一个站最多 16 个）。换到另一个站（星芒账号和历史账号互切）不跟：客户端的地址还在原来那个站，首页本来就说它用的是别处的配置。保存配置后台那一眼换成了会叫界面重读（`followManagedKeysNow` → `onToolRouteFollowed`）：换账号时首页在同步工具之前就读过客户端。

| 客户端 | 当前配置能力 | 已验证 | 尚未验证 |
| --- | --- | --- | --- |
| 腾讯 WorkBuddy | v2 弹窗、用户级 `.workbuddy/models.json` 增量事务写入 | 已安装桌面版 5.5.6 源码确认路径、数组/对象兼容及字段；历史 lite-wb 2.151.0 通过本地 mock 流式与 Read 工具回传 | 修正配置后的桌面模型加载、客户端自身发出的生产推理请求、其他版本 |
| Claude Desktop | v2 弹窗、开发模式与本地 configLibrary 配置、系统策略冲突检测 | 2.2553.1.0 安装包源码与官方文档核实本地保存契约；验证结果见下文 | 客户端自身发出的生产推理与工具调用、macOS 原生窗口 |
| OpenCode | v2 弹窗、JSON/JSONC 优先级合并、SDK 选择和默认模型 | 真实 CLI 1.18.31、本地 mock 的两种协议流式响应及工具回传 | 客户端自身发出的生产上游请求、OpenCode 桌面 UI、其他版本 |

“检测到模型”和“配置已保存”分别证明权限列表可读、配置操作完成，不等于真实模型调用已经验证。

## 连接自检

保存配置之后，主进程会把刚写下去的配置回读一遍，用读回来的那把 Key 向该客户端真正会打的那个站点地址问一次：WorkBuddy 与 OpenCode 核对一次当前账号的可用模型清单；Claude Desktop 照它自己网关的启动检查发同一条消息（`POST /v1/messages`，Bearer，内容为 `.`，`max_tokens: 1`）。结论显示在保存成功的提示里，检查页的“连接自检”也按同一条路把已安装的客户端与四个 CLI 排在一起。归因层、结果条渲染与四个 CLI 共用同一份（`electron/connection-check.ts`）。

只有归属当前账号已确认（`configured`）的配置才会被拿去发请求：未安装、未配置、指向别处或读不出来时一律停在“未配置 / 本地配置”那一层，不发送任何请求，也不回显该配置现在指向哪里。清单是按令牌所属分组过滤的，因此密钥、分组、模型三层一次问完且不花额度。

Claude Desktop 为什么不查清单：它每次启动、每次点「Check again」都会拿配置里的密钥发上面那条一个字的消息，中转回 401 或 403 就弹“Couldn't sign in to Gateway / The provider rejected your credentials”（2.9939.4 安装包里的网关探测，403 对静态密钥也算凭据被拒）。new-api 查清单不走计费：账号余额不足时清单照样 200，这条消息却回 403（“用户额度不足”），于是 0.2.13 及以前星芒说“正常”、客户端说“凭据被拒”。照它发同一条，自检就能说出“账号额度不足”这类真正的原因；代价是每次自检花这个模型一个输出 token，与 Claude Code 的自检相同。

**这次自检不验证的部分**：客户端里真正聊天时的请求（WorkBuddy 的 `/chat/completions`、OpenCode 的 `/responses`、Claude Desktop 的会话）由客户端进程发出，本机测不到，成功结论里会写明这一点。外部客户端的 Key 是用户显式选的，自检不会替换或重新签发它。

## 安装与启动

| 平台 | 一键安装 | 检测与打开 |
| --- | --- | --- |
| Windows x64 | 系统 winget 精确安装 `Anthropic.Claude`、`SST.OpenCodeDesktop`，用户级、静默执行。Claude Desktop 先从星芒存储桶下同一个官方离线安装包（MSIX），没装上再走 winget，winget 没有或没装上时从 Claude 官网下离线 MSIX（`claude-desktop-msix-installer.ts`）；几路都没装上时错误框给「下载离线安装包」和「去 Claude 官网」（D64，`claude-desktop-install-failure.ts`）。OpenCode 没有 winget 时按钮是「前往官网下载」。WorkBuddy 不一键安装也不给下载（2026-11-18 起），没装时按钮是「重新检测」 | 读取安装记录和版本，验证可信文件与官方签名；Claude 商店版识别 AppX 身份，通过已注册 AUMID 打开 |
| Windows arm64 | Claude Desktop 与 OpenCode；WorkBuddy 同 x64，客户自己装好后照样识别 | 与 Windows x64 相同，按实际安装状态显示能力 |
| macOS | Claude Desktop、OpenCode 一键安装：先从星芒存储桶、再从官方发布地址下官方包，只装核过 Team ID、Developer ID 签名与公证（Gatekeeper）的原版，放进 `/Applications`（不是管理员时放 `~/Applications`），见 `macos-desktop-app-installer.ts`。WorkBuddy 不一键安装，客户自己装好后点「重新检测」或回到星芒窗口时识别（2026-11-18 起没有「安装指南」） | 检测 `/Applications` 与用户 Applications 内的官方应用、bundle ID 和系统签名评估，通过 LaunchServices 打开 |

安装通过现有队列执行，重复点击不会启动多个安装任务。过程显示“排队 / 检测 / 下载 / 安装 / 验证”状态；只有安装后重新检测到客户端才显示完成。检测 OpenCode Desktop 不会把已安装的 OpenCode CLI 误当桌面版。

2026-10-13 起，Windows 上 WorkBuddy 改成客户自己到腾讯官网下载安装，星芒只管识别和写配置。2026-11-18 起两个平台都不再给下载：官网那颗按钮下到的多是海外版「WorkBuddy AI」，星芒原来不认，客户装好了首页还说没装。现在两个版本都认：国内版是卸载记录 `BFD312E9…`、`WorkBuddy.exe`，Mac 上 `WorkBuddy.app`（`com.tencent.workbuddy.mac`）；海外版是卸载记录 `C02C88CB-5DAE-4330-AEC1-572CFD048A59`、`WorkBuddyAI.exe`，Mac 上 `WorkBuddy AI.app`（`com.workbuddy.workbuddy-ai`）。两个版本签名主体相同（Windows 腾讯 Authenticode，Mac 团队 `FN2V63AD2J`），签名核对一处没放宽；识别跟谁装的、装在哪个盘无关。首页那一行说明「装好 WorkBuddy 后，星芒会自动连上当前账号」，按钮「重新检测」；没装时回到星芒窗口也会单独看一眼 WorkBuddy（`external-clients:scan` 带 `{ only: 'workbuddy' }`，没加通道；两次之间至少隔 2 分钟，只查这一家、复用已核过的签名，检测失败的那次不改首页）。安装记录在、程序没认的（指向联接、程序不在了），原因进运行日志 `external-client.candidate-rejected`，按主目录脱敏。旧版本留下的开机快照里那条 `https://www.workbuddy.ai/` 照常读、读出来丢掉，升级后第一次打开不会空着。原来的 winget 安装与固定 5.5.6 腾讯安装包兜底（`workbuddy-installer.ts`，两枚 SHA-256）一并删除；那段历史见 `docs/archive/IMPLEMENTATION-PROGRESS-2026-09-17.md`。其他客户端的 winget 网络失败仍显示中文原因和错误码。

2026-09-19 本机只读识别的 Claude 商店版为 2.2553.1.0（9 月 17 日为 2.110.1.0），AUMID 为 `Claude_pzs8sxrjxfjjc!Claude`；本工具此次没有安装或更新 Claude。OpenCode 桌面端仍未安装，也没有在 macOS 上执行安装或启动验收。一键安装路径和启动动作由主进程处理，渲染层不传入任意命令或可执行路径。实际安装包来源、hash、签名证据及读取限制见 [官方安装来源记录](../artifacts/external-client-install-sources.md)。

## 腾讯 WorkBuddy

目标产品是腾讯 WorkBuddy AI 桌面客户端。已安装的 5.5.6 源码确认默认用户级配置为 `~/.workbuddy/models.json`，Windows 对应 `%USERPROFILE%\.workbuddy\models.json`；海外版「WorkBuddy AI」用 `~/.workbuddy-ai/models.json`。两个版本都装着时各写各的那份，每份是一笔单独的事务（`ExternalToolPathRoots.workBuddyEditions`）。此前写入用户目录 `.codebuddy/models.json` 是桌面模型列表未加载的直接原因；桌面默认不会回退读取这个全局路径。项目级 `<workspace>/.codebuddy/models.json` 属于另一层配置，不能代替全局文件。不使用同名现场服务管理产品的 npm 模板，也不创建 `~/.config/workbuddy/config.json`。

新模型的核心结构如下，地址由当前账号站点决定：

```json
[
  {
    "id": "<所选模型 ID>",
    "name": "<所选模型 ID>",
    "vendor": "Custom",
    "apiKey": "<用户选择的 Key>",
    "url": "https://xm.solov.cc/v1/chat/completions"
  }
]
```

新文件采用 WorkBuddy 设置界面使用的顶层数组；已有 `{ "models": [...], "availableModels": [...] }` 对象格式也受桌面版支持，增量写入保留其根结构。原先 `vendor: "OpenAI"` 并非非法格式；新模型使用与自定义供应商表单一致的 `Custom`，已有模型的厂商字段仍保留。

写入器按模型 `id` 更新所选条目，保留其他模型、已有名称、厂商字段及未知字段。已有对象中的非空 `availableModels` 白名单追加所选模型，保留其余内容；缺省或空列表继续表示全部模型。存储原始模型 ID，运行时的 `custom-local:` 前缀由 WorkBuddy 自行处理。缺省能力字段与桌面自定义表单默认值一致：`supportsToolCall: true`、`supportsImages: false`、`supportsReasoning: false`、`useCustomProtocol: false`；已有显式值保留。这些是表单默认值，不代表已验证上游支持对应能力，也不会凭模型名称推断上下文长度。

保存先准备临时文件和原文件备份，再验证原文件与账号上下文未变化后替换；失败尝试回滚。非法 JSON、重复字段、错误字段类型及不安全路径会拒绝写入。保存后重新进入 WorkBuddy 的模型设置页，确认模型出现后再选择；必要时由用户结束当前工作并重启客户端，工具不会自动结束会话。源码存在文件监听和约 1 秒防抖同步，但已打开的设置列表不直接监听这次同步，不能仅凭文件回读就宣称桌面已加载。项目级配置可能覆盖同 ID 的用户配置。

官方依据：[WorkBuddy 模型配置](https://www.workbuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model)、[models.json 配置指南](https://www.codebuddy.ai/docs/zh/cli/models)。

### 历史 lite 运行时验证与桌面纠正

2026-09-17，官方 `@tencent-ai/codebuddy-code@2.151.0` 包内的 WorkBuddy lite 运行时 `codebuddy-lite-wb.mjs`，在隔离用户目录与临时工作区实际读取当时写入器生成的 `.codebuddy/models.json`。新建模型与保留已有 `vendor: Anthropic` 的合并场景均使用 Chat Completions SSE，完成 Read 工具执行、文件内容回传和最终流式回答，退出码均为 0。该历史结果只验收这个 lite 运行时，不能证明 WorkBuddy 桌面版加载了同一路径。

配置中的合成 Key 仅用于 localhost mock，外网连接与辅助子进程均被拦截。该版本在 `supportsToolCall` 缺省时保留工具功能，保留 Anthropic vendor 也没有改变模型 URL 所决定的 Chat Completions 协议。详见 [WorkBuddy 历史运行时报告及纠正](../artifacts/workbuddy-client-audit-report.md)。当时没有启动 WorkBuddy 桌面窗口，也没有验收星芒生产模型。

2026-09-18 已从实际安装的桌面版 5.5.6 `app.asar` 核实路径、模型字段、保存和刷新行为，证据见 [桌面配置契约](../artifacts/workbuddy-model-contract-2026-09-18/report.md)。这次源码核实同样不代表真实模型调用已经通过。

## Claude Desktop

使用官方 **Claude Desktop on 3P** 的 gateway 配置，支持这一能力的客户端可为 Chat、Cowork 和 Code 提供第三方推理。本功能不向普通 MCP 文件写入空 `mcpServers`，也不把 Claude Code 的环境变量当作桌面端 gateway 配置。

保存以下官方字段：

```json
{
  "inferenceProvider": "gateway",
  "inferenceGatewayBaseUrl": "https://xm.solov.cc",
  "inferenceGatewayApiKey": "<用户选择的 Key>",
  "inferenceGatewayAuthScheme": "bearer",
  "inferenceCredentialKind": "static",
  "inferenceModels": [{ "name": "<所选 Claude 模型 ID>" }, { "name": "<其他试通了的 Claude 模型 ID>" }]
}
```

当前界面使用 `bearer`；底层模块也验证并支持官方的 `x-api-key` 选项。显式选择 `static` 凭据，避免保留的 helper/SSO 配置接管本次 Key。模型列表使用完整 ID；不根据名称推断模型能力。

`inferenceModels` 就是 Claude Desktop 里的型号菜单：3.6556.2 安装包里清单写满完整型号名时不再问 `/v1/models`，菜单只有清单上的几个，第一个是默认。所以保存时选中的排第一，其余是当前 Key 列着的 `claude-*` 型号里每个系列（Opus、Sonnet、Haiku、Fable……）版本最新的那一个（选中的已是它那个系列最新的，那个系列不另加；版本新的在前，连同选中的最多 8 个。2026-12-14 起，原来按新到旧试满 7 个，星芒账号的 Claude 分组一次就是 7 条扣钱的对话），每个先照 Claude Desktop 的启动检查发一个字（同上面那条，8 秒超时，最多同时 3 个），回得了的才写进去，没通的只进运行日志（`claude-desktop-models.ts`）。只有一个时照旧写成字符串，多个时写成 `{ "name": ... }`，后面那段的开机修复就认不出、不会把它改回一个。检查页的连接自检除了默认型号，还会用 Claude Desktop 启动检查挑的那个型号（有 Haiku 先挑 Haiku，再 Sonnet、Opus）各问一次，那个不通就报那个，和它横幅上点名的是同一个；保存后的那次复测里，那个型号要是刚用同一把 Key 试通过，就不再问第二遍（`claudeDesktopStartupCheckAnswered`）。

### 开发模式与本地第三方推理

按用户要求，已移除 Windows 注册表写入和非 Windows 仅导出 JSON 的旧流程。现在保存到官方 **Help → Troubleshooting → Enable Developer Mode → Developer → Configure Third-Party Inference** 使用的本地配置，并开启对应用户目录的开发菜单。无需先登录 Anthropic 账号。

| 安装方式 | 本地第三方推理目录 |
| --- | --- |
| Windows 普通版 | `%LOCALAPPDATA%\Claude-3p\` |
| Windows 商店版（系统支持并启用目录排除） | `%LOCALAPPDATA%\Claude-3p\` |
| Windows 商店版（仍启用文件虚拟化，包括本机 Windows 10 19045） | `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Local\Claude-3p\` |
| macOS | `~/Library/Application Support/Claude-3p/` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/Claude-3p/` |

商店版路径由经过安装检测验证的实际可执行文件、`AppxManifest.xml` 文件虚拟化声明及运行系统版本共同决定，不能仅因存在旧目录就选用。2.2553.1.0 的清单虽将 `$(KnownFolder:LocalAppData)\Claude-3p` 列入 `ExcludedDirectory`，但新版命名空间最低要求 build 20348；本机 19045 会忽略这项声明，原生保存实测仍进入 `LocalCache`。build 18362 起的旧 `desktop6:FileSystemWriteVirtualization` 全局开关仍独立生效。第一方开发设置的 Roaming 目录单独判定，不随第三方目录一起迁移。`CLAUDE_USER_DATA_DIR` 为显式覆盖目录。Windows 旧 Roaming 数据尚未由 Claude 迁移时，提示先打开 Claude 完成迁移，避免提前创建 Local 目录让原生迁移被跳过。

保存涉及 `configLibrary/<UUID>.json`（上面的 gateway 字段）、`configLibrary/_meta.json`（`entries` 与当前 `appliedId`）、第三方目录的 `claude_desktop_config.json`（`deploymentMode: "3p"`），以及原生和第三方目录的 `developer_settings.json`（`allowDevTools: true`）。为星芒配置维护独立条目，保留用户原有配置列表、MCP、偏好及其他文件内容；重复保存复用本工具关联的配置。所有文件先验证、备份，提交失败尝试回滚，界面只返回路径和结果，不返回凭据。

**开机只核、不试**（0.2.27 起，`claude-desktop-model-check.ts` + `external-client-route-service.ts` 的 `checkClaudeDesktopModels`）：0.2.24～0.2.26 开机替客户把账号新上的型号逐个发一个字试通了补进菜单，没人点也扣钱，yoyo 2026-12-14「只停开机那条」停了它；复查 L1（2026-12-15「全部按照推荐」）改成开机只读一次这把密钥列着的型号（列型号不扣钱），一条消息都不发。安静期过、登录恢复完再等 30 秒，只看星芒替当前账号写的、正在用的、地址在当前线路上的那一份：菜单里有、列表里没有的，Claude Desktop 关着时从菜单里拿掉（别的项和字段不动，默认那个被拿掉就由下一项顶上，菜单至少留一项；剩下不止一项时字符串写法换成 `{ "name": ... }`），开着就这次不动、写之前再盘点一次；按今天保存会挑的那几个算，菜单里没有、上次保存时也没列着的算新上的，或者菜单里一个都对不上了，就在这次运行的内存里记一笔，`ExternalClientStatus.modelsOutdated` 让首页 Claude Desktop 卡写「可用模型已更新，模型列表尚未同步」、给「立即同步」（打开配置窗口，客户保存一次），核完叫 `external-clients:changed` 让界面重读客户端那一栏。列表里一个 Claude 型号都没有时不拿也不催。每次保存成功后把这把 Key 当时列着的 Claude 型号记在工具箱数据目录的 `external-clients/claude-desktop-models/<配置编号>.json`（Key 只存摘要，跟 0.2.24～0.2.26 开机补型号写的记录同一个格式、同一个位置），保存时试过没通的、放不下的、客户拿掉的都在里面，开机不再催。没写清单、由 Claude Desktop 自己问网关要的，和下面 0.2.12 那串写法，都不核。

0.2.12 曾把当前 Key 能用的全部 `claude-*` 型号不加核对地写进 `inferenceModels`（#685），客户端因此发消息没有回复（推测是启动检查和起标题这类后台小活挑中了中转列着但发不通的型号）；#746 起改回只写所选的一个，0.2.23 起改成上一段那样只多写试通了的。已经写成多个的，升级后开机由 `claude-desktop-model-repair.ts` 修一次：只认工具箱归属记录认领得到的那份配置，且清单逐项对得上当年的写法（所选在前，其余为去重并按名字排好的 `claude-*`，最多 20 个）、网关地址是星芒的，才改回第一项，其余字段不动并留 `.bak`；认不准的不碰、只记日志。查完记在工具箱数据目录的 `migrations/` 下，不再重复检查。

配置保存后需完全退出并重新打开 Claude Desktop；工具箱不强制结束用户正在进行的会话。保存成功只表示本地配置已落盘，不代表正在运行的旧进程已重新加载，也不代表真实推理已通过。此配置可继续在 Claude 原生第三方推理窗口编辑。

系统管理策略仍有更高优先级。保留只读冲突检测；发现会覆盖本地推理的策略时阻止保存并提示处理，不能把被策略覆盖的文件写入报告为已接通。不会擅自删除管理员策略或旧配置备份。

### 验证边界

2026-09-19 核实本机 Claude **2.2553.1.0** 的官方安装包。源码确认 `configLibrary` 的元数据、UUID 配置、开发模式和第三方部署模式保存方式，与当前官方配置参考一致。只读检查本机商店版路径，开发模式已开启、当前配置条目为空。自动化使用隔离用户目录与合成 Key，不修改真实用户的 Claude 配置、不请求生产推理。

同日用户反馈原生窗口仍显示空白 Default，复核发现配置仍为 `{}`，新本地配置从未落盘，工具箱进程也尚未重启加载改动。随后完成原生手动保存和重启对照：真实变更位于 `LocalCache\Local\Claude-3p`，配置条目新增 `inferenceGatewayBaseUrl`、`inferenceGatewayApiKey`、`inferenceProvider: "gateway"`、`inferenceCredentialKind: "static"`；`_meta.json` 当前 UUID 不变，新建 `claude_desktop_config.json` 的 `deploymentMode` 为 `3p`。默认 bearer 和模型自动发现可以省略字段。Claude 重启日志确认进入 Gateway 模式、发现 9 个模型；未请求付费推理。前后原始快照仅保留在项目外的本机审计目录，报告不包含 Key。

此前仅凭安装清单把本机路径推断为普通 Local 的结论已被原生写入实证纠正，解析器现纳入 Windows build。微软规则依据：[文件虚拟化](https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-virtualization-filesystemwritevirtualization)、[目录排除](https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-virtualization-excludeddirectories)。手动配置即使没有工具箱的当前账号归属指纹，只要本地配置完整也显示“已配好”；账号归属仍单独校验，不会只凭站点 URL 把未知账号的 Key 归到当前账号，也不计入首页账号连接数。自动化覆盖这种状态与无显式模型的展示，原型检查仅验证离线 UI，不证明在线推理或原生客户端兼容性。

上游仍需支持 Anthropic Messages API 的 `POST /v1/messages`、流式响应和工具调用；`GET /v1/models` 可选，显式 `inferenceModels` 可提供模型列表。兼容的 gateway 配置不证明任意非 Claude 模型能用于 Claude Desktop，星芒上游的端点、鉴权、缓存字段及实际推理兼容性仍待验收。

官方依据：[3P 概述](https://claude.com/docs/third-party/claude-desktop/overview)、[gateway](https://claude.com/docs/third-party/claude-desktop/gateway)、[配置键](https://claude.com/docs/third-party/claude-desktop/configuration)、[Windows 策略优先级](https://claude.com/docs/third-party/claude-desktop/mdm)、[应用内配置](https://claude.com/docs/third-party/claude-desktop/in-app-configuration)。

## OpenCode

默认全局目录为 `~/.config/opencode`；Windows 为 `%USERPROFILE%\.config\opencode`。本机设置了有效的绝对路径 `XDG_CONFIG_HOME` 时，使用其下的 `opencode` 目录。OpenCode CLI 和桌面端使用同一配置体系，本轮真实验收对象为 CLI。

OpenCode 在它里面接过别家（`/connect`、`opencode auth login`）时把登录凭据记在 `~/.local/share/opencode/auth.json`，设了绝对路径的 `XDG_DATA_HOME` 时在其下。星芒不读也不写它，只在认「从没配置过」时看它在不在（D7，`openCodeAuthPath`）。Windows 上按与配置目录同一套规则取 `%USERPROFILE%\.local\share\opencode`，这是推断，还没真机核过。

写入器按 `config.json` → `opencode.json` → `opencode.jsonc` 顺序合并有效全局配置，写入最高优先级的现有文件；全不存在时新建 `opencode.json`。JSONC 注释和未修改字段的格式保留，其他低优先级文件不改写。非法格式、重复字段和错误字段类型拒绝写入。

| 弹窗中的模型接口 | SDK | 预期请求路径 |
| --- | --- | --- |
| Responses（默认） | `@ai-sdk/openai` | `/v1/responses` |
| Chat Completions | `@ai-sdk/openai-compatible` | `/v1/chat/completions` |

接口应依据所选模型实际支持的协议选择，不能仅凭 GPT/非 GPT 名称判断。保存会更新 `provider.xingmang.options.baseURL`、`apiKey`、所选模型和顶层默认模型 `model = "xingmang/<所选模型 ID>"`。已有 provider SDK 与其他模型保留；需要切换所选模型协议时写入该模型的 `provider.npm`，避免改变兄弟模型的协议。

已有 provider/model 白名单与黑名单会以增量方式允许本次所选 provider 和模型。文件保存使用原文件备份、提交前快照检查和事务替换。项目配置与环境变量仍可覆盖全局配置，保存成功后应重新打开 OpenCode。

### 真实 CLI 验证

使用官方 `opencode-ai@1.18.31`，在隔离用户目录和工作区中，由本仓库真实写入器生成配置。CLI 的 `debug config` 与不带 `--model` 的实际运行共同验证默认模型选择；请求仅发往本地 HTTP mock，Key 为合成测试值。

四个场景全部通过：新建 Chat Completions、新建 Responses、Chat provider 下的 Responses 模型覆盖、Responses provider 下的 Chat 模型覆盖。两种协议均完成流式文本；两组覆盖场景均完成 read 工具调用与工具结果回传。同时验证 JSONC 优先级、注释保留、兄弟模型保留和原文件备份。

详细记录与重跑方式见 [OpenCode 真实客户端报告](../artifacts/opencode-client-audit-report.md)。该记录未调用星芒生产接口，也未操作 OpenCode 桌面 UI；不证明生产渠道可用性、账号模型权限或其他版本兼容性。

官方依据：[配置文档](https://opencode.ai/docs/config/)、[配置 Schema](https://opencode.ai/config.json)、[自定义 provider](https://opencode.ai/docs/providers/#custom-provider)。

## 本轮验证与源码入口

Claude 本地配置改造的 10 个相关测试文件 **688 项通过、32 项平台条件跳过**，涵盖配置库、备份和失败回滚、安装方式对应路径、系统策略冲突、账号/站点隔离、模型权限及 IPC 脱敏；随后补充空白默认条目和自托管地址识别，配置模块 **43/43** 复验通过。类型检查和生产编译通过。v2 外部客户端定向浏览器测试 **7/7** 通过，浅色和深色保存结果均已检查；原型安装、配置和打开流程检查通过。更早的 v2 全 App 浏览器回归为 **78/78**，不作为本次全量复验结果。

| 源码 | 职责 |
| --- | --- |
| `src/renderer-v2/features/tools/Home.tsx`、`external-model.ts` | 首页统一工具行，按状态提供安装、配置、打开入口 |
| `electron/external-client-runtime.ts` | 官方桌面客户端检测、安装队列、进度与启动 |
| `src/renderer-v2/features/tools/ExternalClientDialog.tsx` | 密钥来源、模型检测、协议选择和保存结果 |
| `src/renderer-v2/features/tools/ConfigDialog.tsx`、`model-filter.ts` | Codex 模型筛选与保存约束 |
| `electron/ipc.ts`、`external-client-contract.ts`、`system-service.ts` | 参数校验、主进程凭据解析、模型授权、账号和站点绑定 |
| `electron/external-tool-config.ts` | WorkBuddy/OpenCode 增量配置与文件事务 |
| `electron/claude-desktop-config.ts`、`claude-desktop-paths.ts`、`claude-desktop-manifest.ts`、`claude-desktop-policy.ts` | Claude 本地第三方配置事务、安装清单与虚拟化对应路径、只读策略冲突检查 |
| `electron/external-client-service.test.ts`、`.route-follow.test.ts`、`.key-follow.test.ts`、`.account-follow.test.ts` | 服务接线与写入边界集成测试（按 describe 拆成四个文件，共用 `external-client-service.test-support.ts` 的夹具，#2006） |

本轮另将三个次级页面按需加载，同条件生产首屏 JavaScript 减少 19.7%，并验证导航保活与账号隔离，详见 [首屏加载报告](../artifacts/startup-audit-report.md)。该结果不代表 Electron 整体冷/热启动速度，客户端配置测试也不作为启动提速证据。
