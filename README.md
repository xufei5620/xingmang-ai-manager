# 星芒AI管理工具

面向 Windows 与 macOS 的 Electron 桌面管理工具（Linux 版已能出 deb，还没对外发布，见 [Linux 版](docs/LINUX.md)），用于检测 Node.js、npm、Python 与 AI CLI 环境，配置星芒 AI，并集中管理 Codex 会话、MCP、Skills、Plugins、备份、诊断、安装维护和主程序更新；内置星芒账号体系（注册/登录/个人中心/充值，付款页在应用自己的独立窗口里打开）与无限画布窗口。

当前 Windows 对外发布固定走无签名模式，不需要代码签名证书；正式发版走 GitHub Actions 的 `publish-release` 工作流（出包和上传各要产品所有者批准一次），本机的 `npm run release:build:unsigned` 是同一套门禁的手工入口，只出包不上传。无签名包保留自动更新，跟着「自动更新」开关走：下载完成后按更新清单的 SHA-512 重新校验安装包，再核发布者签名，缺失或不一致一律拒绝安装。普通 `npm run build` 仍是关闭自动更新的本机调试构建，不能通过发布门禁。详见 [发布手册](docs/RELEASING.md)；CA 证书到手后要恢复的签名流程归档在 [签名发布流程](docs/archive/RELEASING-signed.md)。

## 开发运行

```powershell
npm install
npm run dev
```

`npm run dev` 和 `npm run compile` 默认使用 v2 界面；旧界面仅通过 `npm run dev:legacy` 或 `npm run compile:legacy` 显式选择。v2 第一帧按主进程拼进窗口地址的 `?theme=` 选深浅色（`features/app/initial-theme.ts`），设置读回来以后以设置为准。开发版继承启动终端的权限；Windows 正式包按当前登录用户权限运行，不再在日常启动时弹出 UAC。

首页「工具」区按厂商把命令行工具、Codex 桌面端和 **WorkBuddy、Claude Desktop** 排在同一组卡片里（OpenCode 2026-12-06 下架，下文里讲它的部分留作历史）（`features/tools/Home.tsx`）。主按钮跟着状态变：没装时是「安装」（Mac 上的 WorkBuddy 是「安装指南」，Windows 上一键装不了的是「前往官网下载」），装了没连上是「确认连接」，连好了是「打开」；卡片同时显示版本、运行状态和安装进度。Codex 卡片「…」菜单里的「换用别家模型…」就是原来的非 GPT 模型入口。配置弹窗支持选择已有工具密钥、账号密钥或手动填写密钥，检测模型后保存。

旧 CLI 配置缺少来源记录时，扫描会只读比对当前账号的本机加密密钥缓存；Key、工具和服务地址一致即可正确识别账号配置。账号匹配不会授予自动改写权限，手动配置继续保留。新增账号来源记录绑定站点和用户，切账号或退出后重新判定；本机缓存缺失、不可读或不匹配时仍显示“已有第三方配置”，不据此重写 Key。

网络加速 2026-10-30 已下线：三个平台的界面上都没有加速入口，客户开不了，原来在顶部搜索里输口令领加速时长的办法也跟着作废（`platform-capabilities.ts` 的 `acceleration` 都是 false）。安装包里还带着加速内核，只用来在开机时改回上次加速崩掉后留下的系统代理。详见 [网络加速](docs/GLOBAL-ACCELERATION.md)。

Windows 主程序使用 `requestedExecutionLevel: asInvoker`。命令行工具（Claude Code、Codex CLI、Grok CLI；Gemini CLI 已于 2026-10-14 下线）的控制台和 Codex 桌面端都按当前桌面用户启动；普通模式下 npm CLI 安装到用户 npm 全局目录，Grok 安装到 `%USERPROFILE%\.grok\bin`。若用户手工选择“以管理员身份运行”，程序会自动收紧外部命令边界。NSIS 安装器、主程序更新或 Node.js 系统安装仍可在实际需要时由 Windows 单独请求授权。Codex Desktop MSIX 如因打包服务返回 `0x80073D28`，仅本次安装请求 UAC；取消即停止，日常启动不提权。

