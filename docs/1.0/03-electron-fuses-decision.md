# M0-03 · Electron fuses 决策与签字条件

**两项例外目前均不签字，正式包不得改动这两个开关。** 按冻结规格，1.0 合成包申请 `RunAsNode=ENABLE` 和 `OnlyLoadAppFromAsar=DISABLE`。两项须由 Alex 本人逐项签字批准，Nova 只核对证据。例外不延伸至 `main`、`0.2.28` 回退包或其他版本线。

本单只登记设计、证据要求和退出条件，尚未改动打包配置、CI 或 `AGENTS.md`，也未验证合成包。

依据为 [#2562](https://github.com/xufei5620/xingmang-ai-manager/issues/2562) 和 [冻结规格](https://github.com/xufei5620/xingmang-ai-manager/blob/99b53f10983975ffb56edfb83d27aa95dd511b39/docs/XINGMANG-AI-1.0-SPEC.md) §2.2 第 4 项、§4.3、§8.1 第 3 项。现状取自星芒 `79806382` 与 Orca `1.4.316`（`2c4d6387`）。上游路径相对 Orca 源码根目录。

## 1. 最终包的八项开关

星芒 [打包配置](../../electron-builder.config.cjs) 的 `electronFuses` 写入开关，[校验脚本](../../scripts/electron-fuse-hardening.cjs) 的 `EXPECTED_FUSES` 独立核对二进制。Orca 的 `package.json` 与 `config/electron-builder.config.cjs` 没有对应配置。合成包由星芒接管，唯一主入口仍为 `electron/main.ts`。

| Fuse V1 | 星芒 0.2.27 配置 | 1.0 拟用值 | 约束 |
|---|---|---|---|
| `RunAsNode` | DISABLE | **ENABLE** | 例外 A，仅允许登记的内部 Electron 调用 |
| `EnableCookieEncryption` | ENABLE | ENABLE | 保留 Cookie 加密，升级回退均不得关 |
| `EnableNodeOptionsEnvironmentVariable` | DISABLE | DISABLE | 禁用 Node 环境选项 |
| `EnableNodeCliInspectArguments` | DISABLE | DISABLE | 禁用 Node 调试参数 |
| `EnableEmbeddedAsarIntegrityValidation` | ENABLE | ENABLE | 保留归档完整性校验，另核嵌入摘要 |
| `OnlyLoadAppFromAsar` | ENABLE | **DISABLE** | 例外 B，仍要求 `asar: true` 和唯一应用入口 |
| `LoadBrowserProcessSpecificV8Snapshot` | DISABLE | DISABLE | 不另载浏览器进程快照 |
| `GrantFileProtocolExtraPrivileges` | DISABLE | DISABLE | 不给 `file:` 额外权限 |

**例外 A 的剩余风险。** [RunAsNode](https://www.electronjs.org/docs/latest/tutorial/fuses#runasnode) 作用于整份可执行文件。下述名单约束星芒自己发起的调用。外部程序直接启动该二进制时，开关在应用入口之前就生效，主进程清理环境无法消除这一点。签字须明确接受这段剩余风险。

**例外 B 尚缺对照包结果。** 关闭该位后，[应用入口搜索顺序](https://www.electronjs.org/docs/latest/tutorial/fuses#onlyloadappfromasar)包括 `app.asar`、`app/` 和 `default_app.asar`。上游 `asarUnpack` 给原生模块和辅助脚本提供真实路径，单凭这个清单无法证明需要放宽入口搜索。以同一提交、同一平台做仅此位不同的对照包，验证冷启动、原生模块、守护、CLI、MCP 和本地服务。记录开启时的具体不兼容与关闭后的复验。若开启也可用，提请 Alex 本人复议，优先恢复 ENABLE，不自行改规格。

例外 B 生效期间保留 `assertNoDefaultAppFallback`，补拒绝 `resources/app/`，核对 `app.asar` 的入口和 [Windows / macOS 归档头摘要](https://www.electronjs.org/docs/latest/tutorial/asar-integrity#providing-the-header-hash)。对 `app.asar.unpacked`、额外资源和搬移的运行时另列路径、用途、来源及摘要，核对清单和实际文件。保留安装目录权限与签名校验。出包检查无法保证安装后永远没有其他入口，须单列风险签字。

## 2. 哪些内部启动需要例外 A

| 上游实际路径 | 1.0 最小范围与验证 |
|---|---|
| `src/main/daemon/launch/daemon-launched-child-spawn.ts` 的 `spawnDaemonChildProcess` | 只给以 Electron 派生的固定守护入口设置变量。Windows 同测安装目录与 `daemon-host-relocation.ts` 搬移副本，核对副本身份和入口。未登录时守护进程数为 0，登录后验证启动、PTY 和会话重连。 |
| `native/windows-cli-launcher/src/main.rs`、`resources/darwin/bin/orca`、`src/main/startup/cli-launch/cli-launch-redirect.ts` | 只给 Electron 执行随包 `out/cli/index.js` 的分支设置。覆盖重定向、参数传递、退出码和返回桌面。独立运行时分支不带该变量。 |
| `src/cli/mcp/mcp-command-launch.ts` 的 `prepareMcpCommandLaunch` | `mcp connect` 可复用上行内部 CLI。外部 MCP 服务必须无该变量。上游先清继承值再合并 `server.env`，还须验证合并完的最终环境。 |
| `src/cli/runtime/serve/startup/serve-orcad-launch.ts` 的 `resolveLocalServeRuntime` | 仅 Electron 执行 `orcad-local-serve-selection-entry.js` 的选择探针需要此位。验证探针、选中服务与重启交接，独立 Node 和编译后的服务进程不继承。 |

以上是候选用途，不能按目录整批放行。接入方须逐一核对 `src/shared/runtime/install-sibling-require.ts` 的 `nodeModeEnv` 调用点、隐式 `fork`、插件宿主、会话扫描、文件监听、语音、浏览器原生消息监督进程、SSH 辅助脚本和平台启动器。每个保留项登记调用者、平台、可执行文件、固定入口、参数约束、权限、下游与测试。无法固定入口、会执行用户脚本或跨权限的调用不得借用豁免，改用隔离运行时。开发和测试用例不计入发布名单。

## 3. 变量在哪一步清理，怎样证明

**默认删除，内部调用逐次授权。** 先复制环境，合并调用方覆盖、终端配置及平台补充后，在实际派生前按键名忽略大小写删除所有 `ELECTRON_RUN_AS_NODE`。只有普通权限、身份和入口均匹配登记项的内部 Electron 调用，才可在本次子进程的独立环境中写回固定值 `1`。禁止修改全局环境、接受渲染层指定解释器或脚本、让子进程把例外传给下一跳。不能保证清理的启动路径拒绝执行。

| 边界 | 已有依据 | 待补的验收 |
|---|---|---|
| Windows 提权、降权、管理员重启、安装/卸载、更新和回退 | [command-runner.ts](../../electron/command-runner.ts) 的 `trustedCommandEnvironment` 已按小写拦截 `electron_` 前缀。[更新交接](../../electron/bootstrap/updates.ts) 给首跳传入可信环境，[安装脚本](../../build/update-handoff/verified-install.ps1) 再清理安装器环境。 | 保留 I1、I2、I14、`trustedOnly: true` 和固定系统程序绝对路径。逐跳检查 PowerShell、UAC 前后、安装器、重启目标及 Explorer。覆盖 Orca 的 `app:restartAsAdministrator`，禁止携带 Node 模式跨越权限边界或在高权限下重新加回。 |
| 同用户及其他外部程序 | `commandEnvironment` 主要整理 PATH，不能证明变量已清理。上游 `createDaemonPtyEnvironment` 有局部删除逻辑。 | 检查 CLI、PTY/shell、Git、包管理器、MCP、插件外调、自动化、SSH/WSL、浏览器原生宿主、外部桌面程序、独立 Node、原生助手和系统打开器。覆盖内部守护或监督进程再派生的孙进程。保留用户 PATH、`TERM`、`COLORTERM` 等正常设置。 |
| 星芒现有辅助进程 | `electron/acceleration-development-host.ts` 的开发分支用 `fork`，打包分支显式删除该变量后启动 Electron。 | 1.0 移除加速 worker，按 08 仅保留安静恢复。覆盖恢复助手的环境净化，禁止由开发分支推导发布豁免。 |

引入 Orca 后，须按第 2 节逐项核对内部调用名单，列清每个内部入口、每条跨权限及外部调用和对应的正反测试，再将例外 A 提交 Alex 本人审批。签字时须明确接受第 1 节的剩余风险。发布验收时，CI 应把以下三类证据关联到同一提交和产物摘要。自动化只用本机假服务，真开前遵守 T15。

1. **登记与静态检查。** 同扫星芒、Orca 源码及最终产物中的直接赋值、环境构造器、`fork`、`@orca/process-host`、原生与脚本启动器。新增未登记调用、无显式净化的外部派生、名单与产物不符均失败。
2. **调用级测试。** 保留 `electron/command-runner.test.ts`、`windows-elevation.test.ts`、`acceleration-development-host.test.ts`、`linux-deb-update.test.ts` 和上游 `src/cli/mcp/mcp-command-launch.test.ts` 的覆盖。分别从父环境、调用参数、末次覆盖传入大小写混合及重名键，捕获最终启动参数。外部、越权、错误入口一律无该键或拒绝启动，内部正例仅一项且值为 `1`，父环境不变。加入随机大小写与故意漏清一跳的失败用例。
3. **成品行为测试。** 在隔离机器用无敏感数据的探针记录进程角色、权限和变量是否存在，覆盖上述正反例及孙进程。另验用户取消提权、安装后重启、更新失败回退和退出清理。不得输出整个环境或真实凭据。模拟派生通过不能替代真实权限切换的记录。

## 4. 各平台如何验包

签名前写入开关，出包后只读核验。保留 `readFuseWires` 和 `assertElectronFuseHardening` 对每条 V1 记录的检查。找不到记录、截断、版本不支持、少于八项或任一项不符均阻断。沿用 `scripts/update-release-utils.test.cjs`、`verify-packaged-hardening.test.cjs` 与 `verify-macos-free-artifacts.test.cjs`，为两种版本线分别固定预期。逐位翻转、第二条记录不一致、应用入口缺失或多出回落入口的样本都应失败。

| 成品 | 现有入口及 1.0 补验 |
|---|---|
| Windows x64，`xm` / `api` | [verify-packaged-hardening.cjs](../../scripts/verify-packaged-hardening.cjs) 读 `win-unpacked` 中的 `星芒AI管理工具.exe`。补核 NSIS 安装后的主程序与搬移的 Electron 副本，按站对账。保留更新交接脚本逐字节核对、普通用户 CLI 与绝对 PowerShell 路径检查。 |
| macOS x64 / arm64，`xm` / `api` | [verify-macos-free-artifacts.cjs](../../scripts/verify-macos-free-artifacts.cjs) 对 ZIP、DMG 分别读取 `Electron Framework.framework/Versions` 唯一真实版本目录里的 `Electron Framework`，保留架构、签名、权限和文件身份检查。13.4 实测桌面派生与重连，13.5+ 实测 `buildMacDaemonLaunchJob` 为随包 Node 清除该变量，已有 launchd 守护分阶段交接失败时拒绝降级。13.4 不达标按规格 §2.3 暂缓放量或正式调整下限。 |
| Linux x64 / arm64，仅 `xm`，已发布双架构 deb | [run-linux-release-package.cjs](../../scripts/run-linux-release-package.cjs) 对各架构解包目录的 `xingmang-ai-manager` 运行同一校验，补核 deb 内容。[0.2.27 发布记录](https://github.com/xufei5620/xingmang-ai-manager/releases/tag/v0.2.27) 已列出 `amd64`、`arm64` 两份 deb。1.0 与 Windows、macOS 同批发布，两个架构均须验收，Linux 实测环境后期再定。[归档完整性支持范围](https://www.electronjs.org/docs/latest/tutorial/asar-integrity#version-support)仅列 Windows 与 macOS，Linux 上读到开关值不能证明运行时校验生效。 |

随包更新说明、模型及运行库、第三方许可、分站与更新验签门禁一并保留。每份记录注明站点、系统、架构、包型、提交、摘要、八项实读值和行为测试结果。未跑的平台标待验。

## 5. 拟登记到 AGENTS.md I4 的条文

> 星芒核心域（`electron/`、凭据、画布、支付、开票、提权与更新桥）继续执行 I1–I15，保留现有 `canvas-host:*`、`xingmang-platform:*` 各自的发送方限制。Orca 工作台只有逐条登记的本窗口常规编辑 IPC 可由工作台专用注册器接管。例外仅涉及注册方式，不豁免发送方校验、I5 入参校验或 I13 脱敏。登记项须列通道全名、所属视图、主框架、来源、参数与返回值、权限、脱敏日志、销毁时注销和拒绝用例。未列通道不得套用，禁止按前缀放行。
>
> 首批候选只考虑本窗口 `ui:performNativeSelectionAction` 的复制与全选，以及 `window:isMaximized` 的布尔查询。仅允许绑定的工作台主框架，拒绝子框架、其他窗口、画布、终端、外部网页及过期发送方。画布与终端各自独立桥接，不共享工作台通道。文件写入、外链、执行命令、系统权限、账号、支付、更新与凭据均不适用本例外。

以上为草案。M1 接入前须提交实际通道名单、契约与 preload 对照、越界拒绝测试和正式 I4 登记。另将规格 §4.3 六条底线逐项纳入验收。

1. 清除 `src/main/automations/dispatch/precheck-runner.ts` 等处的 `shell: true` 和危险 `COMSPEC` 拼接，用明确程序与参数数组。源码、成品均过检查。
2. `fs:writeFile`、`shell:openUrl`、`app:restartAsAdministrator` 须经可信处理器校验发送方和参数，分别限制授权路径、完整 URL 白名单、固定提权目标与用户授权。逐项验证拒绝无权限请求。
3. 主窗严格 CSP、沙箱与上下文隔离，禁用 Node 集成。验证实际响应策略和最小 preload 能力。
4. 主窗、`xingmang-canvas://` 独立 `WebContentsView`、内嵌终端物理隔离。交叉调用均拒绝，画布中 `window.xingmang` 为 `undefined`。
5. 默认不连接上游云。覆盖启动、工作台、连接器、推送与分享，隔离环境连续观察 5 分钟，上游云请求为 0。
6. 按规格移除上游更新源，更新器只认星芒 Ed25519 文件项签名。依据 [Nova 的裁定](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7938201792)分平台验收。
   - Windows 自 `0.2.27` 起、Mac 自 1.0 起，客户端验证 Ed25519 文件项签名时只采信本站 `xingmangSiteSignature` v2。1.0 的 `shouldVerifyUpdateSignature` 对 `darwin` 必须返回 `true`。Mac 验签通过后才能把更新交给 Squirrel.Mac，保留其原生指定要求校验作为第二层。
   - Windows 保留文件项 v1 + v2 双签，发布前验两签。自 1.0 起，`publish-release` 对合并后的 `latest-mac.yml` 中每个 `files[]` 项也须做 v1 + v2 双签，发布前逐项验两签。`minimumSystemVersion` 仍不纳入签名载荷。
   - Linux x64、arm64 仅发星芒站（`xm`）。自 `0.2.27` 起，客户端只采信本站 `xingmangSiteSignature` v2。发布前对 `latest-linux.yml`、`latest-linux-arm64.yml` 的每个 `files[]` 项做 v1 + v2 双签并逐项验两签，缺签或站点不符都拒绝发布。
   - `0.2.27` 和 `0.2.28` 的 Mac 客户端只做原生验签，基线清单没有 Mac 文件项签名，不能据此判定 1.0 验收通过。`0.2.28` 回退档案须预先双签并冻结，供 1.0 客户端回退时验签。

## 6. 签字、复核与退出

| 阶段与负责方 | 交付或决定 | 状态 |
|---|---|---|
| M0 · W 与打包维护者 | 分开记录 A 的用途、权限边界、测试清单与剩余风险，B 的对照结果与补偿措施。Nova 只核对证据。两项分别交 Alex 本人审批，记录签字人和结论，附范围、版本、日期和证据链接。 | A 暂不签，待引入 Orca 后核对内部调用名单。B 暂不签，缺第 1 节要求的独立对照包结果。 |
| M0/M1 · 主进程与工作台维护者 | 落地派生名单、CI、正式 I4 登记和六条底线。Windows、macOS 验收人按站提交成品与真机记录。Linux 验收人提交 `xm` 的 x64、arm64 两套成品与真机记录，测试环境后期再定。Nova 核对后交发布负责人。 | 待实施、待验收 |
| 每次 1.0 发版前 · 发布负责人 | 复核证据与本次包一致。新增用途、变更运行时或扩大权限须重审。缺签、缺证据或任一必测失败均不得放量。 | 待执行 |

**关闭路线。** 工作台维护者先把随应用退出的内部任务迁至 `utilityProcess`，把需跨重启存活的守护、独立 CLI 和本地服务迁至固定版本且校验过的精简 Node，解决 macOS 13.4 兼容、原生模块 ABI、IPC、退出与升级交接。随后清除启动器、脚本及隐式 `fork` 对 Electron Node 模式的依赖。用关闭 A 的候选包按新预期复跑第 2–4 节，确认无依赖后，由打包维护者同步将写入值和独立预期改回 DISABLE，删除豁免名单并保留防回归测试。B 可独立提前恢复 ENABLE。两项均在离开 1.0 版本线前复审，不自动续期。