完整验证命令：

```powershell
npm run typecheck
npm test
npm run compile
node e2e/electron-ci-smoke.mjs
node e2e/onboarding-smoke.mjs
npm run audit:production
```

按当前约定，调试阶段不运行 `npm run build`，避免提前生成 NSIS 安装包。

需要真机测试安装包时不必本机打包：GitHub Actions 的 `package-for-testing` 工作流（仓库 Actions 页手动触发）走和正式发布同一套完整门禁，Windows 与 macOS 各出一份能装的包（选 linux 时另出 x64 / arm64 的 deb），以 artifact 形式保留 14 天，步骤和限制见 [在 GitHub 上出包](docs/CI-PACKAGING.md)；其中 macOS 那份由 runner 现场生成的一次性身份签名，和正式版之间不能互相自动更新，绝不能发给客户。`test-build` 工作流只出一份一道门禁都不跑、自动更新关着的 Windows 快包，只适合看界面，保留 7 天。Windows 包安装时需在 SmartScreen 中选择“仍要运行”。两条都只把包挂在 Actions 页上，与正式发布链路隔离，永不接触线上更新目录；无限画布随主仓 `canvas-v2` 一起打进包里。

## macOS 开发与打包

macOS 需要 13.0 或更高版本。开发态可运行 `npm run dev`；Finder 启动的应用不会读取交互式 shell 的 `PATH`，请将 Node.js 和 AI CLI 安装到系统或常见用户可执行目录后再启动。完整的开发、终端 PATH 和打包说明见 [macOS 开发手册](docs/MACOS_DEVELOPMENT.md)。

Codex Desktop 的安装检测独立于配置文件，兼容 Apple Silicon 上的 Rosetta 场景；后台加速进程不会持续占用额外 Dock 图标。客户机检测方法见 [macOS 客户端诊断](docs/MACOS-CLIENT-DIAGNOSTICS.md)。

本机可构建仅带 ad-hoc 完整性签名的 Apple Silicon 解包应用：

```bash
npm run build:mac:dir
```

`npm run build:mac` 会生成 arm64 与 x64 的 DMG/ZIP 候选产物，并且始终 `--publish never`。这些仅带 ad-hoc 签名的候选只供开发验证，不能分发。

对外发布的 macOS 版走免费自签路线：用长期复用的同一张证书签 arm64/x64 包，可以自动更新，但没有 Developer ID 公证，用户首次打开仍需在 macOS 中手动确认一次；正式出包和上传由 `publish-release` 工作流完成。用户首次打开、从 ad-hoc 旧包迁移和发布者构建步骤见 [macOS 免费自签版分发手册](docs/MACOS_FREE_DISTRIBUTION.md)，将来拿到 Developer ID 后要改的地方见 [发布手册](docs/RELEASING.md) 第 2.1 节。

## 数据边界

- Codex 会话列表以 `%USERPROFILE%\.codex\state_5.sqlite` 的 `threads` 表为权威来源，不能用 `session_index.jsonl` 替代。
- JSONL 只按需用于会话正文、消息统计和 Markdown 导出。
- SQLite 归档或恢复前使用 online backup；写操作包含事务、持久化操作日志与失败回滚。
- 未识别的 SQLite schema 自动降级为只读，永久删除默认关闭。
- MCP 的环境变量值与 HTTP Header 值只留在主进程，renderer 仅接收变量名和 Header 名。
- Skill 卸载移动到应用回收站；配置恢复前会先备份当前文件并校验 SHA-256。

## 主程序更新

打包版本使用 `electron-updater` 的 generic provider。默认更新目录按客户端版本分桶：

- `0.1.2` 及更早版本：`https://updates.shenfengwl.fun/xingmang-manager/`
- `0.1.3` 及更新版本：`https://updatesnew.shenfengwl.fun/xingmang-manager/`（R2 桶 `xingmang-updates-new`）

正式发布走 GitHub Actions 的 `publish-release` 工作流：它跑和本机发布入口同一套门禁出包，然后停下等产品所有者批准两次（一次放行用真证书出包，一次放行上传到更新源），两次都批了才上传、替换 `latest.yml`、打 tag 并建 GitHub Release，步骤见 [发布手册](docs/RELEASING.md) 的「CI 发布」。普通 `npm run build` 只能作为本地调试打包，不能对外发布。本机的无签名发布入口仍然可用，它只出包、不上传：

```powershell
npm run release:build:unsigned
```

本机入口使用 `electron-builder --publish never`，只在本机生成并校验候选产物，不会上传文件或修改线上 `latest.yml`。构建完成不等于获得发布授权；上传安装程序、上传 `.blockmap`、替换 `latest.yml` 或操作 Cloudflare R2，必须由产品所有者针对当前版本明确下达发布指令，不能从“打包”“继续”或一次历史授权中推断。

按产品要求，无签名模式（`XINGMANG_UNSIGNED_RELEASE=1` 或 `npm run release:build:unsigned`）保留自动更新。安装包没有 Windows 代码签名，所以不写 electron-updater 的发布者（Authenticode）校验；客户端下载完先按更新清单的 SHA-512 复核安装包，Windows 和 Linux 再核我们自己的更新包签名（Ed25519，签在清单里，见 [发布手册](docs/RELEASING.md) 第 5 节「更新包签名」），缺失或不一致一律拒装。普通 `npm run build` 仍保持本地构建隔离，不会自动更新。

正式发布默认写入 `release-<package version>`。脚本会在执行任何发布步骤前确认目标目录不存在或为空；若目录含有旧产物会直接停止且不会删除文件，可通过 `XINGMANG_OUTPUT_DIR` 指向项目目录内另一个空目录。随后检查 HTTPS 更新目录没有被官网 SPA 接管，再执行类型检查、全部测试、编译、打包和本地产物校验；`latest.yml` 不合法、文件摘要不匹配或 `.blockmap` 缺失都会终止发布。签名模式额外要求关闭证书自动发现，并确认安装程序状态为 `Valid` 且发布者匹配 `XINGMANG_SIGNING_PUBLISHER`——无签名模式只跳过这一步比对，其余门禁照常执行。

服务器必须把对应版本的 `/xingmang-manager/` 配置为真实静态目录。`0.1.3+` 的 R2 目录位于 `updatesnew.shenfengwl.fun`，旧版本目录仍保留在 `updates.shenfengwl.fun`。若 `latest.yml` 返回官网 HTML，`release:preflight` 会按设计失败；在修复静态路由前不得发布。上传时先上传安装程序和 `.blockmap`，确认完成后最后原子替换 `latest.yml`，避免客户端读到尚未就绪的新版本。部署后执行：

```powershell
npm run update:verify-feed -- --platform=windows
```

该检查会重新下载并核对远端安装程序的大小、SHA-512 和 `.blockmap`。完整的版本、静态服务器和回滚流程见 [发布手册](docs/RELEASING.md)。

构建时可通过 `XINGMANG_UPDATE_URL` 覆盖更新目录。生产地址必须是 HTTPS，且不得内嵌凭据、查询参数或片段。只有设置 `XINGMANG_UPDATE_DEV=1` 时，才允许 loopback HTTP 测试源。

客户端什么时候查、什么时候下、什么时候装，以 [发布手册](docs/RELEASING.md) 第 6 节「客户端更新行为」为准，这里只记最常被问到的几条：

- 打开后查一次（「设置 › 版本更新」的「启动时检查新版本」能关，关掉的只是这一次），运行期间每 3 小时再查一次，跟那个开关无关。
- 「自动下载更新」开着（默认开）时，打开时查到的、定时查到的新版本都在后台下；关着时只提示，用户点「下载更新」才下。Windows 的无签名包 2026-09-25 起也跟这个开关走。
- 下好以后从不当场装。「自动下载更新」开着时，Windows 和 Mac 下好会在屏幕中间跳框问「现在安装 / 稍后再说」（默认「稍后再说」，`update-install-prompt.ts`）；没装的在退出时或下次打开时自动装，装的时候不弹任何窗口的 Mac 在没人用电脑时也会自己装。开关关着时不跳框、打开时不装，退出时问一句。账号不是管理员的 Windows 电脑照样下，但从不自动装。任何时候都能手动点「重启并安装」（版本卡、右下角气泡、侧栏、托盘都有入口）。

开发态可使用仓库内的 `dev-app-update.yml` 测试真实检查与下载链路。准备一个版本号高于当前应用的本地 `release` 目录后运行：

```powershell
npm run update:serve -- --directory release
$env:XINGMANG_UPDATE_DEV = '1'
npm run dev
```

本地服务启动前同样会校验元数据、摘要和 `.blockmap`。开发态默认完全禁用更新；仅设置 `XINGMANG_UPDATE_DEV=1` 后允许检查和下载，且始终禁止安装或重启替换自身。

## 原生配置

当前账号站点决定写入地址，客户端配置请求不能另行覆盖：

| 账号站点 | Codex / Grok / OpenCode 基础地址 | Claude Code / Claude Desktop gateway 基础地址 |
| --- | --- | --- |
| 星芒AI（账号登录） | `https://xm.solov.cc/v1` | `https://xm.solov.cc` |
| 星芒AI（历史账号） | `https://api.solov.cc/v1` | `https://api.solov.cc` |

上表是线路1（CF）的地址；每个站点另有线路2（洛杉矶直连，`xm-direct.solov.cc` / `api-direct.solov.cc`），客户端按设置里的线路选择自动切换，见 `electron/relay-sites.ts`。

WorkBuddy 使用对应站点的 `/v1/chat/completions` 完整地址，默认写入 `~/.workbuddy/models.json`。新文件为数组，兼容保留已有 `models/availableModels` 对象结构；新模型使用 `vendor: "Custom"`。保存前重新检测所选 Key 的模型权限；模型不在授权列表、账号切换或站点变化时拒绝写入。

Codex CLI 与 Codex 桌面端共用 `%USERPROFILE%\.codex` 配置。已有配置保存前会创建时间戳备份，用户可选择只更新 API Key/模型或重置为星芒初始配置。

首页工具行的当前配置能力与验证范围（WorkBuddy 桌面契约于 2026-09-18 纠正，Claude 本地配置于 2026-09-19 更新）：

| 入口 | 已实现 | 验证边界 |
| --- | --- | --- |
| Codex「换用别家模型…」（原非 GPT 模型入口） | 从所选 Key 检测模型，按名称筛选并显式选择，保存至 Codex CLI/桌面端共享配置 | 真实 CLI 0.153.4 向本地 Responses mock 发送非 GPT 模型 ID，流式、错误和应用层取消通过；工具回传成立但命令受本机策略阻断，生产上游未验收 |
| WorkBuddy | 增量更新 `~/.workbuddy/models.json`，新建数组并兼容已有对象，保留已有模型与未知字段，事务备份和替换 | 已安装桌面版 5.5.6 源码确认配置契约；历史 lite-wb 本地 mock 结果不能作为桌面加载验收，修正后的桌面加载与生产推理仍需验证 |
| Claude Desktop | 开启开发模式，保存并激活原生第三方推理 `configLibrary` 配置；备份已有文件，检测系统策略冲突；重启客户端生效 | 本机 Claude 2.2553.1.0 源码和官方文档核实保存契约；隔离文件、服务接线和界面测试通过，真实加载与生产推理尚未验证 |
| OpenCode | 合并全局 JSON/JSONC 配置、选择 SDK、设置默认模型；保留注释、其他模型与配置备份 | 真实 CLI 1.18.31 在本地 mock 上通过两种协议的流式响应和工具回传；未验证星芒生产上游、桌面 UI 或其他版本 |

此前客户端接入完成 468 项定向单测、另 24 项服务集成测试，以及 v2 全 App 浏览器测试 78/78。Claude 本地配置改造的最新验证范围见 [外部客户端配置](docs/EXTERNAL-CLIENT-CONFIG.md)。真实运行时证据（Codex 隔离报告、OpenCode 四场景报告、WorkBuddy 历史 lite 两场景报告及纠正）当时写在本机的 `artifacts/` 目录，没有提交进仓库。配置保存成功不代表生产模型调用已经接通。

此前 WorkBuddy 写入 `.codebuddy/models.json` 是桌面未加载配置的直接原因，原 `vendor: "OpenAI"` 和对象根格式本身并非无效。保存后重新进入 WorkBuddy 模型设置页确认，必要时自行重启客户端；工具不会自动结束会话。源码证据（WorkBuddy 5.5.6 桌面配置契约）同样只在当时的本机 `artifacts/` 里。

Windows 上三个外部桌面客户端各走各的：WorkBuddy 由客户自己去腾讯官网下载（2026-10-13 起），装好回来重新检测；Claude Desktop 和 OpenCode 用系统 winget 的精确包 `Anthropic.Claude`、`SST.OpenCodeDesktop` 一键安装。Claude Desktop 先从星芒自己的存储桶下同一个官方离线安装包（MSIX），没装上再走 winget，winget 没有或没装上时改从官网下离线 MSIX（`claude-desktop-msix-installer.ts`、`external-client-runtime.ts`）；几路都没装上时错误框给「下载离线安装包」和「去 Claude 官网」两个出口（D64，`claude-desktop-install-failure.ts`）。OpenCode 没有 winget 时给官网下载链接；两者支持 x64 与 arm64。macOS 上 Claude Desktop 和 OpenCode 可一键安装（只装核对过 Team ID、签名与公证的官方包，`macos-desktop-app-installer.ts`），WorkBuddy 需先从官网下载并放入 Applications。安装源、签名和本机检测证据当时记在本机 `artifacts/`（没入库）；本轮未实际安装这三个客户端。

使用步骤与配置细节见 [外部客户端配置](docs/EXTERNAL-CLIENT-CONFIG.md)和 [Codex 账号与模型配置](docs/CODEX-ACCOUNT-CONFIG.md)，实施记录见 [进度记录](docs/archive/IMPLEMENTATION-PROGRESS-2026-09-17.md)。

## 启动性能状态

0.2.27 启动专项（基于 `d1ea7f26`，保留前序改动）在同一 Linux 隔离环境用 `npm run compile` 做了前后两次构建。按 `dist/index.html` 直接引用的 module 和 modulepreload 去重，未压缩传输的 JavaScript 从 8 个文件共 1,360,579 字节降至 12 个文件共 1,155,737 字节，CSS 从 247,970 变为 247,969 字节。减少的 204,842 字节只计 JavaScript 体积，无法据此推算启动时间。客服二维码和七枚常用图标仍随首屏加载，插件图标随插件页加载，教程正文供教程页和标题栏全文搜索按需读取。

聊天、业务页和加速页改为首次访问时加载。同条件生产构建首屏 JavaScript 从 832,414 字节降至 668,193 字节，减少 **19.7%**；生产 fixture 验证首屏没有加载三个页面 chunk，导航保活与账号隔离正常，首屏加载报告当时留在本机 `artifacts/`，没入库。

公告、用户协议和隐私政策的 Markdown 排版（react-markdown 一整套）也改成用到时才读（总单 77，R9）：在 main `0b99e0c` 上量，同条件生产构建首屏 JavaScript（入口加预加载）从 1,318,623 字节降至 1,164,921 字节，减少 **11.7%**（gzip 439,555 → 393,063）。Linux 云端沙箱编译版、已登录假账号站、改前改后交替各 12 轮取中位数，从页面开始加载算：冷启动首页出来 403→369ms、`largest-contentful-paint` 380→344ms；热启动首页 397→415ms，在噪声里没看出差别；Windows 慢机没量过。客服二维码库（约 26KB）也试过改成用到时才读，Mac 上开发版开机看见欢迎页慢了 1 秒多，改回首屏：欢迎页首屏就要那张图。

启动链路还将迁移的异步收尾与 Windows 权限探测重叠，并延迟构造未使用账号域的业务实例。窗口创建仍等待权限探测与资源检查，v2 工作台仍等待账号恢复；没有同条件 Electron 冷/热启动的完整前后计时，首屏代码减少不代表整体启动耗时减少相同比例。
