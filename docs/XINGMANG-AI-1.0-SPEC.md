# 星芒 AI 1.0 商用融合规格确认书（终稿）

> **状态声明**：本规格书由前期多视角源码审计与访谈形成，经 **第 1–5 轮多 AI（Codex Windows / Codex 云端 / Claude-win / Gemini）跨 PR 对抗审查**逐行对照本地真实源码勘误，并已获 **产品负责人（yoyo）完成全部关键取舍最终拍板**，作为 **星芒 AI 1.0** 的唯一最终收敛规格基线。
> **当前动作边界**：本文档仅用于方案收敛与终版多 AI 复核签字，**暂不执行**代码融合、依赖修改、工作区清理或发布流程变更。文中严格区分：**（A）用户已确认与最终拍板的业务决策（含原待决 3 项定案）**、**（B）AI 工程架构推荐提案（M0 可按实测微调，非产品锁死）**。
> **与前期方案的关系**：PR `#2559`（早期对接草案）与 `#2561`（`2c8a6cf8` 可运行原型与行为对照基线）均已四方一致收口为对照/基线参考，不按现状交付；正式工程与验收口径统一收口于本文件（`#2560`）。

---

## 1. 核心业务与产品决策总表（全部业务取舍已定案）

| 序号 | 决策域 | 口径与状态 | 关键约束与配套要求 |
| :---: | :--- | :--- | :--- |
| 1 | **品牌与版本号** | 对外品牌名 **「星芒 AI」**，大版本号 **`1.0.0`**（`origin/main` 现役为 `0.2.27`，暂无 `v0.2.28` tag；`1.0` 放量前将在 `main` 备妥改造后的 `0.2.28` 正式回退包） | 安装包底层身份四件套（见 §2.1）锁死不变，确保从现役 **`0.2.27`**（及已验证过渡/回退包 `0.2.28`）原地覆盖升级不掉登录、不双份安装；品牌视觉列为独立优化项（M1 前单出视觉稿） |
| 2 | **升级方式与双站策略** | **支持现役 `0.2.27` 原地直跳大升级，同时备妥改造版 `0.2.28` 作正式无损回退包**；维持 `xm` / `api` **分站双安装包**，双站 **100% 业务功能平权** | 保留 `XINGMANG_PACKAGE_SITE=xm\|api` 6 处隔离切口；严禁跨站 UI/文案暴露；后端未放通的能力按能力交集动态亮灯（见 §5.3）；所有 L0/L1/L2 回退清单与直链唯一指向已验证的 `0.2.28` |
| 3 | **产品定位与应用** | 星芒 AI 1.0 从一键安装配置工具转为 **agent 软件**。星芒主界面内有 **Orca、无限画布、一键安装配置、群聊（暂名）** 四个应用，共用一个主程序，登录一次即可使用 | Orca 让客户打开各家 AI 自己的界面或命令行，保留本地工作台能力，切断上游云依赖（§4.2）。主会话在 Orca 项目内默认可以给不同厂商的 AI 派任务，子会话做完后交回结果。首页不展示这项功能，也不单设入口。一键安装配置是核心能力，保留常驻入口，不占最显眼的位置。具体布局以 Alex 选定的界面为准 |
| 4 | **无限画布应用** | **移除旧 `canvas-v2`**（含全套连带 IPC/脚本/CI 清理），引入 **`basketikun/infinite-canvas` `v1.1.0`**，各项创作功能在应用内组织（§6.1） | 以独立隔离 `WebContentsView` 承载，严守 I15 零 Key 红线，**严禁将 IC 用户可编辑 `new Function` 模型脚本搬进主进程**；清掉 12 家竞品赞助商、`apps/web` 埋点、7 个提示词源与上游标志 |
| 5 | **Claude Agent SDK** | **按 Anthropic 商业条款合规接入 `@anthropic-ai/claude-agent-sdk`（不将 SDK 源码复制入仓）** | 保留平台依赖裁剪（精简体积），契约明确区分「上游仓库商业条款 / 随包分发许可与第三方 LGPL 依赖隔离 / 本地 CLI `stream-json` 认证 / 中转代结算」四项，修复接缝坑（§5.2），并加“剥离该 SDK 后 Codex/工作台/画布独立可构建运行”证明 |
| 6 | **Windows/Mac 电脑操控** | **已拍板纳入 V1.0 首版交付**（证书采购暂缓，实测后拍板） | Windows 严禁动态编译/PPID 伪造木马特征；采用无网络栈、UI Automation 优先、固定哈希独立可执行体与杀软申诉白名单（见 §7.1；Linux 已定仅做内嵌浏览器内操控、桌面操控开关关闭并写明原因，见 §7.5） |
| 7 | **本地离线语音** | **已拍板纳入 V1.0 首版交付**（`transcribe-cpp` + `koffi`，COS 私有桶/`desktop-bucket-ticket` 为主、R2 兜底） | 见 §7.2，含修复 `model-manager.ts` `.part` 清空与 `silero-vad` 镜像 |
| 8 | **远端连接与手机端** | **飞书 + 微信遥控已拍板纳入 V1.0 首版交付；独立手机端及局域网 App 扫码配对明确排入 V1.2** | `mobile/` 客户端（含局域网 RPC 配对码与协议兼容检查）随 V1.2 独立移动端交付与整包验收，V1.0 不承诺手机扫码端入口（见 §7.3、§8.5）；飞书能力二选一去重 |
| 9 | **老数据衔接** | **不删除、不做自动迁移**；只读历史预览 + 用户显式另存副本；**付费在途恢复收件箱**（含跨版本回退与满容防丢约束） | 禁止调用改写旧库的 `open()` / `AiVideoTaskStore.read()` / `forgetLegacyHistory()`；对 `0.2.27` 遗留暂存图（`ai-unsaved-images/`）与在途视频设 `(siteId, userId)` 隔离收件箱（§2.4） |
| 10 | **仓库与演进模式** | **留在原 PUBLIC 仓 `xufei5620/xingmang-ai-manager`**（根 `LICENSE` 为星芒专有软件；`vendor/` 划区保留 MIT `LICENSE`/`NOTICE`；`main` 维护现有线上线，新分支开发 `1.0.0`） | 前期里程碑 `vendor-in-repo` 挑拣同步 → 后期按需自研；严查 `heic-to` (LGPL-3.0) 等第三方许可证隔离；商业配方外置防 1 小时换皮（见 §3） |
| 11 | **账号冷启动与防呆** | 强登录门禁 → 零等待进主界面 → CLI 按需国内镜像安装；对话由工具保存在自己的目录，外部配置须显式授权接入且可撤销；**4 态「余额使用确认」卡** | 明确 L1/L2/L3 外部 CLI 边界与防换根/防抹后改撤销（§5.1）；确认卡严禁“未查清即标未扣费”，NEW/SUB 双站精准核账（§7.3） |
| 12 | **灰度与放量安全阀** | **3~5 天内部测试通道（含 5~10 位真实非技术客户盲测）** → 主通道走 `service-status.json` 阶梯放量；配套安全降级、双签兼容 `0.2.27` 与 1 分钟远程熔断 | `service-status` 原样保留 `v1` 签名兼容 `0.2.27`，新增 `v2` 开关签名（§8.4） |
| 13 | **目标平台与 Linux 桌面版** | **Alex 于 2026-12-24 调整发版顺序，取代 12-23 的决定。Windows 和 Mac 先发，Linux 版验收通过后单独发。** 1.0 保留 Linux 桌面版（仅星芒站 `xm` 的 `.deb`，`x64` + `arm64`）。 | 测试环境「后期再定」。受限功能按 2026-12-23 的决定处理（见 §7.5）。Linux 可单独停推与回退，不影响 Windows 和 Mac（见 §2.5、§3.3、§8.4）。 |

### B. 产品负责人（yoyo）最终拍板定案的 3 项关键取舍（已全部闭环）
1. **V1.0 上线范围与工期预期 → 定案：坚持全量一次进 V1.0**：完整交付 Orca 工作台 + 星芒双站账号/CLI/用量/充值 + 新无限画布（单段生图/改图/视频生成与保存/电商双槽/云端能力表/纯数据场景模板/本地 ONNX 4x/画布 MCP）+ Windows/Mac 电脑操控 `xm-cu-agent.exe` + COS/R2 离线语音 + 飞书/微信遥控 + 三合一脱敏诊断包 + 历史保险箱与在途恢复收件箱 + 原地升级回退 + 双层安全清债；产品负责人明确接受 **3~4 个月** 完整研发与安全加固周期（仅多段离线合片器 `xingmang-compose.exe` 与正式代码签名公证排入 V1.1，独立手机端与局域网扫码配对排入 V1.2）。
2. **星芒主界面与四个应用**。按 [Alex 12 月 23 日确认的定位](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7996350498) 和 [12 月 24 日新增的群聊要求](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008095881)，客户从星芒主界面进入 Orca、无限画布、一键安装配置或群聊（暂名）。打开 AI 时，星芒按需完成安装和配置，客户也可以随时自行管理。四个应用共用当前账号和站点，具体布局以 Alex 选定的界面为准。
3. **`0.2.28` 过渡与正式回退包 → 定案：备妥并验证改造后的 `0.2.28` 作为正式无损回退包**：明确拆分两件事——① **`1.0.0` 放量前必须在 `main` 构建、真机演练并托管改造后的 `0.2.28` 正式回退包**（合入覆盖全路径无上限的 `v1` 交付记录识别与按最终产品下限匹配的 macOS 系统版本检测告知，默认 `13.4` 并以 L72 为准），所有 L0/L1/L2 回退直链与应急清单唯一指向 `0.2.28`，并同步按本次预期撤回坏版本与清单摘要精确恢复已切换清单，消除未切平台停在 `0.2.27` 导致 `rollback-release` 阻断或重跑误撤 `1.0.1` 等修补版问题；② 放量前可视需要向在线老客轻量推送 `0.2.28`，但不开启会击穿放量的 `minimumVersion` 强制过桥，允许离线老客从 `0.2.27` 直跳 `1.0.0` 并共享同一套 `0.2.28` 无损回退基线。
4. **目标平台与发版顺序（Alex 2026-12-24 改定，取代 12-23 的顺序）**。1.0 仍覆盖 Windows、macOS 和 Linux。Windows 和 Mac 先发，Linux 验收通过后单独发布当时最新的 1.0 版本，无需补发第一批的版本号。Linux 仅向星芒站 `xm` 提供 `x64` 与 `arm64` 的 `.deb`，测试环境后定，受限功能按 §7.5 执行。各项改动照常实现 Linux 分支，Linux CI 与其他平台一起跑。

### C. AI 工程架构推荐提案（工程实施基线，M0 可按实测微调）
- 以下具体技术选型由 AI 团队协同提出并经 5 轮对抗核验校准，**不属于写死的商业决策**，随 M0 验证与成本收益可平滑调整：三区物理目录（`electron/` + `vendor/` + `xingmang/`）及补丁预算门禁、`bundled-catalog/`、`Loopback Credential Broker`、历史保险箱视觉形态、`xm-cu-agent.exe` sidecar 协议、10 份 DoR 文档清单、以及两套工具链分层共存。

---

## 2. 身份锁死与 `0.2.27` / `0.2.28` 原地覆盖升级规范

### 2.1 必须锁死的跨版本身份锚点（P0 铁律）
老客户端的数据存储目录、`safeStorage`（DPAPI / Keychain）密钥、注册表升级入口全部绑定以下锚点，**`1.0.0` 严禁变更**：

- `package.json.name`：固定 **`"xingmang-ai-manager"`**（决定 `userData` 目录与 macOS 钥匙串条目名 `xingmang-ai-manager Safe Storage`）。
- `appId`：固定 **`"com.xingmang.ai.manager"`**（与 Windows `windowsAppUserModelId`、`electron/login-launch.ts` 保持同一真源，确保 Toast 通知与任务栏图标一致）。
- **`productName` 与 `exe` 名锁定**：保持 `productName`（星芒AI管理工具）与可执行文件名不变，确保 `$INSTDIR`、开始菜单快捷方式与 Windows 通知入口连续一致。
- **Windows `userData` 目录名**：保持纯 ASCII 路径（`%APPDATA%\xingmang-ai-manager`），规避非 ASCII 路径对原生语音/守护进程模块的兼容风险（Orca `speech/model-cache-path.ts:29,59` 默认以 `%PROGRAMDATA%\Orca\speech-models` 优先、路径不可用时才按候选顺序回退）。
- **直接替换正式态身份常量（纠正 `dev-instance-identity.ts` 描述）**：源码 `dev-instance-identity.ts:5-6, 16-68` 已限定只在 `identity.isDev` 时应用开发后缀，`!isDev` 生产态本就固定返回常量 `BASE_APP_NAME = 'Orca'` 与 `BASE_APP_USER_MODEL_ID = 'com.stablyai.orca'`；因此正式融合必须**直接更改这两项常量**（展示名改为「星芒 AI」，`BASE_APP_USER_MODEL_ID` 锁死为 `com.xingmang.ai.manager`），并在构建与测试门禁验证未残留 `com.stablyai.orca` 或 `cc.solov.xingmang.workbench`。
- **`userData` 目录共存红线**：经源码逐项核对，`0.2.27` 顶层目录与 Orca 顶层目录（`orca-data.json`、`orca-profile-index.json`、`profiles/`、`ai-vault/` 等）**0 命名冲突**。Orca 本地运行数据必须收拢至星芒 `userData/orca/` 下，严禁读写系统上原版 Orca 的 `~/.orca`。

### 2.2 Windows 原地覆盖升级硬约束
1. **安装作用域锁死 `perMachine: true`**：沿用 `0.2.27` 的 `oneClick: false`、`perMachine: true`、`allowToChangeInstallationDirectory: true`（装在 `HKLM` / `Program Files`），防止 `0.2.27` 提权自动更新时把新版装进管理员账号自己的 `%LOCALAPPDATA%` 造成桌面“双份软件”。
2. **合并安全 NSIS 逻辑（`installer.nsh` + `orca-installer-hooks.nsh`）**：
   - 完整保留 `0.2.27` 的 `XINGMANG_INSTALL_DIRECTORY_SDDL`（自选安装目录锁属主防提权）与 `Format=2` 清单式升级卸载（`afterPack` 继续生成 `XINGMANG_PACKAGE_ENTRIES`，绝不 `RMDir /r $INSTDIR`）。
   - **进程查杀收口（修正双方安装器既有 `taskkill`）**：如实指出**本仓 `build/installer.nsh:416` 与 Orca `config/nsis/orca-installer-hooks.nsh:157-246`（`customUnInstall`）当前均仍存在 `taskkill /F /IM`**（Orca 还带 `RMDir /r "$LOCALAPPDATA\Orca\daemon-host"` 与 `orca-terminal-daemon.exe` 查杀），升级脚本仅是 `customCheckAppRunning` 按路径检查。1.0 合并 NSIS 安装/卸载脚本时必须**统一按 `$INSTDIR` 路径前缀精确匹配关闭星芒自身主进程与托管守护进程**，彻底剔除无路径前缀的 `taskkill /F /IM` 及脱离用户确认删除外部原版 Orca 的 `RMDir` 风险。
   - 修正 Orca 安装钩子中 `SetShellVarContext current` 在 UAC 提权时指向管理员目录的 Bug（安装锁收归 `ProgramData` 并做 SDDL 保护）。
   - 剔除 Orca 不兼容星芒路径的 `windows-update-install-directory.ts`（拒含空格路径）与 `windows-bridge-onehop`。
3. **Ed25519 v1+v2 双签与提权更新交接**：
   - 更新清单必须保留 `0.2.27` 验签所需的 **v1/v2 分站 Ed25519 签名**（`xingmangSignature` / `xingmangSiteSignature`），`1.0.0` 自身更新器在无 Authenticode 证书期间必须完整移植 `verified-install.ps1` 与 `windows-update-handoff.ts`。
   - **双站 6 切口复用**：保持 `resolvePackageSite()` fail-closed 校验、`extraMetadata.xingmangPackageSite`、`generic` 分站更新源、Ed25519 分站签名、账号域锁死，以及 `verify-package-site.cjs` / `publish-guard.cjs --other-site` 双门禁；**彻底移除 Orca 原生 GitHub Release Feed**。
4. **Electron Fuse 加固与校验脚本接管（纠正 `Orca` 无 `@electron/fuses` 描述）**：
   - **源码事实**：Orca 上游本身未配置 `@electron/fuses` 与 `electronFuses`（`orca/package.json` 含 0 处 fuses 配置），`RunAsNode` 处于 Electron 默认开启态，同时守护进程、CLI 重定向、`mcp connect`、`orcad-local-serve` 等强依赖 `ELECTRON_RUN_AS_NODE=1`（伴随 50+ `asarUnpack` 项）。
   - **1.0 处理方案**：由星芒既有的 fuse 加固与校验脚本（`electron-fuse-hardening.cjs` / `verify-packaged-hardening.cjs`）接管最终合成包——V1.0 阶段有记录地保持 `RunAsNode=ENABLE`、`onlyLoadAppFromAsar=false` 为受控豁免，同时**死守**：`EnableNodeOptionsEnvironmentVariable=DISABLE`、`EnableNodeCliInspectArguments=DISABLE`、`grantFileProtocolExtraPrivileges=false`、`enableCookieEncryption=true`；由 CI 门禁死守“任何提权边界/外部子进程均剥离 `ELECTRON_RUN_AS_NODE`（守住 `AGENTS.md` I2）”。长期可在将守护进程迁往独立 `utilityProcess` 或精简 pinned Node 后关闭 `RunAsNode`。

### 2.3 macOS 权限修复、三层系统下限与未来证书切换策略
1. **立即修复 `SIGABRT` 与 11 项 entitlements 冲突**：`0.2.27` 曾把 `NSMicrophoneUsageDescription` 等设成 `null` 删除，而 Orca Mac 配置带 11 项 entitlements（蓝牙/摄像头/麦克风/USB/通讯录/日历/定位等）。1.0 必须按真实能力裁剪多余高敏 entitlements，恢复并保留用到的中文描述（`NSMicrophoneUsageDescription` 等）及仅在未授权语音时移除未用描述与蓝牙 `CBCentralManager` 触发风险的同步校验，更新 `verify-macos-free-artifacts.cjs`（按主包 / 嵌套 `.app` / 原生助手拆分子白名单）。
2. **嵌套二进制、TCC 归属与启动零骚扰**：对 3 个嵌套 `.app`（`Computer Use`、`Menu Bar`、`Agents/Terminal Host`）、5 个 `Contents/MacOS/` 下辅助二进制以及 `koffi`/`transcribe-cpp` 全套 `.dylib` 按依赖拓扑由内向外递归签名；替换硬编码的 Team ID 与 `com.stablyai.orca.*`，保证 TCC 归属统一绑定星芒单一身份；应用启动阶段 **0 权限弹窗**，仅在用户主动触发语音或电脑操控时先弹白话预告卡再唤起系统授权。
3. **自签与未来切 Developer ID 的衔接预案**：
   - 在暂缓购买 Apple Developer ID（99 美元/年）期间，沿用现役免费自签证书可保证 Mac 老客原地静默覆盖升级（清晰告知自签期间版本更新会重置辅助功能/录屏 TCC 授权，并提供“一键直达系统设置”恢复向导）。
   - **未来采购 Apple Developer ID 时**：因 Squirrel.Mac Designated Requirement 钉死叶证书 SHA-1 与 Bundle ID 变更会重置 TCC 授权，切换前必须先用旧自签发一版极轻过渡引导版，引导老 Mac 用户手工下载拖入一次公证 DMG 覆写（完整保留 `realm-account-vault.ts` Keychain 拒权探针保护，误点拒绝绝不清空凭据库）。
   - **macOS 系统版本三层基线（`13.0–13.3` vs `13.4` vs `13.5+`——拆清架构下限、更新拦截与告知机制）**：
     - **架构下限与守护路径**：`0.2.27` 支持 `13.0+`；Orca 默认目标为主包最低系统 **`13.4`**（`config/electron-builder.config.cjs:964`），随包 Node / 终端助手下限 **`13.5`**（`src/shared/node-runtime/node-runtime-pin.ts:148`，由 `config/scripts/macos/terminal-host-bundle/macos-terminal-host-bundle.cjs` 通过 `otool` 校验 minos，**严禁无实测依据照搬助手 `13.5` 或将其下调**）。`13.4.x` 由 `macos-daemon-launchd.ts:102-106` 返回 `{ kind: 'fallback', reason: 'os-too-old' }` 走桌面进程派生守护路径（`macos-daemon-fork-reason.ts:21-26` 对 `os-too-old`/`not-eligible` 返回 `false`，属正常路径不触发拒绝降级）；`13.5+` 在已有 launchd 守护进程分阶段交接失败（`exited-before-ready`/`bootstrap-refused`）时由 `daemon-out-of-process-launcher.ts:144-155` 执行拒绝降级分支。
     - **`13.0–13.3`「更新拦截」执行机制（仅作在线检查体验闸，非签名安全闸）**：`0.2.27` 锁定 `electron-updater@6.8.9`（`AppUpdater.js:348-379`）在 `isUpdateAvailable` 先过 `checkIfUpdateSupported` 再过放量，使用 `semver.lt(os.release(), updateInfo.minimumSystemVersion)` 按 **Darwin 内核版本**比较（若填两位 `"13.4"` 会抛错被 catch 吞掉仍判可用；填 `"13.4.0"` 因 `22.4.0 >= 13.4.0` 仍判可用；写入 `"22.5.0"` 时模拟内核 `22.5.0` 可放行、低于 `22.5.0` 如 `22.4.0` 拦截，写入 `"22.6.0"` 才会拦截 `22.5.0`，正式阈值以双架构真机 13.3/13.4/13.5 内核映射实测锁定）；且 `app-builder-lib@26.15.3` 不会自动写入该字段。因此发布管线须**向双站 `latest-mac.yml` 显式注入 Darwin 内核版 `minimumSystemVersion`**，并在 `scripts/merge-macos-free-artifacts.cjs:98-100` 合并 arm64/x64 时**断言两架构字段一致**（不一致拒绝合并）。明确声明该字段不在 `scripts/update-manifest-signature.cjs:24-26` Ed25519 签名范围内，仅挡在线自动/手动检查不下载坏包；已拷贝至离线旧机的独立 `.dmg` 不经过更新清单下载流程，最终拦截与启动提示由 macOS LaunchServices 按 `LSMinimumSystemVersion` 执行。
     - **`13.0–13.3`「限制告知」真实限制与双路径方案**：核实未改造 `0.2.27` 收到 `update-not-available` 后会置空 `availableVersion`（`updater.ts:1301-1311,1806-1809`），导致 `release-notes.ts:62-71` 优先渲染随包 58 条说明而遮住远端 `releaseNotesText`、`VersionCard.tsx:53-60` 显示「已经是最新版本」；且 `service-status.ts:282,503,531-549,598-612` 的 `knownIssues` 仅按应用版本与 `mac/x64/arm64` 筛选（无法区分 `13.3`/`13.4`，填 `mac-13.3` 或带 URL 整条丢弃），`KnownIssueNotice.tsx:31-42,77` 固定展示「已知问题，正在修复」并追加「此问题与本机无关，修复后提示将自动消失。」且在首页已有专属提示时让位。因此采用双路径兜底：① 已备妥的 **`0.2.28`** 内置按最终产品下限匹配的 macOS 版本判断，低于下限时明确拒绝下载并给出中文说明提示留用 `0.2.28`；② 对错过 `0.2.28` 推送而留在 `0.2.27` 的旧 Mac，由 `latest-mac.yml` Darwin 内核版本阻断在线下载，并由官网下载页、镜像说明与客服公告提供系统要求、旧版留用与回退指引（若辅以 `knownIssues`，须以带齐随包 58 条说明的 `0.2.27` 首页实际渲染全文验收，绝不向高于产品下限的兼容用户误报不支持）。
     - **三组验收边界与 `13.4` 实测不达标联动闭环**：① `13.0–13.3` 分两路各自验收：在线自动/手动检查（含 `0.2.28` 与错过过渡期的 `0.2.27`）不下载不兼容包、原应用正常启动且不兼容用户可获知原因/留用路径；独立离线手装 `.dmg`（不以“未下载”作通过条件）单测安装前在下载页/镜像说明/包元信息可见最低系统要求、旧版留用指引及误覆盖后可用 `0.2.28` 无损回退恢复；② `13.4` 实测 `os-too-old` 桌面派生守护正常启动与恢复会话——**若 `13.4` 真机实测不达标，二选一闭环：① 暂缓 `1.0` 放量直至修通 `13.4`；② 决定将产品下限正式升至 `13.5` 时，放量前必须按同一个最终下限（`13.5`）同步刷新「主包 `LSMinimumSystemVersion`、双站 `latest-mac.yml` 内核阈值（对应放行 `13.5+`、拦截 `13.4`）、`0.2.28` 系统判断阈值与中文提示、下载页与验收分组」，并重验原边界机（`13.4` 与 `13.5`）**；③ `13.5+` 验证随包 Node 运行时全功能及已有 launchd 守护进程分阶段交接失败拒绝降级分支。
   - **DMG 公证铁律**：一旦启用公证，必须遵循「`.app` 签名公证 → 先压 `ULFO`/`ULMO` → 对 DMG `codesign` → `notarytool` 公证 → `stapler staple`」，严禁公证后二次重压破坏票据。

### 2.4 Mihomo 残余代理兜底 & 老数据零改动保护 & 升级告知边界
1. **2×`lstat` 极轻系统代理兜底**：彻底移除 30 MB Mihomo 内核与加速 worker；仅在主进程启动延迟阶段做 `lstat(<userData>/acceleration-development/proxy-lease.json)` 与 `.lock` 检查，99.9% 无残留用户 0 开销；一旦命中租约，**完整保留并执行老版 `restoreSystemProxyFromLease()` CAS 还原逻辑**（仅当系统代理仍指回星芒旧端口时还原，绝不覆盖用户自己的 Clash/代理设置）。同时保留 `stale-proxy-environment.ts` 清理子进程僵尸环境变量。
2. **「0.2.27 历史保险箱」严禁复用写回型老接口**：
   - 新无限画布使用独立存储目录；`uninstall-cleanup.ts` 严禁触碰旧 `canvas-projects/`、`XingmangAI/`、`星芒画布/` 与 `chat-history/`；
   - **纯只读与显式导出分离 + OS 文件关联切号隔离**：历史保险箱不得调用会改写 `lastOpenedAt` 的 `canvas-project-store.ts:open()`、在损坏/安全校验拒绝时把文件改名为 `.corrupt-*.bak` 的 `AiVideoTaskStore.read()`/`list()`（`ai-video-task-store.ts:403-423`）、自动导入新项目的 `canvas-window.ts` 双击导入器，或调用 `forgetLegacyHistory()` 清理索引的旧聊天读取函数；必须改为独立的零写入预览器 + 用户主动「导出副本到新位置」，并经“只读目录连续预览两次，原件哈希/`lastOpenedAt`/项目计数/已清空聊天及损坏占位文件均 0 变更”断言验收。**同时修复 OS 文件关联入队串号漏洞**：若 1.0 保留 `.xingcanvas` 等文件关联（冷启动、Windows `second-instance`、macOS `open-file`），严禁沿用旧 `canvas-window.ts:1901-1938` 仅将路径入队 `projectFileQueue`、延后执行时再读 `authenticatedCanvasUserId()` 的逻辑——**必须在接收文件事件入队瞬间即绑定 `(siteId, userId, sessionRevision)`**，一旦切号、登出或会话版本失效，队列中剩余文件一律作废（严禁在新会话继续读取、展示或写库）；未登录态收到的文件须在登录后显式确认目标账号；所有旧项目打开一律默认只读预览，显式另存才在当前账号新存储创建副本。
3. **升级前已扣费在途任务的兼容性收件箱（明确 `0.2.27` vs 正式回退包 `0.2.28` 边界）**：针对 `0.2.27` 遗留的磁盘暂存图（实盘目录 `ai-unsaved-images/`，模块 `ai-unsaved-image-stash`）、在途画布视频与剪辑视频任务（`canvas-video-tasks/`、`chat-video-tasks/`），`1.0.0` 设立按 `(siteId, userId)` 隔离的只读接收与归档收件箱——升级后原账号登录可一次性续查取回并存入新 `v1` 目录（异号不可见，绝不写回老 `.xingcanvas` 项目文件，0 新增付费 POST）。同时因未改造的 `0.2.27` 不识别 `v1` 完成记录且 `ai-video-service.ts:783-805` 在“成片落盘”与“完成标记提交”之间中断时旧队列仍保留任务记录，按产品负责人定案在 `1.0.0` 放量前**必须备妥并验证正式无损回退包 `0.2.28`**，合入**覆盖登录自动续查、定时轮询与用户手动点击重试（`resumeRequest`/`useVideoStudio`）的全路径无上限 `v1` 交付记录识别**（**严禁仅依赖上限 100 条的旧 `finished` 表**，已交付直接定位成片、无法判定进入待核对而非返回 `null` 触发重提；同时明确未改造的 `0.2.27` 不作回退目标）；验收须模拟「`0.2.27` 直升 + 成片落盘后回执前中断 → 回退 `0.2.28` → 再完成 101 单后点击首单重试」，断言新增生成 POST = 0、旧库 0 改写且每笔作品最多交付一次。
4. **「升级前弹窗」vs「首启欢迎卡」两条路径严格拆分（不误用 `minimumVersion`）**：
   - 已核实 `0.2.27`（`update-install-prompt.ts:77-112, 383-398`）文案已固化且 Windows 标准账户与 Mac 闲时无窗路径会跳过提示；同时 `updater.ts:1267` 在 `Boolean(minimumRequired)` 为真时会**绕过 `stagingPercentage`**，且 `latest.yml` 切向 `1.0.0` 后无法靠 `minimumVersion: "0.2.28"` 强迫离线跳级老客先装 `0.2.28`。
   - 因此 **“升级前 10 秒大版本专属弹窗”仅作上线前向当时在线老客轻推已验证 `0.2.28` 时的加强告知（绝不开启会击穿放量的 `minimumVersion` 强挡）**；对于离线或直接从 `0.2.27` 跳级以及手工安装包升级的老客，统一由 **`1.0.0` 首次启动过渡欢迎卡 + 历史保险箱 + 指向已验证 `0.2.28` 正式包的 7 天经典版回退直链** 兜底告知与退路，不再把无法靠 `0.2.27` 兑现的升级前弹窗当作唯一前置承诺。

### 2.5 Linux 安装、原地升级与回退规范（沿用 `origin/main:docs/LINUX.md`）
1. **包格式、架构与单站边界（不变）**：
   - 只出 `.deb` 安装包，包含 `x64`（`amd64`）与 `arm64` 各一份（`electron-builder.config.cjs:519`、`scripts/linux-artifact-names.cjs:11-59`，命名 `xingmang-ai-manager_<version>_<amd64|arm64>.deb`），不做 `AppImage` / `snap` / `flatpak` / `rpm`，不支持龙芯/MIPS（`docs/LINUX.md:11`、`electron/linux-node-runtime.ts:71-74`）。
   - **沿用 `0.2.27` 现状，Linux 版暂只出星芒站（`xm`）这一套包**（`electron-builder.config.cjs:169-180` 显式拒绝 `XINGMANG_PACKAGE_SITE=api`，`.github/workflows/publish-release.yml:40-41,2141-2149` 仅上传星芒站更新目录），构建走无签名发布模式（`XINGMANG_UNSIGNED_RELEASE=1`）。
2. **身份锚点、安装目录与数据目录（不变）**：
   - `deb.packageName` 与 `package.json.name` 固定为 **`xingmang-ai-manager`**（`package.json:2`、`electron-builder.config.cjs:552`）；Linux 构建通过 `XINGMANG_LINUX_PACKAGE=1` 将内部 `productName` 设为英文 `xingmang-ai-manager`，桌面菜单展示名 `desktop.entry.Name` 保持中文「星芒AI管理工具」（`electron-builder.config.cjs:151-165,520-544`、`docs/LINUX.md:12`）。
   - 安装目录固定 `/opt/xingmang-ai-manager`，命令链接 `/usr/bin/xingmang-ai-manager`（`build/linux/after-install.tpl:5-13` `update-alternatives`），桌面入口 `xingmang-ai-manager.desktop`，注册 `xingmang://` 深链与 `.xingcanvas` MIME（`application/x-xingcanvas`，`electron-builder.config.cjs:297-307,534-539`、`scripts/verify-linux-deb.cjs:266-298`）。
   - 数据目录边界：应用配置与用户数据以实际 `userData` 目录为准（默认示例 `~/.config/xingmang-ai-manager`，支持自定义配置目录，见 `electron/main.ts:1064`、`electron/startup-log.ts:144`），托管 Node/CLI 在 `${XDG_DATA_HOME:-~/.local/share}/XingMangAI`（`electron/managed-cli-paths.ts:55-65`），Grok CLI 在 `~/.grok/bin`（`electron/linux-grok.ts:82-415`）；1.0 引入的 Orca 运行态数据一律收拢进实际 `userData/orca/`（默认示例 `~/.config/xingmang-ai-manager/orca/`），严禁读写客户外部 `~/.orca`。
   - **依赖与无密钥环降级**：打包依赖沿用主仓带 Ubuntu 24.04 `t64 | 旧名` 兼容项的 `deb.depends`（`electron-builder.config.cjs:560-582`），不直接照搬 Orca 缺少 `t64` 且硬绑 `python3-gi`/`xdotool`/`xclip` 的配置（`vendor/orca/config/electron-builder.config.cjs:275-290,1117-1122`）；延续主仓 `linux-password-store.ts:39-75`、`safe-storage-backend.ts:17-19,43-44`、`electron/bootstrap/accounts.ts:32-57` 与 `codex-remote-store.ts:231-232,301-340`——系统密钥环可用时可持久化登录并在重启后恢复；系统为 `basic_text`（明文占位后端）或密钥环不可用时，登录凭据与遥控凭据一律降级为 `'session-only'` 主进程内存态（退出重登、绝不明文伪加密落盘，原有数据文件保持原样）。
3. **非 root 运行、强制沙箱与构建门禁（不许关沙箱）**：
   - 最早启动入口硬拦截 `root`（`geteuid() === 0`）与 `SUDO_UID` / `PKEXEC_UID` 切账号启动（`electron/linux-launch-guard.ts:40-63`、`electron/platform/entry.ts:3,21,76`）。
   - 任何位置严禁出现 `--no-sandbox`（`docs/LINUX.md:13`、`scripts/verify-linux-deb.cjs:266-289`）；`build/linux/after-install.tpl:15-26,46-64` **无条件**将 `/opt/xingmang-ai-manager/chrome-sandbox` 设为 `root:root 4755` 并保留 Ubuntu 24.04 AppArmor profile，`scripts/linux-payload-modes.cjs:1-40` 确保 `/opt` 全归 root 且无组写/他人写。
   - 无限画布启动前执行 `electron/linux-renderer-sandbox.ts:32-131` 实读 `/proc/<pid>/status` 验证 `Seccomp: 2` 且拒绝 `--no-sandbox` / `--disable-seccomp-filter-sandbox` / `--disable-gpu-sandbox` / `--single-process` / `--no-zygote` / `ELECTRON_DISABLE_SANDBOX`；集成 Orca 时须屏蔽 `vendor/orca/src/main/startup/configure-process.ts:342-346` 在 Wayland 非单卡 Intel `i915` 下追加 `--disable-gpu-sandbox` 的开关，同时保留由主仓 `electron/linux-ime.ts:33-45` 统一注入的 `--enable-wayland-ime` 与 `linux-tray-host.ts` / `linux-autostart.ts` 行为。
4. **先验签再交系统安装 & `0.2.27` 升 `1.0` / 退回 `0.2.28` 两条路径**：
   - **更新器策略**：仅当只读读取 `resources/package-type === 'deb'` 时启用 `'system-installer'`（否则停在 `'manual'` 引导下载页，`electron/linux-deb-update.ts:49-52`、`electron/updater.ts:35-41,2119-2135`）；彻底禁用 `electron-updater` 自带 `DebUpdater`（`electron/updater.ts:1547-1595`、`electron/linux-deb-update.ts:5-11`）及 Orca 原生 `vendor/orca/src/main/updater/linux-package/` 终端命令拼装，统一走星芒先验签再交系统安装流。
   - **验签与安全交接**：发布与恢复的 `latest-linux.yml` 与 `latest-linux-arm64.yml`（`scripts/linux-artifact-names.cjs:14`）清单均保留 **Ed25519 `v1` + `v2` 双签**（`scripts/update-manifest-signature.cjs:2-9,23-29`）；`0.2.27` 起客户端下载核实盘 `.deb` SHA-512 后，校验**本安装包所属站点的 `v2` 签名**（Linux 只认 `xm`，`v1` 不含站点字段，`electron/update-package-signature.ts:25-33,157-187`、`electron/updater.ts:1746-1812`）；通过后原子复制（`COPYFILE_EXCL` + `0600`）到 `0700`「下载/星芒更新」并二次复核 SHA-512（`electron/linux-update-handoff.ts:69-163,457-494`）。交接安装区分两条路径（`electron/auto-update-install.ts:160-164,338-341`、`electron/linux-deb-update.ts:114-243`、`electron/linux-update-handoff.ts:170-298,359-373,505-548`）：先按 `/usr/bin/xdg-mime` 图形安装器白名单用净化环境 `/usr/bin/xdg-open` 打开，① **图形窗口打不开**时可当次立即改开桌面终端执行可信路径 `sudo apt install -y --allow-downgrades <绝对路径.deb>`（仍失败则打开文件夹）；② **成功交接打开图形窗口但未装上（版本未变）**时，下次原版重开**不自动弹终端（启动终端 `0` 次），仅提示失败**，待客户再次点击安装或确认重试后才改用终端完成安装（仍由客户授权）。
   - **路径 A（现役 `0.2.27` 原地升 `1.0`）**：`v0.2.27` Release 已含 `amd64` 与 `arm64` 两份 `.deb`；现役 `0.2.27` 客户端读取星芒站 `latest-linux*.yml`（发布侧保留 `v1`+`v2` 双签，客户端核实 SHA-512 后校验本站 `xm` `v2` 签名，复制交接后再复核摘要）并按上述两条交接路径覆盖 `/opt/xingmang-ai-manager`，重启检测到版本变化自动清理「星芒更新」暂存 `.deb` 与空目录（`electron/linux-update-handoff.ts:385-409`）；实际 `userData` 目录（默认示例 `~/.config/xingmang-ai-manager`）内旧数据原样保留供只读历史保险箱与在途恢复收件箱按 `(xm, userId)` 承接（可用密钥环跨重启恢复登录，`basic_text` 或后端不可用时按 `'session-only'` 仅内存登录、退出后应重登并保留原文件）。
   - **路径 B（`1.0` 退回改造版 `0.2.28`）**：Linux 版 1.0 放量前须在 `main` 备妥改造版 `0.2.28` Linux `amd64`/`arm64` `.deb`；一旦按实际放量版本撤回 Linux 版 并按 §8.4 精确恢复星芒站 `manifests/0.2.28/latest-linux*.yml`（保留 `v1`+`v2` 双签），`1.0` 客户端核实 SHA-512 与本站 `xm` `v2` 签名后放行低版本，经图形安装器窗口交接（打不开窗口可当次转终端；已打开窗口但重开版本未变则仅提示不弹终端，待客户再次点安装或确认重试后切入 `sudo apt install -y --allow-downgrades` 终端原地覆写回 `0.2.28`，仍由客户授权，`electron/bootstrap/updates.ts:252-258`、`electron/linux-update-handoff.ts:251-298,359-373,505-535`），官网下载页与客服同步提供 `0.2.28` `.deb` 直链及覆盖命令。
   - **测试环境**：Linux 最终在哪里实测「**后期再定**」。

---

## 3. 原仓演进、公开仓防抄袭隔离与构建架构

### 3.1 `v1-orca` 分区架构、唯一主进程归属与旧画布清理范围（工程推荐提案）
留在原 PUBLIC 仓 `xufei5620/xingmang-ai-manager` 不锁仓：`main` 继续维护现有线上版本（`0.2.27` 及正式无损回退包 `0.2.28`），新建 `v1-orca` 分支开发 `1.0.0`。推荐采用“物理三区 + 补丁预算门禁”与**唯一主进程归属**：

```text
03-ai-manager/ (branch: v1-orca)
├── electron/                    # 【星芒安全与唯一主进程底座 · 保持 tsc 不混淆可审计】
│   ├── ...                      #   唯一主进程入口：I1–I15 信任边界、双站 AuthFlow/线路/CLI/更新/遥控
│   └── adapters/                # 【唯一桥接层】Loopback Credential Broker、画布 IPC 宿主桥、挂载 Orca main 子包
├── vendor/                      # 【上游纯净区 · 完整保留 MIT LICENSE 与 NOTICE，与根专有 LICENSE 物理划区】
│   ├── orca/                    #   Orca v1.4.316 源码（改动受 `// XINGMANG-HOOK:` 预算约束；自建 electron-vite 产物）
│   └── infinite-canvas/         #   infinite-canvas v1.1.0 独立子工作区（独立打包至 dist-canvas/）
├── xingmang/                    # 【星芒自研商业区 · 专有受控】
│   ├── core/                    #   纯无 Node 依赖契约层（tsconfig 映射 `@xingmang/core/*`）
│   ├── panels/                  #   原生 React 星芒面板（登录/余额/历史预览/设置/余额确认卡）
│   └── overlays/                #   非侵入覆写层（深浅双主题 CSS Variables、i18n 品牌词条覆写、去云 stub）
├── bundled-catalog/             # 随包兜底快照（无密文商业配方的通用模板与能力快照）
└── scripts/                     # 升级原有门禁 + 新增 verify-vendor-diff-budget / verify-brand-scrub 门禁
```

- **唯一主进程归属与构建机制（M0 硬前置）**：明确事实区分——`#2561` 原型里的 `start-real.cjs:59-105` + `login-first.patch:63-79` 是在同一 Electron 主进程内加载 `host.cjs` 模块（并非同时拉起两套 Electron 主程序），但其运行时动态外挂拼装与职责分叉不利于长期安全审计。因此 `1.0.0` 禁止沿用外挂 `host.cjs` / 补丁注入，唯一主进程入口归属星芒 `electron/main.ts`（`tsc` 编译可审计），`vendor/orca` 主进程通过内部 `electron-vite` 编译为明确边界的运行时子包由 `electron/adapters/` 按需加载；**最终按“一次正式启动中窗口生命周期、认证、更新、退出清理是否各有唯一负责人”验收**（不把模块文件数当进程数）。
- **彻底删除旧 `canvas-v2` 与退役旧创作页写入路径的连带清理范围（T13/T14）**：删除 `canvas-v2/` 不得只删目录，必须在 M0/M2 同步清理或更新：`src/App.tsx`（legacy 树调用，若涉及调整须先明确 T14 范围）与 `electron/ipc-contract.ts:1811`（`canvas:open`）、`electron/preload.ts:203`、`src/renderer-v2/features/create/CreatePage.tsx:549,661-668`（多片段「片段合成」卡片）与 `CreatePage.tsx:365-391`（关联失效时经 `canvas:open-video-project` 调 `electron/video-studio-to-canvas-migration.ts:535-558` 创建并写回旧格式工作流）、`canvas-window.ts:1901-1938` 裸路径导入队列、`scripts/verify-canvas-renderer-boundary*`、`scripts/verify-canvas-provenance*`、`scripts/sync-canvas-kernel.mjs`、`scripts/canvas-kernel-source.cjs`、`package.json` 中的 `canvas:prepare` / `copy-canvas-assets`、`.github/workflows/*` 及 `.github/CODEOWNERS`；并明确迁移新 `WebContentsView` 画布到独立校验规则。在产品交互侧须保证：V1.0 首版界面不出现无法履约的「片段合成」入口，旧视频/旧项目打开走只读预览且重复打开不多建项目（显式导出/另存才写新存储），新媒体“添加到画布”指向新存储。

### 3.2 PUBLIC 公开仓防换皮、法务边界与许可证合规清单
1. **“引擎开源、商业燃料云端化 + 逻辑能力 ID 契约”**：公开仓只保留通用渲染器、协议骨架与 1 套 Demo 模板；精选电商双槽工作流配方、高转化提示词、模型评测倍率与能力路由表**全部脱离 Git 仓**，客户登录星芒账号后由主进程拉取（并做本地签名缓存兜底）。模板引用逻辑能力 ID（如 `xm.ecom.promo.v1`）而非裸模型名，防止同行 1 小时克隆换皮。
2. **敏感视觉包与许可证强制核对（解决 LGPL 与专有 LICENSE 冲突）**：
   - 根仓库 `LICENSE` 为星芒文化专有软件（Public-Visible Proprietary）；**`vendor/orca` 与 `vendor/infinite-canvas` 必须通过物理目录划区并随包保留完整的上游 MIT `LICENSE` 与 `NOTICE`**（及随包声明 `Geist` OFL 1.1、`emojibase`、`ripgrep`、`shadcn`、`lobe-icons`），绝不混写所有权；
   - **P0 清查与隔离 `heic-to`（`orca/package.json:339`, v1.6.7, `LGPL-3.0`)**：**必须移除（改用系统原生/MIT 方案）或以严格动态链接/可选隔离进程外置**，防止 LGPL 传染波及专有桌面主程序；
   - `@anthropic-ai/claude-agent-sdk` 依其 README 商业条款合规集成（用于自有付费客户产品、**不将 SDK 源码复制入仓**），并对微信 iLink 协议适配器与精品品牌视觉包建立独立发布隔离边界。
3. **发版与回滚防断链备份**：除 GitHub Actions 外，另备独立私有镜像仓库与可在本地 10 分钟独立签发 `service-status.json` / 执行 `rollback-release` 的离线应急脚本，确保主仓异常时线上仍可止血。

### 3.3 分层并存工具链与 CI 优化（采纳 Claude-win 降险建议）
- **工具链分层并存（不改碎星芒根目录 `0.2.27` CI 基线）**：**星芒根目录保持现有 `Node 22 + npm + Electron 45.7` 承载 `electron/`、`src/` 四连检与更新/发布/签名门禁**；仅在 `vendor/orca` 独立子构建中保留其原生 **`pnpm@12.18.0 + Node 24`（及 32 个 `patchedDependencies` + Electron `45.6.1` 对齐构建输入与 Rust/Swift 原生助手）**，避免改碎根工具链引发线上更新链回归，并严格控制 macOS GitHub Actions 单次耗时在 **150 分钟上限**之内。
- **子包依存隔离**：`infinite-canvas`（`zod v3` + `lucide-react v1`）与 Orca（`zod v4` + `lucide-react` 新版）必须物理隔离构建为独立产物 `dist-canvas/`，绝不混进同一渲染器依赖树。
- **CI 双包编译瘦身与站点防混装边界**：`publish-release.yml` 与 `macos-build` 只跨站共享已验证与站点完全无关的原生二进制缓存（Rust/Swift/C++/Electron、`dist-canvas/`）；主进程与渲染层 JS **严禁**直接复制含构建期 `__XM_SITE__` 的产物冒充另一站——要么将全部选站与客服二维码收口为运行期唯一读 `package-site.ts`（`extraMetadata.xingmangPackageSite`），要么双站各自独立执行轻量 Vite/esbuild 打包。由于现行 `scripts/verify-package-site.cjs:63-87` 仅校验 `app-update.yml` 与 `package.json`（会放过混装的异站服务 JS，而共享运行时面板如 `panel.js` 当前可能字节相同），双包门禁须升级为对最终包实测核对**服务入口实际选站、欢迎页客服、工作台反馈二维码与更新源四项**，并加入「故意交换 `xm`/`api` 服务 JS → 门禁报错拒绝」负向测试（不武断要求所有共享渲染 JS 字节不同）。
- **Linux 原生模块 / 助手清单与系统库兼容矩阵（`vendor/orca @ 2c4d6387` + `vendor/infinite-canvas @ 8f53e360` + 星芒主仓）**：
  - Orca 桌面 Linux 打包门槛由 `vendor/orca/config/scripts/native-build/linux/verify-linux-glibc-floor.cjs:6-14,99-120,397-415` 检查原生二进制引用符号**不得高于** Ubuntu 20.04 构建基线（即符号**上限**为 `GLIBC <= 2.31`、`GLIBCXX <= 3.4.28`、`CXXABI <= 1.3.12`）；1.0 Linux 双架构原生构建（CI runner `ubuntu-24.04` x64 + `ubuntu-24.04-arm` arm64，`.github/workflows/quality.yml:1033-1046,1077-1115`、`.github/workflows/publish-release.yml:1050-1162`）中的原生编译产物必须沿用 `ubuntu:20.04` 构建容器与该上限门禁，防止在宿主机 `glibc 2.39` 编译出高版本符号。需明确：`<= 2.31` 构建上限门禁不能反推每个成品都至少需要 `>= 2.31`，也不能单独证明各发行版一定启动或必崩；仅 macOS/Windows 原生组件（`serve-sim`、`@orca/windows-*`、Swift/ObjC 助手等）不进入 Linux 包，`heic-to` 已全部清除、`ssh2` 为纯 JS（`vendor/orca/config/electron-builder-native-rebuild.cjs:41-42`）。

| 组件 / 原生模块 | 源码 / 锁文件位置 | Linux x64 / arm64 供给方式 | 构建基线 / 符号上限约束与核验状态 |
| :--- | :--- | :--- | :--- |
| **Electron** | 主仓 `package.json:128`（`45.7.0`）/ Orca `vendor/orca/package.json:327`（`45.6.1`） | 官方 Linux x64 / arm64 预编译包 | 官方 sysroot 为 Debian 11 Bullseye（[electron/script/sysroots.json](https://github.com/electron/electron/blob/main/script/sysroots.json)，构建基线推断需关注 `glibc 2.31` / `GLIBCXX 3.4.28`），打包端受 `verify-linux-glibc-floor.cjs:6-14` **`<= 2.31` 符号上限**检查；**`x64`/`arm64` 实包实际最低符号需求 `待核实`**，运行库按主仓 `electron-builder.config.cjs:560-575` 写 `t64 \| 旧名` |
| **托管 Node.js** | 星芒现行基线为 `v24.22.1`（`electron/linux-node-runtime.ts:55-59,71-74`、`electron/macos-node-runtime.ts:60`）；**1.0 须升至满足 [M0-14 PR #2618](https://github.com/xufei5620/xingmang-ai-manager/pull/2618) §5.4 满足 ^24.22.3 或 >=26.13.1 要求的版本**；Orca AppImage 自带 `v24.22.3` 在 `.deb` 已排除（`vendor/orca/config/electron-builder.config.cjs:1129`） | 按需从星芒可控源拉取升级后锁定版的官方 `linux-x64` / `linux-arm64` `.tar.gz`，按官方 `release-keys` 与 SHA-256 核对后经 `/usr/bin/tar` 解压（具体锁定版本号随三平台验证定稿） | Node v24.x 官方预编译构建基线 **`glibc 2.28`**（[nodejs/node v24.x BUILDING.md](https://github.com/nodejs/node/tree/v24.x/BUILDING.md)，**升级版实包双架构符号要求 `待核实`**）；不支持龙芯/MIPS |
| **SQLite** | `vendor/orca/src/main/browser/cookies/sources/source-sites/browser-cookie-source-sites.ts:80-82` | 使用内置 `node:sqlite`（`DatabaseSync`），无 `better-sqlite3` / `sharp` / `keytar` | 跟随 Electron / Node 运行时 |
| **`node-pty@1.1.0`** | `vendor/orca/package.json:249`、`config/patches/node-pty@1.1.0.patch:14-19,71-80,731-751` | `@electron/rebuild` x64 / arm64 源码编译 `pty.node`（Rust PTY 不可用时回退） | `.symver` 钉死符号并链 `libutil.so.1`，过 **`GLIBC <= 2.31` / `GLIBCXX <= 3.4.28` 上限门禁**（`verify-linux-glibc-floor.cjs:125-128`；**双架构最终包加载 `待核实`**） |
| **`@parcel/watcher@2.6.0`** | `vendor/orca/pnpm-lock.yaml:2413-2433,9245` | 官方预编译 `@parcel/watcher-linux-{x64,arm64}-glibc` | AlmaLinux 8 构建基线 **`glibc 2.28`**（**双架构实包符号上下限 `待核实`**） |
| **`transcribe-cpp@0.6.0` + `koffi@3.3.6`** | `vendor/orca/package.json:410-414`、`config/packaged-transcribe-cpp.cjs:15-28`、`pnpm-workspace.yaml:68` | 预编译 `@transcribe-cpp/linux-{x64,arm64}-cpu-vulkan`（`.so`）+ `@koromix/koffi-linux-{x64,arm64}`（`.node`）随包解包 | `koffi` 官方基线 **`glibc 2.25`**（[koffi.dev](https://koffi.dev)）；`transcribe-cpp` 上游目标 `manylinux_2_28`（[handy-computer/transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)），`libvulkan.so.1` 动态加载失败可退纯 CPU（`stt-worker-process.ts:81`）；**`0.6.0` 双架构实包动态依赖、精确符号上下限与加载实测标 `待核实`**（打包受 `<= 2.31` 上限门禁检查） |
| **`agent-browser@0.45.0`** | `vendor/orca/package.json:318`、`config/electron-builder.config.cjs:1090-1092`、`pnpm-lock.yaml:800-822` | 预编译 Rust CLI `@agent-browser/cli-linux-{x64,arm64}-gnu` | 打包受 `verifyLinuxGlibcFloor`（`<= 2.31` 上限）检查；**双架构实包精确符号要求与运行实测标 `待核实`** |
| **`@vscode/ripgrep-universal@1.18.0`** | `vendor/orca/config/bundled-ripgrep-resources.cjs:5-28`、`electron-builder.config.cjs:265` | 官方预编译含 `linux-x64` / `linux-arm64` 静态 `rg` | 静态链接 **musl**（`bundled-ripgrep-resources.cjs:26`），无 glibc 依赖 |
| **Orca 自研原生/脚本助手** | `native/orca-terminal-host/Cargo.toml:1-32`、`native/orca-sidecar/src/linux_inotify.rs`、`native/wayland-clipboard/`、`native/provider-exec/provider-exec.c`、`native/journal-file-lock/main.c`、`native/worktree-cow-clone/main.c`、`native/computer-use-linux/runtime.py`、`native/linux-launcher-badge/launcher-badge.py`、`config/scripts/orcad-distribution/template/packaged-orcad-template.cjs:1-36` | Rust 助手（`orca-terminal-host` 必需、`orca-sidecar` 可选）优先全静态 musl（gnu 时受 `<= 2.31` 上限约束）；4 个 C 助手用 **`ubuntu:20.04` Docker** 编译 x64/arm64；CU 与角标为 Python 3 脚本；SSH 远端部署 `orcad-template` 含多 libc 槽位 | Rust musl 无 glibc 依赖；4 个 C 助手以 `ubuntu:20.04` 编译并受 `GLIBC <= 2.31` 上限门禁检查（**双架构实包动态依赖与实际最低符号需求 `待核实`**；剪贴板运行时 `dlopen` `libwayland-client.so.0` 或 `libgtk-3-0`）；CU 脚本依赖 `python3`、`python3-gi`、`gir1.2-atspi-2.0`、`at-spi2-core`、`xdotool`、`xclip`（Wayland 另有限制）；SSH 远端常规适配目标含旧 glibc 环境（`2.28`/`2.17` 槽位，**实包 `待核实`**） |
| **新无限画布（`vendor/infinite-canvas`）与本地 ONNX 超分** | `vendor/infinite-canvas/scripts/build-xm-ui.mjs`、`electron/image-upscale-worker.ts:5-16,90-91`、`scripts/stage-image-upscale-runtime.cjs:1-23`、`package.json:136` | 新画布产纯静态 `dist-canvas/`（`dist-xm-ui/`），**0 原生模块**（上游 CLI 服务端依赖不打包）；本地 4x 放大复用主仓 `onnxruntime-web ^1.31.1` 纯 WASM | **无原生/glibc 依赖**，单份 15 MB WASM 在 Win/Mac/Linux x64+arm64 通用（`image-upscale-worker.ts:5-16`） |

  - **Linux 目标发行版兼容性对照（区分「计划支持范围 / 构建基线推断」与「实际装机证据」，对齐 `origin/main:docs/LINUX.md:11,98-100`）**：
    - **核验原则**：目前尚未获取 `1.0` `x64`/`arm64` 双架构成品装机及关键原生组件实测记录，下列所有条目均标 **`待核实`**，并将**安装期依赖装不上**（`deb.depends` 缺库/`apt` 拒装）与**装后运行时符号或原生库加载失败**严格分开；验收时须由 **`x64` 与 `arm64` 两架构分别核验最终包的动态依赖、实际符号要求、目标系统装机启动记录及关键原生组件加载通过后，方可将对应条目改为实测结论**。

| 发行版 | 底座与架构 | 参考系统 glibc / libstdc++ | 计划支持范围与核验状态 | 风险分段（安装期 vs 装后加载）与验收要求（测试环境后期再定） |
| :--- | :--- | :--- | :--- | :--- |
| **Ubuntu 22.04 LTS** | Ubuntu 22.04（`x64` / `arm64`） | `glibc 2.35` / `GLIBCXX_3.4.30` | **计划支持 · `待核实`** | 构建基线可覆盖目标；默认 GNOME Wayland 需合入主仓 `linux-ime.ts` 补齐中文输入法，桌面电脑操控受 Wayland 限制（见 §7.5）；**`待核实` 双架构实包依赖安装 + 装后启动与原生组件加载** |
| **Ubuntu 24.04 LTS** | Ubuntu 24.04（`x64` / `arm64`） | `glibc 2.39` / `GLIBCXX_3.4.33` | **计划支持 · `待核实`** | 安装期须保主仓 `t64 \| 旧名` 依赖写法防缺包拒装；装后沙箱/AppArmor 桌面实效 **`待核实`**（`docs/LINUX.md:98`），需双架构分别核包、安装与原生组件加载 |
| **Ubuntu 26.04 LTS** | Ubuntu 26.04（`x64` / `arm64`） | **`待核实`**（以发行版正式基线与实机校验为准） | **计划支持 · `待核实`** | Codex 桌面端 Linux 官方预览版明确支持系统；安装期须保 `t64 \| 旧名` 依赖兼容并核最终 `.deb` `Depends`，装后沙箱、AppArmor 与原生组件双架构实包加载 **`待核实`** |
| **Debian 12 (Bookworm)** | Debian 12（`x64` / `arm64`） | `glibc 2.36` / `GLIBCXX_3.4.31` | **计划支持 · `待核实`** | 安装期须核桌面库依赖，装后原生 GNOME 无托盘宿主时由 `linux-tray-host.ts` 探测降级（不隐身保留后台进程）；**`待核实` 双架构实包装机与原生组件加载** |
| **Debian 13 (Trixie)** | Debian 13（`x64` / `arm64`） | **`待核实`**（以发行版正式基线与实机校验为准） | **计划支持 · `待核实`** | Codex 桌面端 Linux 官方预览版明确支持系统；安装期须核 `.deb` `Depends` 与 `t64` 兼容，装后 GNOME 无托盘降级与原生组件双架构实包加载 **`待核实`** |
| **统信 UOS 20（家庭版/桌面版）** | Debian 10 Buster 底座 | `glibc 2.28` / `GLIBCXX_3.4.25` | **预计不兼容 · `待核实`** | 按 Electron 45.x sysroot 与 `ubuntu:20.04` 构建基线推断，存在安装期软件源缺包或装后运行时报 `GLIBC`/`GLIBCXX` 符号缺失加载失败风险——安装时按最终 `.deb` 的 `Depends` 和目标系统软件源核验，装后按实际 ELF 符号需求核验（主仓 `electron-builder.config.cjs:560-575` 未声明该 libc 下限，待双架构实测，**`待核实`**；新版底座 UOS V25 为 `glibc 2.38`，未签名 `.deb` 拦截与装后适配同样 **`待核实`**） |
| **deepin 20.9** | Debian 10 Buster 底座 | `glibc 2.28` / `GLIBCXX_3.4.25` | **预计不兼容 · `待核实`** | 同 UOS 20，安装时按最终 `.deb` 的 `Depends` 和目标系统软件源核验，装后按实际 ELF 符号需求核验（主仓 `electron-builder.config.cjs:560-575` 未声明该 libc 下限，存在运行时符号缺失加载失败风险，待双架构实测，**`待核实`**；deepin 23 为 `glibc 2.38` / `GLIBCXX_3.4.30`，双架构成品装机与桌面加载 **`待核实`**） |
| **银河麒麟桌面版 V10 SP1** | Ubuntu 20.04 底座（`x64` / `arm64`） | `glibc 2.31` / `GLIBCXX` **`待核实`**（随镜像定制差异可能低于 `3.4.28`） | **临界观察 · `待核实`** | 安装期部分系统可能默认拦截未签名 `.deb`（`docs/LINUX.md:100`）；即使装入，装后任一预编译组件（如 `transcribe-cpp` / `agent-browser`）或定制系统库符号不匹配即可能加载失败，**须按 `x64`/`arm64` 分别实检最终包动态依赖、符号要求与装机加载** |

### 3.4 本地未提交工作区与已有资产处置矩阵（待后续备份阶段执行）
- **开工前高危备份清单（只拷不删）**：`03-ai-manager-rust`（含 4.58 万行未提交代码 + 16 万行 `rust/scratch/`）、`xm-orca`（0 提交）、`<TEMP_PROTOTYPE>/product`（0 提交）。冻结独立历史仓库 `xingmang-rust` 与 PR `#2556~#2558`。
- **`xm-orca` 20 个 `electron/` 文件改造规则**：其中 6 个直接合入、4 个借壳改 `account:sync-managed-cli-keys` 契约的直接废弃拆出独立通道（保留双向拒绝回归）；另外 10 个合入前**必须修复已查出的 4 P0 + 5 P1 暗雷**（将 `preserveToolPermissions` 精准拆界，**绝不允许跳过**，且按缺项/`true`/`false` 三态单独断言：Grok `turnOffGrokVideoTools` 防每次 3.84 美元白扣费、Claude `denyClaudeRelayTool`/`skipClaudeWebFetchPreflight`、Codex `leaveCodexDesktopChatGptWorkMode`/`keepCodexRelayResponsesUninterrupted`；同时修死 Windows Grok「允许自动修复托管钩子」经重启后从 `controller` 读配置路径触发回流、底层 `account-cli-provisioner.ts` 多工具子集 `>1` 项调用静默全签（面板入口 `policy.ts:41-44` 当前已拦多选，须在面板与底层两层分别设回归约束）与 Antigravity 旧变量不退役、点击“打开桌面端”在已配置同站时只启动不剥除 `gateway.custom`/自选菜单、纯换线按原读取快照仅改地址、切回官方走无损文本级可逆恢复防 `JSON.parse` 舍入大整数与抹掉同期用户编辑）。
- **`integrations/orca/` 资产留/扔与“废弃”范围明确**：复用 `host/realm/*`、`host/tools/{access,routes,status,roots,antigravity-guard}` 与 `panel/` 纯业务状态机及单测；`WebContentsView` 外挂浮窗、11 层 `.patch` 队列、`preview/` 与打包热补丁脚本**不随正式商用包交付**（即不再作为生产运行时方案；另登记 `integrations/orca/host/handlers.ts:67,94` 与 `surface.ts:175,211,312-315` 的 `webContents.ipc.handle` 属脱离 `ipcInvokeChannels` 校验的孤立例外、`panel` 存在 4 项跨门禁值导入与 `panel/connect/index.ts:172` 死代码清理项），但**须保留一套可还原旧样板的行为对照测试脚本（覆盖登录、左栏、设置、画布切换及同上游快照更新冲突基线）**，直到新三区架构在同组行为测试与双站验收全部超越后再正式退役清理；并修复已证实的 `#2561` `2c8a6cf8` 跨零点翻页空行（`meter.ts`）、`usage-ledger.ts` 构造账本行边界过早压平为标量 `quota`（必须自账本构造阶段起直接保留可空 `actualCostUsd: number | null`、`totalCostUsd: number | null` 与 `billingType: 'balance' | 'subscription' | null`，严禁到面板才补救）与 `scanTruncated` 混用（`meter.ts`）、`__XM_APP_ROOT__` 绝对路径（`build.mjs`）及 `surface.ts` 切号缺少「持久化归属 `(siteId, userId)` + 会话执行租约 `(siteId, userId, sessionRevision)`」双重校验问题。
- **Rust 资产分期吸收**：V1.0 **只用纯 TS 吸收阻塞主链路的 3 套核心算法**（`BigInt` 微美元计费与 `expiry_limited` 判定、绑定单次登录的 `Review` 一次性扣费令牌、价格表 `1e-500` 假零防御与反回显）；其余 3 套算法参考、`crates/media`+`native-media` 零 FFmpeg MP4 合成器（修 4 处隐患后抽 3~6 MB `xingmang-compose.exe`）与 `xm-win-helper.exe`（替掉 24~27s 慢 PowerShell）规划在 **V1.1** 落地。

### 3.5 跟进 Orca 更新（建议，Alex 还没定，先不建定时任务，也不升级）

持续跟进已定，频率和合入办法待 Alex 决定。以下为 2026-12-23 的基准。

- 12b 保持 [v1.4.316（12 月 20 日）](https://github.com/stablyai/orca/releases/tag/v1.4.316)，01 到 07 都按这版核过。到 [v1.4.320（12 月 23 日）](https://github.com/stablyai/orca/releases/tag/v1.4.320)，[两版差异](https://github.com/stablyai/orca/compare/v1.4.316...v1.4.320)按 `git diff --name-only -M 2c4d6387 c8fecc78` 计 6,372 个文件，其中启动、账号、用量相关的 214 个按 [Nova 统计](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7984226595)，分类清单待核实。此前 26 天共 [40 个桌面正式版](https://github.com/stablyai/orca/releases)。
- 建议 G 每周看更新说明，给任务板补一行版本、影响和建议。安全修复随时单独评估。W 每月在独立分支试合，Nova 验收，Alex 决定合不合。12c 合入后先演练一次升级到当时的最新版。
- 官方原样代码单独留一条分支，每版一次提交，用上一次引入的官方版本作共同祖先三方合并。星芒逻辑留在 `xingmang/` 和 `electron/adapters/`。Orca 内只留 02 登记过的 `// XINGMANG-HOOK:`，遵守其补丁预算。把 07 的删除项写成可重复执行的清单，合完重放并检查有无回流。
- 每次试合都自动验证 §5.4 的每条启动路径。星芒托管请求只走所属站点，Orca 账号页从菜单、搜索和旧链接都打不开，补丁不超预算。任一项失败就不合入。

---

## 4. Orca 去上游云、双层安全底线与品牌重构清单

### 4.1 星芒主界面与四个应用
- **Orca**。客户选一个 AI，默认在终端中打开它自己的界面或命令行，也可选择原生聊天或打开支持的桌面客户端。保留 Worktree、PTY、Diff、内嵌浏览器、定时任务、MCP、模拟器和 SSH 等本地研发能力，不按付费等级拆分。项目里的主会话默认可以规划任务、分给子会话并收回结果。例如，Claude 做规划，把两项任务分别交给 Codex 和 DeepSeek。首页不展示派任务功能，也不单设入口。派任务不依赖实验面板，`experimentalOrchestrationPanel` 仍关闭。见 Orca `src/shared/settings/default-global-settings.ts:153` 和 `src/shared/settings/default-experimental-settings.ts:23`。
- 客户在**星芒主界面直接提出需求**时，由 Orca 已有的原生聊天处理，首批支持 DeepSeek、Codex、Claude，走 §5.2 的本地网关。1.0 不另写一套 agent 引擎。使用 Codex 或 Claude 时，客户可以中途选择「在终端继续」，复制一份对话到命令行接着聊，原对话不变。主界面是否放输入框、放在哪里，以及四个应用的布局，均以 Alex 选定的界面为准。
- **无限画布**。客户在这个独立应用内使用各项创作功能，见 §6.1。
- **一键安装配置**。保留常驻入口，方便主动管理工具，但不放在最显眼的位置。日常打开 AI 时按 §5.1、§5.4 自动补齐，只有需要客户处理时才提示。
- **群聊（暂名）**。客户把同一段话发给几家 AI，每家独立做一遍，客户挑出一版，由做出这一版的 AI 接着改。群聊是独立应用，Orca 项目里的主会话仍负责拆分任务、派活和收回结果。
- **切换应用**。客户在四个应用间切换后，未保存的画布草稿仍在。切换账号后，星芒中旧账号的会话、待审批操作和待处理文件都不能带到新账号。工具自己的历史列表另见 §5.4。
- **自动任务里的邮件每日汇报**（[M1-13](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8008307423)）。1.0 只读、整理和汇报。客户选择模型、时间和要排除的发件人、文件夹、关键词。首次启用前说明邮件文字将经星芒站点交给所选 AI，客户明确同意后才连接和处理。
  - QQ、163、iCloud、Gmail 仅连固定官方加密端口，校验证书，限制超时和大小。只读打开，不改已读状态，不删除、移动、标记或代发。授权码经专用通道只进不出，按星芒账号隔离，用 `safeStorage` 加密，无可靠密钥库时只留内存，移除邮箱同步清除。邮件内容、地址和授权码均不进入日志、诊断包或反馈。
  - 最近一天的邮件按封数和单封长度限量，只取纯文字，不取附件、图片或链接内容。验证码、登录提醒和密码重置邮件在本机过滤，明确提示可能漏判。由主进程向选定模型发起一次无工具调用，无新邮件时不调用。汇报仅显示文字和网站名，链接不可点击。本机可删除，默认不推送到飞书或微信。站点可用 `featuresOff` 单独停用。

### 4.2 去上游云「3 禁删 + 10 处真实出网源拔除」与诚实边界
- **诚实功能边界声明**：上游 `mobile relay`、官方插件市场、`artifacts share`（云分享）与云端 `connector` 原生强绑定 Orca 官网云服务；**彻底断云后，这四类远端依赖功能将明确移除或降级为本地能力**（其余本地工作台能力全数保留）。
- **3 处（含 1 分支）严禁整目录删除**：
  1. `src/main/connector-cloud/`：飞书 `src/main/lark/` 与 `telegram/` 共大量文件按值引入其 `local-connector-host-lifecycle`（仅需切断云端 origin 连接，保留本地壳；同时与星芒已有 `codex-remote-feishu` 明确**二选一去重收口**）；
  2. `src/main/core-desktop/bot-subsystems-demand.ts`：负责本地 **Automations（定时任务）** 懒加载，不可误删；
  3. `src/main/orca-profiles/` & `src/main/foreign-sqlite-readers/`：前者含本地多 Profile/SQLite 与几十个文件中引用的 `active-team-capabilities.ts` 本地放行桩；后者含本地读取器，仅摘除 `browser-*` 扩展读取分支。
- **正确去云开关 + 补充 3 个独立云 Origin 拔除（纠正仅改 `getOrcaCloudAuthConfig` 不够的缺陷）**：
  - 将 `profile-cloud-auth-config.ts` 的 `getOrcaCloudAuthConfig()` 改为 `{ configured: false }`（须留意**打包版默认本来是 `configured: true`**）以阻断 `login.onorca.dev` / `relay.onorca.dev`；
  - **必须一并切断 3 个绕过该开关的硬编码独立 Origin**：① `connector.orca.dev`（`src/main/connector-cloud/connector-origin.ts:5`）；② `push.onorca.dev`（`src/main/runtime/push/push-gateway-origin.ts:4`）；③ `share.onorca.dev`（`src/main/artifacts/artifact-cloud-config.ts:3`）；
  - 同期拔除其他出网点与冗余资产：Android `scrcpy-server-download.ts` GitHub 直连（改星芒镜像或内置）、`updater-emergency-policy.ts`/`rollout-flags.ts`、`StarNagService`、`feature-wall` 英文大媒体（迁出混装其中的 Computer Use 权限检测与 Git AI Commit 选择器后再删）、插件市场/图床/Schema/`PostHog`、Chrome 敏感导入器、`dns.google/resolve`（桌面 0 处，仅存于 `mobile/src/diagnostics` 随移动端隔离），以及非中英语种精简（具体节省体积按打包产物实测统计，不依赖文档静算数）。

### 4.3 Orca「双层安全边界」、换皮修正与防回流门禁
- **双层安全边界（M0/M1 硬补齐 Orca 安全债并登记 `AGENTS.md`）**：Orca 原仓库存在 `precheck-runner.ts:167`（`shell: true`）、多处读 `process.env.COMSPEC`、大量未验发送方的普通编辑器 `ipcMain.handle`、`fs:writeFile` / `shell:openUrl` / `app:restartAsAdministrator` 及主窗宽松策略。因此明确确立双层安全红线：
  - **星芒核心域（`electron/` 与画布/支付/提权桥）**：100% 死守既有 **I1–I15** 不变量，0 放宽；
  - **Orca 工作台域（IDE 信任模型 + 6 条强制底线）**：① 消除 `shell: true`（含 `precheck-runner.ts:167`）及危险 `COMSPEC` 拼接；② 高危系统通道（`fs:writeFile`、`shell:openUrl`、`app:restartAsAdministrator`）强校验 sender/路径/白名单；③ 主窗启用严格 CSP 与最小权限；④ 主窗 / `xingmang-canvas://` / 内嵌终端三视图严格物理隔离；⑤ 默认 0 连 Orca 官方云；⑥ 更新器只认星芒 Ed25519 签名；并将「Orca 常规编辑 IPC 例外与孤立通道范围」正式登记入 `AGENTS.md` I4 例外清单。
- **源码硬编码白标修正**：Windows 保持 ASCII `userData`、`model-cache-path.ts` 与 `daemon-host-relocation.ts` 路径常量改为星芒名、`dev-instance-identity.ts` 常量直改 `星芒 AI` / `com.xingmang.ai.manager`、将遍布 `src/main`/`shared`/`renderer` 数十文件（共 6 类深链）的 `orca://` 统一替换为 `APP_PROTOCOL_SCHEME = 'xingmang'` 并与 `0.2.27` 路由合并；改造 `locale-brand-mistranslations.mjs` 防止词表把中文反向替回 Orca。
- **双层 CI 门禁 `verify-brand-scrub`**：同时扫描源码与 `out/`/`dist-canvas/`/`app.asar` 编译产物，阻断黑名单域名/包名、非白名单外链与表层 Orca 品牌泄露。

---

## 5. 星芒中转站零配置无缝接入（双站平权闭环）

### 5.1 统一凭据中枢（零 Key 暴露）与外部 CLI 三层授权边界
- 复用 `0.2.27` 的 AuthFlow，登录后直接进入星芒主界面。使用星芒账号无需手填地址或复制密钥。线路 1 和线路 2 自动故障转移，余额实时同步。只有主动选择自带 DeepSeek 密钥时需要填写一次，见 §5.4。
- 打开支持托管安装的 AI 时，星芒先检测，已就绪就直接打开，缺少工具就按需安装，需要接入星芒时先按 L2 取得授权并配好，再打开。只有需要客户授权、选择来源或处理异常时才提示。一键安装配置应用保留常驻入口，不占最显眼的位置。CLI 安装沿用国内镜像，npm 包与官方源的 SHA-512 对账，按 I1/I8/I9 写入。二级设置保留「切回官方 Claude/Codex 账号」。WorkBuddy 和 Harness 终端的限制见 §5.4。
- [从星芒发起对话](https://github.com/xufei5620/xingmang-ai-manager/pull/2618#issuecomment-8001807944)时，按以下三层规则处理记录、配置和账号。
  1. **L1 由工具保存对话**。从星芒发起的对话使用工具自己的目录。Codex 读 `CODEX_HOME`，未设置时用 `~/.codex`。Claude 读 `CLAUDE_CONFIG_DIR`，未设置时用 `~/.claude`。记录由工具自己写，星芒不改写、不搬动、不删除。要用星芒账号对话，工具尚未接入时先完成 L2，接入成功后再发起。内嵌聊天、编排和终端的托管请求走 §5.2 的本机网关，和无限画布一样，真密钥不出主进程。DeepSeek Harness 只把对话记录放在客户原有的会话目录，密钥、设置和服务商配置另行隔离，见 §5.4。
  2. **L2 接入前先授权，接入后可撤销**。启动后只读探测。安装工具、登录星芒或打开聊天都不代表同意改配置。无论目录为空还是已有官方配置，只有客户主动点击「同时接入外部 CLI」并确认绝对目标根目录后，才复用 `0.2.27` 的 `official-credential-service.ts` 原子备份，按 I8/I9 写入获准的配置。失败时回滚，成功后记录接入时的绝对目录和写后文件版本指纹。面板契约和设置页保留「一键恢复原外部配置」。恢复时禁止套用 `backups.ts:405-422` 按当前 `CODEX_HOME` 重算路径的迁移逻辑。若 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 或实际目录从 A 换到 B，或客户后来改过配置，立即停下提示，不能改写 B 或覆盖客户的新改动。原目录为空时仅清理 `providerConfigPaths` 中受托管的配置文件，界面须写明如何处理 `AGENTS.md` 和留存备份。
  3. **L3 按站点、账号和来源隔离星芒内的会话**。每条会话记录归属和来源引用，不保存明文密钥。星芒账号 `(xm-managed, siteId, userId)`、官方账号 `official`、自带 DeepSeek 密钥三种来源的会话可以并存，包括已登录官方账号且自定义 `CODEX_HOME` 的情形。列表、搜索和续聊都要核对归属与来源。重启后沿用原来源，缺失时提示重新选择，不自动改绑。工具自己的应用不识别星芒账号，切号后仍能按工具自身的筛选规则看到本机其他星芒账号留下的记录。能看到记录不代表可在星芒里用新账号继续。

### 5.2 Orca 侧 3 大接缝与 Claude Agent SDK 8 坑修复
1. **沿用工具目录，配置写入统一走 L2**。关闭 Orca 的 `ClaudeProfileRouter`、Codex 独立托管目录和热切换逻辑，避免覆盖客户的 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME`。切换「星芒 / 官方」和「L2 接入 / 撤销」共用星芒 I8/I9 原子写队列和同一把串行锁。星芒只写客户授权的配置项，Orca 不另写一份。
   - **Harness 的配置与记录分开**。密钥、设置和服务商配置按站点、账号和来源隔离。星芒账号与客户自带 DeepSeek 密钥各用一个固定且不同的服务商编号。续聊同时核对原站点、账号、来源和服务商编号。原来源不可用时提示客户恢复，停止发送，不切换到另一种来源。
2. **主进程本地回环凭据网关（Loopback Credential Broker）**。绑定 `127.0.0.1:<随机端口>`，使用高熵一次性 `session-nonce` 和 `Host` 白名单。Orca 原生聊天、内置终端、多 Agent、AI Commit 等托管调用仅在本次启动时把地址换成本机网关、密钥换成本次会话的转发授权。两项都不写进配置文件。主进程通过 `chat-credential-coordinator` 和 `relay-line-fetch` 选线、代填真密钥，真密钥不出主进程。切号立即撤销旧授权。
   - **Codex 服务商标识**。启动时的 `model_provider` 必须与一键配置写入的名称完全相同，见 `electron/config-files.ts:1704,1768`。按 [Codex 的历史列表规则](https://learn.chatgpt.com/docs/app-server.md)，普通 `thread/list` 默认按当前服务商和交互来源筛选。服务商同名仍须验证原生应用能否列出和续聊，见 §5.4。
   - **从主界面聊到命令行**。星芒主界面复用 Orca 原生聊天，首批接入 DeepSeek、Codex、Claude，托管请求走本地网关。DeepSeek 暂不支持复制到命令行，社区终端默认不安装。使用 Codex 或 Claude 的客户选择「在终端继续」时，复制一份对话到命令行接着聊。副本保留原上下文、工作目录、账号和计费来源，后续消息只追加到副本，原对话不变。上游按钮调用 `runNativeChatCliFork` 从原对话分叉，见 Orca `src/renderer/src/components/native-chat/pane/actions/NativeChatResumeInCliButton.tsx:98–106` 和 `src/renderer/src/components/tab-bar/session-actions/native-chat-cli-fork-run.ts:186–225`。命令行启动前按 §5.4 重新核验来源并取得本次授权，切号后不得借新账号续跑。
3. **关闭海外官方探测 + Claude CLI 环境变量真实边界修复**：禁止后台直连 `api.anthropic.com/api/oauth/usage` 与 `chatgpt.com/backend-api/*`；核实 Orca 源码真实处理为 `CLAUDE_CODE_ARTIFACT`（`claude-artifact-env.ts`）与仅清除被拒绝的 key（`claude-rejected-api-key.ts`——正常态会把 `ANTHROPIC_API_KEY` 当成外部认证标志而非一律剥离）；`skipWebFetchPreflight` 与 `permissions.deny` 属**星芒侧传给 Claude CLI 托管配置/参数的中转保护项**（非 Orca 源码自带规则）。因此融合时由星芒统一在启动内嵌 Agent SDK 前按星芒规则剥离冲突外键 `ANTHROPIC_API_KEY`、清零 `BEDROCK/VERTEX/MANTLE/GATEWAY`、设置 `CLAUDE_CODE_ARTIFACT=0`/`DISABLE_AUTOUPDATER=1`/`DISABLE_NONESSENTIAL_TRAFFIC=1`、写入星芒侧 `skipWebFetchPreflight`/权限保护，Windows **必须传原生 `claude.exe` 而非 `claude.cmd`**（防 `cmd.exe` 命令注入违背 I1）；云端语音端点改走星芒中转 `/v1/audio/transcriptions`。另单列 SDK 商业条款、随包分发、本地认证与代结算边界，维持“剥离该 SDK 后其余能力独立构建运行”的离线验证。

### 5.3 双站（`new-api` vs `sub2api`）真实差异排查与平权实现
- 源码核实表明 `0.2.27` 中 `solov-api`（`api.solov.cc`）视频生成被 `bootstrap/ai-services.ts` 硬编码禁用、全仓未接 `/v1/audio/speech`、且 `sub2api` 缺少 `GET /api/user/models?group=`、价目接口与 `X-Oneapi-Request-Id` 对账；同时 `sub2api` 余额不足返 403 `billing_error` 会被 `infinite-canvas` 误判为 `MODEL_AUTH`；另外 **`sub2api` 用量记录本身已直接返回美元实付 `actual_cost` 与倍率前费用 `total_cost`（`sub2api-relay-backend.ts:113-122`、`UsageDetails.tsx:56-95`），不应强绑余额查询才能换算显示，且实付严禁用 `total_cost` 兜底**。
- **平权实现规范**：
  1. 开工前（M0 `09-sub2api-parity-recon.md`）先只读实测确认 `xm.solov.cc` 与 `api.solov.cc`（含各自线路 2 `xm-direct`/`api-direct` nginx 白名单）对 `/v1/videos`、`/v1/audio/speech`、`/v1/images/edits` 及 `chat/completions` 音频模态的放通情况；**并同步只读核验定制版 `xm.solov.cc` `/api/log/self` 返回的 `id` 字段语义（数据库主键 vs 展示序号）、`request_id` 筛选与 `total` 行为，以及异步视频任务的预扣、补扣（差额结算）与失败退款是否复用提交 `request_id` 还是按 `task_id` 生成新请求号及对应日志 `type` 枚举，以及用户接口实际可见的稳定任务关联字段（同步核对客户端解析层 `new-api-client.ts:2142-2196` 补齐提取 `other.task_id` 等关联字段，不可沿用静默丢弃逻辑）**；
  2. 客户端全面摘除对 `solov-api` 的硬禁用，为 `infinite-canvas` 代理桥统一接入 `classifySub2apiBillingFailure` + `classifyRelayQuotaFailure` 错误归类，并在双站各自校验 `openai-image`（`image[]`/`output_format`）与 `openai-chat-image`（`extra_body.google.image_config`）参数适配；在 **`usage-ledger` 构造账本行边界**直接保留可空 `actualCostUsd`、`totalCostUsd`（单列倍率前费用）与 `billingType`（**严禁先压平为标量 `quota`**），对 `sub2api` **实付栏仅读取有效 `actualCostUsd`**（`0` 显示 `$0.00`，缺失留 `null` 显示 `—`，**严禁用倍率前费用 `totalCostUsd` 兜底**），同步标明「订阅额度」vs「账号余额」扣费来源（绝不把订阅消耗解释为现金余额扣款），彻底与余额查询解耦并拆开 `costAvailable` 与 `scanTruncated`（5 笔对照：仅倍率前 0.75、余额实付 0.75、订阅抵扣 0.75、实付 0 且倍率前 0.50、双缺失，在余额成功/失败两态下均显示「`—`、余额 `$0.75`、订阅 `$0.75`、余额 `$0.00`、`—`」，均不报扫描截断）；
  3. **`new-api` 防 429 护栏**：所有目录查询必须走 `GET /api/user/models?group=`，**严禁**让多 Agent 或画布扫描触发消耗 `CriticalRateLimit`（20 次/20 分钟封 IP）的 Key 明文接口；`sub2api` 侧加分组模型本地 TTL 缓存 + 单分组签发防抖锁；
  4. 界面严格按 **「当前账号实际可用模型 ∩ 该站已验证通过的协议族」** 动态亮灯：未上音频模型时自动隐藏「音频创作」Tab，一旦中转站上线并更新云端能力表，老客户端免升级自动亮灯生效。

### 5.4 Orca 配置与星芒的分工

[原有工具范围](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7984226595)与 [12 月 23 日的产品定位](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7996350498)一起执行。客户在 Orca 选中 AI 后，星芒先检测，按需补齐允许安装的组件，经 L2 授权后完成所需配置，再打开该 AI 的界面或命令行。平时不打扰，只有需要客户处理时才提示。一键安装配置另有常驻入口，不占最显眼的位置。保留 Orca 的主要本地工作台功能，其他功能尽量保留。对绑定的工具，Orca 设置不再提供任意地址或密钥输入。客户仍可从星芒二级设置切回支持的官方账号。

**首页新对话的默认厂商**。首页依次列出 DeepSeek、Codex、Claude。优先使用当前账号已选的默认厂商。未选过时，内置默认值明确设为 DeepSeek，不随列表顺序变化。仅仅没安装仍选 DeepSeek，提示安装。只有确认当前账号没有可用的 DeepSeek 型号、客户也没填自己的密钥时，才在未选过的情况下改用第一家可用的厂商，并说明原因。此时仍列出 DeepSeek，允许客户填写自己的密钥。尚在检测或检测失败时不推断为无型号。换号后按各自的选择判断，已有对话始终沿用原厂商和收费来源。

下表按 [Orca v1.4.316](https://github.com/stablyai/orca/tree/2c4d6387ff75d332e5c5189f6b1e575cd877dfef/src) 和 [星芒 0.2.27 开发基线](https://github.com/xufei5620/xingmang-ai-manager/tree/6e09093843d5275c1f1be7c61cb217adc6366fc4) 核对。Orca 路径相对 `src/`，`M/` 代表 `main/`，`R/` 代表 `main/runtime/`，`T/` 代表 `renderer/src/`，星芒的 `electron/` 路径从仓库根算。验收列是 1.0 要通过的用例。

| Orca 现状和依据 | 1.0 改动 | 受影响的主要功能 | 怎样验收 |
| --- | --- | --- | --- |
| Claude、Codex 各管选用账号，Grok 另查状态，支持自动切换的提供方由适配器调度。`M/claude-accounts/selection/claude-account-selection.ts:216–260`、`M/codex-accounts/account-management/codex-account-selection.ts:157–223`、`M/grok-accounts/status.ts:7–36`、`M/providers/accounts/automatic-switch-adapter.ts:25–34` 与同目录 `automatic-account-switch.ts:94–130,212–226,264–276` | 托管工具统一走星芒登录和显式切号，停掉原账号页、后台换号和未经授权的配置接管。站内换线沿用同一来源 | 登录、切号、额度耗尽后的续聊 | 账号 A 余额不足不借 B 或官方账号发送。切 B 后旧任务不串号，重登 A 能续聊。切官方不改原登录 |
| 自定义命令、参数和环境分别可配。`shared/settings/global-settings-types.ts:378–394` 的 `agentCmdOverrides`、`agentDefaultEnv`，`T/components/settings/agents/launch/AgentLaunchSettingsCatalog.tsx:277–299`、同目录 `HostAgentEnvironmentEditor.tsx:87–131` | 保留不改变来源的参数、环境和工作目录。绑定工具由主进程确定程序与连接配置，旧覆盖项不能替换它们。冲突时提示，保留原设置 | 聊天、终端、项目级启动偏好 | 给各入口设置冲突项和普通自定义项。前者不能换站，后者照常传递，不改用户文件 |
| 部分 CLI 有内置安装器和更新计划，其他工具提供启动命令。`M/managed-agent-cli/managed-agent-cli-registry.ts:32–44,162–194`、`M/agent-cli-update/agent-cli-update-plan.ts:71–87`、同目录 `agent-cli-update-agents.ts:293–312`、`shared/agent-session/lifecycle/launch/agent-session-setup-commands.ts:13–33,129–149` | 托管工具的引导、设置、首次启动和更新共用星芒安装队列。先检测再补缺，已有可用工具不重装，保留官方登录，需要接入时先按 L2 确认。npm 包走镜像也要与 npm 官方 SHA-512 对账，Windows Grok 沿用签名原生包。见 `electron/cli-install-service.ts:520,565–595,1614–1624,1648–1653`、`electron/platform-capabilities.ts:65–79` | 安装、更新、首次打开 | 洁净机可以装，部分安装不重复下载，双击只执行一次。校验失败保留原版本。已装路径、版本和来源在各入口一致 |
| 原生聊天有模型目录，Claude 另有探测。`M/native-chat/agent-model-catalog/agent-model-catalog-service.ts:124–145,180`、`M/claude/model-catalog/claude-model-catalog-probe.ts:221–269,286–292` | 星芒会话只列本站账号可用且工具支持的模型，官方会话沿用官方来源。切号重取，失效选择明确提示 | 选模型、换模型、恢复上次选择 | A、B 模型清单不同，切号不显示上个账号专属模型，缺少原模型不静默换源 |
| 提供方额度进入状态栏。`M/rate-limits/service/rate-limit-service.ts:254–270`、`T/components/status-bar/usage/StatusBarProviderSegment.tsx:253–283,336–347,391–425` | 托管用量按工具显示 Token，余额取当前星芒账号，保留刷新和用量明细。官方、自带密钥另标来源 | 余额、用量、充值 | 刷新与切号后只显示本账号余额。余额未知显示待更新，外部计费不记星芒扣费，本地统计与账单分列 |
| 历史对话可生成续聊命令或恢复原生会话。`shared/ai-vault/resume/ai-vault-resume-command.ts:23–67`、`T/lib/agent-session/open/activate-ai-vault-structured-session.ts:94–132` | 保留 `ai-vault/` 的搜索和续聊，按 §5.1 的 L3 核对站点、账号和来源，不能把原生目录中的全部记录归给当前账号 | 历史搜索、跨重启续聊 | 同一项目三种来源的会话重启后各回原来源。换站、换号或凭据失效不借用当前默认值 |
| SSH 和项目 WSL 与本地原生会话分路。`shared/agent-launch/choices/structured-native-chat-launch-route.ts:76–121` | 保留文件、终端和远端工作区，托管 AI 启动前验证对应主机能否到达本次会话的本地转发，见下文 | SSH、WSL、远端自动化 | 分别验证连通和断开。断开时停止托管请求，仍可用普通终端，不在远端文件留下真密钥 |

#### 工具范围

星芒负责 **Claude Desktop、Codex 桌面端、Antigravity 的安装和配置**。检测时区分「未检测到」「检测未完成」「已装且用官方账号」「已接星芒」。保留原账号和自定义设置，写入外部配置仍须走 L2。各平台支持范围按实测列出，未核实不显示可安装。四家桌面客户端的 Linux 支持范围和验收见 [M0-13（#2615）](https://github.com/xufei5620/xingmang-ai-manager/pull/2615) §7.5 第 13 项。

- Claude Desktop 沿用安装与换线服务，见 `electron/external-client-runtime.ts:1245–1257` 和 `electron/external-client-route-service.ts:617–628`。Codex 桌面端与 CLI 共享配置，见 `electron/codex-desktop-service.ts:3399–3405`、`electron/config-files.ts:4900`。
- Antigravity 按所选来源配置，选 Google 官方登录时不签星芒密钥，见 `electron/antigravity-service.ts:848–855,865–915,953–972`。
- **WorkBuddy 只识别和配置，不提供安装和下载入口**。客户自行装好后，星芒识别已有客户端，按 L2 授权为当前账号配置。见 `electron/external-client-runtime.ts:307–313,1002–1011`、`electron/external-tool-config.ts:479–486`。
- Orca 目录里暂时不能绑定星芒的约四十种工具保留，收进「更多工具」，逐项注明「使用该工具自己的账号，不扣星芒余额」。保留原启动方式，不给它们注入星芒凭据。实际数量随目录和平台变化，不按有无内置下载按钮判断能否绑定，见上表的 CLI 注册表和启动命令。

#### 项目内派任务

- **安装和卸载**。在安装配置工具时一并安装 Orca 的 `orchestration` 技能。写入外部配置前仍须取得 L2 授权。遇到客户已有的同名技能时保留原件。卸载时只清理能确认由星芒安装且客户未修改的那份，无法确认归属时保留。
- **默认权限**。1.0 的原生聊天默认「每次询问」，终端沿用工具自己的默认设置。只有客户主动调整才能放宽权限。星芒不沿用 Orca 的完全访问默认值，见 `shared/settings/default-global-settings.ts:260`。
- **子会话权限**。子会话的实际权限不得高于主会话。原生聊天按主会话当前权限限制子会话，见 `R/rpc/methods/orchestration/worker/start/worker-chat-permission.ts`。主会话开在终端里、使用工具自己的权限设置或无法确定可继承的权限时，子会话一律按「每次询问」启动。工具无法满足限制时暂停该任务，告诉客户原因。
- **谁能批准**。子会话需要批准时，只能由客户同意。主会话的 AI 可以拒绝，不能代替客户同意。`orchestrationCoordinatorApprovalsEnabled` 保持关闭，界面不提供开启选项，旧设置也不能放开代批。派任务和交回结果的具体流程见 [M0-15](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8007107495)。

#### 对话保存后，在哪里能看到

星芒只列出当前站点和账号下相应来源的对话。切换星芒账号不会清理工具自己的历史，原生应用仍可列出这台电脑上不同星芒账号的记录。实际显示范围取决于工具的目录、项目、服务商和会话类型。桌面端与命令行的互通情况以 [M1-02a 真机核对](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8001808307)为准。

- **Codex**。从星芒建一条对话，目标是在同一 `CODEX_HOME`、同一服务商下，Codex 桌面端和命令行都能看到并接着聊。分别核对列表和续聊结果，不能只凭目录中有记录就判定通过。
- **Claude**。[Claude Desktop 的侧边栏](https://code.claude.com/docs/en/desktop)列出它自己的对话。命令行创建的对话先在终端关闭，再到 Desktop 本地会话用 `/resume` 查找。[Claude Agent SDK 保存的对话](https://code.claude.com/docs/en/sessions)不保证出现在 `/resume` 列表中，可在命令行用 `claude --resume <会话编号>` 按编号恢复。列表可见性和按编号恢复分别以 M1-02a 实测为准。
- **DeepSeek Harness**。目标是让[官方桌面端](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/apps/desktop/README.md#L392)能列出并打开星芒发起的对话。启动前先确定客户原有的会话目录，设了 `DSH_HOME` 就用 `$DSH_HOME/sessions`，否则用 `~/.dsh/sessions`。只将对话记录写到这里。[M1-02b 的 Windows 命令行验证](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-8005315354)确认，在默认和自定义目录中，文字对话都能列出并在原来源下续聊。图片文件仍在隔离目录，外部工具打不开对话里的图片。界面提示「图片只在星芒里能看」，不扩大共享目录。官方桌面端的列表和打开行为仍待验证。若真机无法在保持配置隔离的前提下互通，记录退回按账号和来源分目录，界面明确提示「这些对话在 Harness 官方桌面端不可见」。

#### 一个绑定入口，五条启动路径

星芒主进程统一解析本次会话的来源、执行主机、工具和账号。星芒托管取所属站点和允许运行的模型，自带密钥与官方账号使用各自的来源。合并默认设置、项目参数和调用方环境后，在实际启动前核对有效配置，绑定项优先，覆盖不了的冲突就停下说明。给内嵌工具的只有 §5.2 的本机转发入口和本次授权。重用会话时即使不拉起新进程，也要在发送前核对来源和账号。切号使旧授权失效，正在排队的任务不得借新账号继续。

现有 `R/agent-session/environment/structured-agent-launch-env.ts:42–68` 的 `structuredAgentLaunchEnv` 合并代理、工具设置和宿主账号环境。同文件的 `structuredAgentSettingsEnv` 传入空账号，`R/agent-session/launch/structured-agent-launch-support.ts:150–196` 还会分开准备账号目录。不能把一次环境合并当成全部路径已绑定。

| 入口 | 当前是否经过上述函数，在哪接入 |
| --- | --- |
| 原生聊天 | 新建普通会话直接调用，见 `R/session-tabs/chat/structured-session-create-support.ts:175–206`。另一个环境回调只对 `isTuiAgent` 成立时调用，见 `R/agent-session/installation/runtime-structured-agent-host.ts:87–91,113–116`、`R/agent-session/environment/structured-agent-shell-environment.ts:273–279`。分叉在 `R/session-tabs/chat/structured-session-create-support.ts:124–140` 另走分支，继承原会话的账号目录、选项和参数，见 `M/native-chat/agent-session-wire/acquisition/structured-agent-session-fork.ts:39–51,66–72,91`。新建、分叉、恢复及换模型都要复核来源，尤其要验证分叉后切号再首次发送 |
| 内置终端 | 按终端启动计划执行，不经过聊天的环境合并。现有调用方环境可以后写，见 `shared/agent-launch/startup/agent-startup-plan-inputs.ts:80`、`R/terminal/launch/runtime-agent-terminal-startup.ts:144–194`。在创建智能体 PTY 前核验最终命令和环境，普通终端照旧 |
| 定时任务 | 新建按聊天或终端分流，只有走上述原生聊天创建的分支经过。复用已有会话可直接发消息，见 `M/automations/launch/automation-chat-agent-launch.ts:64–81`、同目录 `automation-chat-session-reuse.ts:23–95` 和 `automation-terminal-launch.ts:51–60,132–142`。每次触发重新核对，来源不可用时等待处理 |
| 多 AI 协作 | `R/rpc/methods/orchestration/worker/start/placement/worker-surface-factory.ts:47–81` 分别创建原生会话和终端，后者不经过。旧远程路径 `R/orchestration/legacy-remote/federated-worker-agent-launch.ts:194–198` 走终端。每个参与者按自己的工具和来源核验，失败不借同组其他账号 |
| AI 写提交说明 | 单独准备文本生成环境，不经过聊天入口。见 `R/integrations/git/runtime-git-generation-commands.ts:86–129`、`M/text-generation/execution/commit-message-agent-environment.ts:113–173`。本机与 WSL 在生成前接入，保留当前直接 SSH 路径的不可用提示 |

#### SSH 与 WSL 的转发范围

§5.2 的 `127.0.0.1` 只在对应网络环境内可见。SSH 远端连到的是它自己。[微软对 WSL 联网的说明](https://learn.microsoft.com/en-us/windows/wsl/networking)区分默认 NAT 和镜像网络，后者可以通过 `localhost` 访问 Windows 服务。配对主机另走自己的运行时，不能套用本机结果。下列可用性和断线行为均待实测，任何方案都不把真密钥写到远程电脑的文件里。

| 做法 | 适用条件及风险 | 建议 |
| --- | --- | --- |
| 复用本机转发 | WSL 实际可访问本次回环入口。网络模式和系统策略变化会使之前的结果失效 | WSL 优先。启动前验证本次会话，断开后重新验证 |
| 通过已获授权的主机连接转发 | SSH 或无法直连的 WSL 需支持独立通道。远端可能禁用转发，意外断线可能留下旧通道 | SSH 首选试验方案。仅对本次工具开放，断线、切号或关闭即失效。服务端限制和配对运行时支持待核实 |
| 暂停远端托管 AI，保留原工作区与终端 | 路径不可验证时只能在本机重新启动，部分自动化会暂停 | 作为兜底，明确提示用户，禁止自动改走官方账号或扩大本机监听范围 |

#### DeepSeek Harness 的来源、安装和验证

- **原来怎么运行**。Orca 有适配器，仍须另装 [`@deepseek-ai/dsh`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/apps/cli/package.json#L1-L4)。Orca 接受的最低版本是 0.2.0。聊天使用 `dsh --profile acp`，终端命令是 `dsh-tui`，见 `M/dsh/dsh-acp-launch-spec.ts:108–120`、`shared/agent-launch/catalog/acp-chat-command-display.ts:9–11`。原设置只用 DeepSeek 密钥查余额，见 `T/components/settings/accounts/usage/DeepSeekAccountsSection.tsx:135–144`、`M/rate-limits/providers/deepseek/deepseek-fetcher.ts:101–114`。
- **聊天与终端分开检测**。默认只安装 DeepSeek 官方的 `@deepseek-ai/dsh`，即可使用原生聊天。终端另需 [`@deepseek-harness-tui/dsh-tui`](https://www.npmjs.com/package/@deepseek-harness-tui/dsh-tui)，这是[社区作者 ccch1mneyyy 的作品](https://github.com/ccch1mneyyy/dsh-TUI)，见 `shared/agent-status/process/dsh-launch-command.ts:1`。客户主动选择 Harness 终端后，安装界面须写明「社区作品」，经客户确认才安装。Orca 的默认终端设置不算客户确认。
- **社区组件的安装和授权**。单独锁定 `dsh-tui` 的版本，安装前与 npm 官方源的 SHA-512 对账，校验失败不安装，不自动升级。组件只能拿到 §5.2 网关签发的本次会话转发授权，拿不到客户自带的 DeepSeek 真密钥。无法保证隔离时先不开放终端，原生聊天照常使用。
- **终端单独验证**。实际启动 `dsh-tui .`，验证来源、隔离目录和续聊，不能用无界面用例代替。见 `shared/agent-launch/catalog/tui-agent-config.ts:317–321`、`shared/agent-status/process/agent-node-package-entrypoints.ts:10` 和 `R/rpc/methods/orchestration/worker/start/launch/worker-agent-host-preflight.ts:141–145`。
- **费用由谁结算**。默认用星芒当前账号，按本站模型和余额结算。客户也可选「自己的 DeepSeek 密钥」，只填一次，选择和续聊时均写明「由 DeepSeek 收费，不扣星芒余额」。不生成星芒扣费记录。**Nova 建议，待定**，当前账号没有可用 DeepSeek 型号时，Harness 只显示「填自己的密钥」。两种来源之间不自动切换。
- **一次输入，按会话使用**。主进程按归属加密保存客户密钥。界面只返回是否已配置，日志、诊断、启动参数和子进程配置文件不含明文。只在启动 Harness 时授予本次会话使用权，仍由 §5.2 的本机转发服务代填真密钥。沿用 [04 的归属与隔离目录](https://github.com/xufei5620/xingmang-ai-manager/blob/69a20d94/docs/1.0/04-storage-and-i8-contract.md#L18-L35)，为每个站点、账号和来源设置独立的 `DSH_HOME`，存放各自的设置和服务商配置。不读取或改写客户原有的 Harness 密钥、设置及服务商配置。参考 `M/dsh/dsh-acp-launch-spec.ts` 的 `dshSessionFolderArgs`，用 `--patch` 仅指定上文确定的会话记录位置。Orca 现有的临时会话用法不能证明桌面端可见。各启动方式能否完整使用本机转发待核实，未验证通过的方式明确提示不可用。
- **文件和命令的权限**。Harness 现有的 [`workspace-write` 预设](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/bundle/base/cordis.patch.yml#L256-L294)允许直接修改项目内的文件。1.0 选择「每次询问」时改用只读加询问，在真机上验证改文件、运行命令前都会询问，拒绝后不写入、不执行。做不到时不能标「每次询问」，应显示「项目里直接改，超出范围才问」。需要「每次询问」的子会话也不能降为这一档。
- **锁版本与运行时**。安装清单固定经验证的推荐版本、启动方式和包摘要，不追 `latest`。[0.3.0-rc.4 的 Node 要求](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/apps/cli/package.json#L194-L195)为 `^24.22.3 || >=26.13.1`。这是核对版本，最终推荐版待三平台验证后锁定。Mac、Linux 的 24.22.1 要升级，见 `electron/macos-node-runtime.ts:60`、`electron/linux-node-runtime.ts:55`。Windows 也按同一版本条件检查。星芒默认关闭 Harness 使用统计，核验 [`DSH_TELEMETRY_DISABLED`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/apps/cli/src/profile-boot.ts#L333) 在实际启动配置下生效。
- **分别测三条路径**。用不同假值预置已保存的设置、启动环境、项目和隔离目录的 `.env`。① 从 0.2.1 系列起，[有存储的模式](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.1-alpha.3/packages/credentials/credentials-local/README.md#L69-L81)优先使用已保存的密钥。验证隔离后旧值不会接管，冲突无法排除时停止。② [无界面模式](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/bundle/headless/README.md#L56-L60)不读已保存密钥，依次使用启动环境、项目、隔离目录。验证显式授权优先，缺失或过期时不借用项目值。③ Orca 实际启动的是 [ACP 配置](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/bundle/acp-app/README.md#L29)，须另验选用的提供方、模型、转发地址、重启续聊和统计开关。三条路径均用模拟服务验证请求来源与界面标注一致，不发真实付费请求。

#### 旧版 Codex 的「DeepSeek 开放平台」怎么处理

只影响 0.2.25 起通过星芒在 Codex 选择「DeepSeek 开放平台」并填写自带密钥的客户。CLI 和桌面端共用配置，一起处理。选官方、选当前账号、用当前账号选择 DeepSeek 型号都不迁移。依据为 `CHANGELOG.md:1189,3153–3168` 与 `docs/CODEX-ACCOUNT-CONFIG.md:77–82`。

1. 1.0 去掉 Codex 新设该来源的入口。升级不自动写入，首次打开时只读识别。保留 `codexDeepSeek`、`isOwnCodexDeepSeekEntry` 和旧配置清理逻辑，见 `electron/config-files.ts:1320–1331,1676–1677,1829–1840,4874`。地址匹配只能判定来源，不能证明是星芒所写。星芒旧版用 `manual` 标记手动配置，见 `electron/config-save-service.ts:1841–1863`、`electron/tool-config-ownership.ts:43–49,68–81,133–136`。须核对匹配的手动记录和文件指纹，仍无法证明是星芒所写的就不迁移。手动记录不证明密钥属于当前星芒账号，搬入前请客户确认接收账号。客户按 DeepSeek 脚本写的配置、手改后无法确认归属的文件都保持原文。
2. 首次识别后只问一次。**搬到 Harness**，把自带密钥交给主进程加密保存，今后在 Harness 用，由 DeepSeek 收费。**Codex 改用当前账号**，先说明会扣星芒余额且同时影响 CLI 与桌面端，确认后再按 L2 切换。**先不动**，保留旧配置，稍后可从设置继续。搬密钥不授权切换 Codex 的扣费来源。任何外部改写都另按 L2 确认范围，失败恢复，不能留下一半新一半旧的配置。
3. 升级时不改 `xingmang-config-deepseek.toml`，保留兼容读取能力。明确切换回当前账号时按原有逻辑创建或更新这份快照，见 `electron/config-files.ts:1255–1276,2125–2128,2377–2415`。这个快照不包含一份独立的密钥备份。退回 0.2.28 时验证旧版能识别、选回并使用该来源，原密钥不在时由客户重新填写。验证官方脚本配置、未授权的外部目录和其他来源在升级及退回前后逐字节相同。

---

## 6. 新无限画布融合、云端协议表与场景模板引擎规格

### 6.1 嵌入方式与 I15 安全隔离
- **应用范围**。无限画布是星芒主界面中的独立应用。各项创作功能在画布应用内细分，具体分类和布局以 Alex 选定的界面为准。切换到 Orca 或一键安装配置再回来，未保存的草稿仍可继续编辑。
- **物理隔离容器（守住 I15）**：严禁把画布直接混编进主渲染 DOM；必须采用独立 **`WebContentsView` + 独立 origin（`xingmang-canvas://`）+ 独立 `canvas-preload.ts` + 严格 CSP**，渲染层 `window.xingmang === undefined`；协调主窗口下拉/模态/设置的 z-order 遮罩（补齐缺失遮罩点）与输入快捷键（不抢画布 `Ctrl+V`/`Cmd+Z`/滚轮缩放）。
- **彻底清杂、模型脚本 `new Function` 红线与主题修复**：去掉 `channel-sponsors.ts` 12 家竞品赞助商（README 另列代表赞助商）、`apps/web`（百度/GA 埋点）、7 个 GitHub 提示词源、远程插件市场与 WebDAV/S3；核实 `packages/model-runtime/src/script.ts:234` 直接使用 `new Function` 执行用户可编辑模型脚本且触达 `apiKey`/`baseUrl`，**严禁将该动态脚本搬入主进程执行（守 I15 红线）**——主进程仅允许运行静态预置协议族适配器注入凭据，自定义调用脚本必须在无 Key 隔离沙箱内执行或直接禁用；同步修正主题首屏闪白/割裂——除补上 `-v1` 缓存键外，因 `use-theme-store.ts:8` / `themes.ts:10` 读取字段实为 **`baseTheme`**（非 `state.theme`），须联动修正注入字段并走宿主桥主题广播。

### 6.2 账号隔离存储与非 C 盘大素材防呆
- **废除浏览器 IndexedDB 与上游明文 HTTP 服务（自研多租户封装）**：上游 `FsStorage`（`packages/server/src/storage/fs-storage.ts:64`）本身仅是单工作区实现、无 `realm/user` 分层；**由星芒在主进程 IPC 封装自研多租户存储层**，持久化物理路径定为 **`<customRoot>/<realmId>/user-<userId>/...`**（明确拆开 **持久化归属键 `(siteId, userId)`** 与 **会话执行租约 `(siteId, userId, sessionRevision)`**——切换同数字 `userId` 跨站不撞目录，重登 A 可找回原草稿与作品，但 A 前次登录积压的副窗口恢复、延时回调与待审批请求在 B 登录及 A 重登时执行次数必为 0，需当前会话重新授权），切号释放 `.canvas.lock` 并刷新隔离作用域的 `device_preferences`。
- **非 C 盘引导与 I8 边界兼容**：
  - 首次使用引导一键推荐空间最大的本地非 C 盘（如 `D:\星芒AI素材`）；
  - 手动选目录强校验 **4 大防呆规则**：选盘根目录自动建专属子目录、硬拦截 U 盘/移动硬盘、预警百度网盘/OneDrive/iCloud 同步盘、温和提醒桌面/文档仍在 C 盘；严禁指向软链/重解析点或网络共享盘（守 I8）；
  - 更改存储目录时默认自动执行跨盘校验搬家（保留多根只读回退栈与 `.xingmang-media-root.json` 标识，防卸载重装或盘符漂移后丢图）。

### 6.3 云端动态能力表 & 纯数据场景模板引擎 & 增值功能
1. **主进程固化强类型协议族 + `model-capabilities.json`（纠正上游能力误写 + 1.0 视频硬边界）**：
   - **上游 `infinite-canvas v1.1.0` 能力核实纠偏**：上游源码无时间轴、无 MP4 编码（仅支持项目 `.zip` 导出与插件 `MediaRecorder` 录 WebM），也无云端/ONNX 超分（`canvas-node-upscale-dialog.tsx` 仅浏览器端 Canvas 插值 `1K/2K/4K`）；**120 MB 大素材上传超时、Clash Fake-IP `198.18.0.0/15` 放行与 `/content` 兜底下载均属星芒 `0.2.27` 已有能力**，将由星芒侧主进程直接承接固化进 4 套强类型执行器（Chat/Multimodal、Images、Audio Speech、参数化异步 Video，不含 `new Function` 脚本）。
   - **V1.0 视频交付硬边界**：`1.0.0` 已移除旧 `canvas-v2`（不再在 1.0 保留多段离线拼接界面）且原生合片器 `xingmang-compose.exe` 排入 `1.1`，因此 **V1.0 仅支持单段 AI 视频生成、首尾帧/图生视频、抽帧与单段 MP4 下载保存，不包含多段离线时间轴拼接、顺序调整与裁剪导出成片**（该能力明确归属 `1.1` 验收）。
   - 云端 `model-capabilities.json` 强制使用 `XINGMANG_UPDATE_SIGNING_KEY` **Ed25519 独立域分离头验签 + `issuedAt` 防回放**（沿用 `acceleration-online-nodes.ts` 机制），仅允许声明模型与**封闭协议族枚举**绑定、参数范围、`costTier`、站点适配与 `minAppVersion`，**严禁下发自定义任意 URL 或脚本表达式**；验签失败按条目/整表安全退回随包兜底快照。
2. **「星芒场景模板引擎」（纯数据声明式 JSON，零 DSL 注入风险）**：
   - 同样走 Ed25519 验签（`xingmang-canvas-templates/v1`）+ 硬编码节点数/并发上限 + 受控预览图策略；
   - 仅支持 `meta`（名称/分类/逻辑能力 ID）+ `slots`（4 种静态表单控件 `image/text/select/ratio`）+ `graph`（标准画布 JSON + `{{slot.<id>}}` 占位替换），用户应用模板后仍可在画布内自由微调；
   - **V1.0 首批内置「电商商品宣传图（参考图 + 自有产品图双槽）」模板**（结合 `canvas-reference-order` 与逻辑能力 ID 解析）。
3. **本地 ONNX 4 倍免费放大（复用星芒 `0.2.27`）& 画布 MCP 闭环**：
   - 上游 IC 仅含浏览器 Canvas 插值（`canvas-node-upscale-dialog.tsx`）；**本地 ONNX Real-ESRGAN 2x/4x 免费放大能力直接复用 `0.2.27` `image-upscale.ts`**，画布提供「本地免费 4x 超分（星芒底座）」与「云端精修放大」双选项；
   - 画布 MCP 以**粗粒度安全原语（读上下文 / 套模板建图 / 批量改图 / 执行导出）**接入 Orca 共享本地中继，任何触发付费生成的调用强制过主进程扣费确认与单会话硬预算熔断（严守 I15 防间接提示词注入刷费）。

---

## 7. 高权限安全、离线语音、防呆扣费与视觉规范

### 7.1 Computer Use 安全架构与 V1.0 实测路线
- **Windows 端彻底剥离木马特征与连坐风险**：
  - 主安装包 `Setup.exe` 与主进程内 **0 电脑操控原生二进制**；移除 Orca 原生 `runtime.ps1` 的 PowerShell 动态编译和 **PPID 伪造（`explorer.exe` 父进程欺骗）**；
  - 网页自动化优先路由 Orca 内嵌浏览器 CDP（0 系统注入、0 报毒）；原生桌面操控由独立、**无网络栈**、**UI Automation COM 优先**、纯本地 `stdin/stdout` 通信的轻量执行器 `xm-cu-agent.exe` 承担；首次开启时按需从 Ed25519+SHA-256 校验源下载，并以内测冻结的单一固定哈希提前提交 Microsoft Defender / 360 / 火绒免费误报白名单通道。
- **操作可信护栏（Win & Mac 共用）**：
  - 默认关闭、首次显式授权；Windows 管理员提权运行态下默认禁开（对标 `codex-remote` 边界）；
  - 操作进行时屏幕顶部常驻 **红色 `ESC 立即接管` 急停悬浮条**（`< 300ms` 中断）；
  - **三层金融/密码窗口黑名单**（进程名/BundleID 黑名单 + 前台窗口/网址敏感词正则 + OS 密码输入框属性 `UIA_IsPasswordPropertyId`/`AXSecureTextField` / UAC 锁屏），命中时 100% 截停截图与键鼠注入，并向用户弹出**正向安抚气泡**（“🛡️ 已自动保护隐私：检测到支付宝/网银/密码框，已闭眼暂停，切回工作窗口点击继续”），同步支持按目标应用白名单授权。

### 7.2 本地离线语音（已拍板方案 A：COS 私有桶 + 票据为主 / R2 兜底）
- **引擎打包规范**：将 `@transcribe-cpp` + `koffi` 随主安装包打包并用星芒证书重签（macOS 防止被 Library Validation 杀掉，`koffi` 需 `allow-unsigned-executable-memory`；Windows 随带 `msvcp140.dll`/`vcruntime140*.dll >= 14.40`；压缩后净增约 Win 14~18 MB / Mac 2.6~3.5 MB）。
- **241 MB 模型托管与下载器必改修复（方案 A）**：
  1. 主源复用 `0.2.27` 成熟的 **`desktop-bucket-ticket.ts`** 向 **腾讯云 COS 私有桶** 请求 6 小时有效签名下载链接（国内 5~15 秒满速、零公有桶盗刷风险、单付费客户终身仅约 ¥0.08~0.12）；降级兜底走 **Cloudflare R2 自定义域名**；落盘后强制校验客户端硬编码 `SHA-256`。
  2. 修复 Orca `model-manager.ts` 重试/重启即 `rmSync` 清掉已下 `.part` 的致命 Bug；镜像/内置 `silero-vad-v6.2-F32.gguf`（1.24 MB）消除第二个 HuggingFace 隐蔽请求；补齐 `Accept-Encoding: identity`、`Cache-Control: no-store`、`If-Range` 与中国大陆 SSL/代理错误码重试。
  3. 下载存入用户选定非 C 盘共享模型目录（先问后下、展示预计体积与进度、可暂停、支持边下载边先打字）；打通狭义 I15 语音事件桥接画布输入框。

### 7.3 分级「余额使用确认」卡、遥控与三合一诊断包
- **余额使用确认卡（禁绝笼统“不扣费”承诺，强制 4 态精准表达与防重发熔断）**：
  - 卡片标题统一为 **「余额使用确认」**，写明任务内容、**人民币估算费用**、**余额扣前/扣后对比**，明确说明 **“从星芒账户余额扣除，不额外扣微信/支付宝”**，附“单次 Agent 自动任务最高花费封顶”滑块；主进程增设防提示词注入化整为零的**会话/小时硬预算熔断**。
  - **失败与断网严格分 4 态展示与控制（严格区分本地 `requestId` 与响应头 `x-oneapi-request-id`）**：
    1. **未提交**（发前参数校验失败、输出目录可写性与 `unconfirmed` 请求记录落盘任一失败、发前 402/403 明确余额不足）：提示「请求未提交，本次未扣费」，**彻底取消 `0.2.27` `ai-video-service.ts:942-957` “`markUnconfirmed` 写失败仍放行发包”行为**——记录不可持久化时严禁发出生成 `POST`（模拟 POST = 0），仅在确未出网时允许重试；
    2. **明确失败与 NEW 站查账严格确认（撤销 `logId` 伪去重，按同步/异步拆清可证明完整账单校验）**：上游 `new-api`（`rc.24`/`rc.45` `GetUserLogs -> formatUserLogs -> assignDisplayLogIds`）会将日志 `id` 赋为分页展示序号 `startIdx + i + 1`（头部插入新行即致同一条明细在相邻页从 100 变成 101），且旧 `canvas-run-charges.ts:275-286` 会在每个请求号命中首条后提前停翻页（将第 100、101 条分处两页的 `0, 25` 错算为 `settled 0`），或因单页含无效 `id` 行导致解析后不足页宽而提前止步；此外在异步视频场景中，上游 `service/task_billing.go` 提交预扣记账在原请求号（如 `R1`）下、而后续**失败退款与差额补扣按 `task_id` 记账并由数据库生成新请求号（如 `R2`，`model/log.go:93-101,404-444`）**，仅按 `R1` + `type: 2`（`ai-services.ts:706`）查询即便达到“原始 1 行、解析 1 行、`total = 1`”，仍会把成功补扣漏成 `settled 0` 或看不到失败退款。因此**正式撤销以 `(site, userId, logId)` 判定已去重**，并收窄 `request_id` 筛选适用范围：**以可证明完整的账单为准**——单请求同步任务（经 M0 证实单请求号封闭）可用 `request_id` 筛选并强制核对归属、原始条数、零解析损失与 `total` 一致；**若涉及跨页合并，须具备经 M0 实测确认的稳定明细标识/唯一稳定排序键与一致分页快照依据（彻底防止 ClickHouse 等同秒同号并列第 100、101 条在两次读页间换序，导致两页均报 `total` 一致、展示序号 `1–101` 连续却漏算末条 `25`）**；**异步视频任务除非 M0 实测证实定制站单 `request_id` 覆盖全部终态结算与退款，否则必须按「站点 + 账号 + 稳定任务标识（`task_id`）」联动核对预扣、补扣、退款（覆盖真实消费与退款 `type`，不能只抓 `type: 2`；客户端解析层须按 M0 实测明确解析用户可见的任务关联字段，不得沿用旧 `new-api-client.ts:2142-2196` 丢弃 `other.task_id`）及任务终态，同账号不同任务绝不串账，缺乏真实关联证据时严禁靠时间接近或金额相同猜测配对**，亦严禁按请求号或金额相同合并独立明细；**严禁混标「从未扣费」与「先扣后退」——仅当完整证据证实从未产生正向扣费（有效 numeric 消费金额明确为 `0`）且任务已达终态时，才允许标注「已确认未扣费」；若发生过预扣后经核实全额退回（净额为 `0`）且已达终态，须单独标注「已退款（净额 ¥0）」**（缺/null/非数值 `quota`、查无行、两轮报错、序号漂移、并发并列换序/无唯一稳定排序依据、无进展、解析损失、超出翻页预算、未到终态或无法排除补扣/退款遗漏时，一律保持待核对态，严禁把中间 `R1=0` 锁定）；对 `unmatched` 后迟到落账/退款，同归属有效会话下允许**受限次/冷却约束的手动点击「重新查账」或限次只读复查**，按旧状态与版本 CAS 条件刷新（保并发写入保护、`POST = 0`），**且“已结算单再次 `schedule` 免自动重查”仅适用于已证实终结的账单**；`api` 站及未查实前一律显示「任务失败，实际扣费以账单明细为准」；**一旦此前已拿回持久化 `taskId` 且轮询遇到 `403`，绝不允许降级标为「未提交」**；
    3. **结果待核对 / 首包前断线超时**（无响应头账单 ID 或已得 `taskId` 但轮询中断）：写前按本地 `requestId` 落盘锁定并跨重启保留待核对态（仅有本地 `requestId`、无 `taskId` 时不承诺必可自动取回），**UI 禁止自动重发或新起同类扣费提交**；同时**严禁沿用 `ai-video-task-store.ts:360-361` 固定 100 笔上限静默淘汰最早一笔待核对记录**——改为安全扩容或在容量满时先拒绝新付费提交，确保新单取消、重启或回退后未闭环旧单永不被挤掉返回 `null`；
    4. **已扣费但保存/下载失败（按实际恢复凭据严格细分 4 路）**：① 若 `ai-unsaved-image-stash` 已成功落盘（`disk`）或持有服务端可续查 `taskId`，提示「清理空间后重启/运行期间自动存入」；② 若**仅保留在内存（`memory`，`ai-image-service.ts:275`）**，**必须提示「退出后将丢失！请暂勿退出星芒，先清理空间等待原进程补存，勿重新生成」**；③ 若协议适配器允许返回临时下载 URL（非直接字节且无 `taskId`）而在下载阶段中断（`ai-image-service.ts:731-819`），须以 `(siteId, userId, projectId, requestId)` 隔离暂存防止跨账号/同请求号互相覆盖，**暂勿退出、提供「重新下载原图」**并防双击重发（`403/404/410` 过期即清理入口并引导核对原单；若 1.0 全部收口为直接收字节则以协议白名单与适配器单测封闭该路径）；④ 若磁盘、内存与链接均未保住（`null`），直白提示「暂无可恢复本地副本，请勿直接重试并核对原单」；全部子路径均断言总生成 `POST = 1`。
- **双渠道遥控（纳入 V1.0 首版纯消息渠道）**：V1.0 直接复用 `0.2.27` `codex-remote-*` 飞书/微信基础设施抽象共享执行目标，结合 Orca 飞书 3 秒扫码建应用；高危桌面动作必须经过 10 分钟一次性审批卡片确认。由于配套手机客户端排在 V1.2，V1.0 不向外承诺独立的手机扫码端入口。
- **三合一脱敏诊断包**：一键汇总 ① 星芒核心日志/自检/线路摘要 + ② Orca daemon/MCP 握手日志 + ③ 画布协议与错误日志，强制过 `redaction-patterns.ts` + 路径脱敏，**硬排除**电脑操控截图、聊天正文、画布提示词正文、遥控凭据及所有 Key/Cookie/Token。

### 7.4 全新品牌视觉规范要求
- 默认采用 **深色专业优先**，同步维护高质量 **浅色主题**；统一导航栏、工作台、终端、`WebContentsView` 画布、登录与确认弹窗的主题 Token，彻底消除原型图左白右黑视觉割裂；M1 开工前由视觉设计与 `08-brand` 资产共同定稿。

### 7.5 Linux 版功能对照表与受限项处置定案（13 项）

| 序号 | 功能域 | Linux 状态 | 实码依据（文件路径 + 行号 / 官方文档） | 关键制约与需改动点 |
| :---: | :--- | :---: | :--- | :--- |
| 1 | **工作台终端** | **`能用`** | 默认 Rust `orca-terminal-host`（`vendor/orca/native/orca-terminal-host/src/unix_pty.rs:1-90`、`src/main/pty/rust-pty-host/rust-pty-binary-path.ts:13-91`），回退 `node-pty`（`node-pty-fallback.ts:40-59`）；cgroup 隔离（`terminal-scopes.ts:1-98`）；星芒终端联动（`electron/linux-terminal.ts:88-718`、`electron/linux-shell-profile.ts:104-474`） | 接入主仓 `linux-ime.ts`（`L33-45`）保证 Wayland 中文输入法正常 |
| 2 | **内嵌浏览器** | **`要改`** | `<webview>`（`vendor/orca/src/renderer/src/components/browser-pane/host-guest/lifecycle/browser-page-webview.ts:52`）+ DevTools `WebContentsView`（`browser-guest-devtools-dock.ts:22-23,251-252`）+ Rust `agent-browser-linux-{x64,arm64}` + Electron CDP（`src/main/browser/cdp/debugger/`）+ Linux D-Bus 密码库探测（`linux-browser-secrets.ts:32-60`） | ① **须屏蔽 `configure-process.ts:342-346` Wayland 非单卡 `i915` 自动加 `--disable-gpu-sandbox`**，防撞主仓沙箱底线；② **补接入主仓 `linux-ime.ts` 启用 Wayland IME** |
| 3 | **模拟器** | **iOS：`做不了`**<br>Android：`要改`/`待核实` | iOS：`vendor/orca/src/main/emulator/backends/ios-emulator-backend.ts:70-72`（`platform() === 'darwin'`）、`emulator-availability.ts:83-98`。<br>Android：`android-sdk-discovery.ts:54-67`、`android-avd-boot.ts:68-70`、`scrcpy-server-deploy.ts:3-60`；下载 `scrcpy-server-download.ts:13`；视频流 `use-emulator-video-stream.ts:30,74-79,309-319` | ① iOS 仅 macOS 可用，Linux 界面不显示；② Android 直连 GitHub 下 `scrcpy-server` 须改为随包内置或星芒源；③ **非自定义构建 Electron Linux 版是否默认编入 H.264 `VideoDecoder`（无软件回退）为 `待核实`** |
| 4 | **SSH 远端** | **`能用`** | 纯 JS `ssh2@1.17.0` + `/usr/bin/ssh` ControlMaster（`vendor/orca/src/main/ssh/system-transport/system-ssh-binary.ts:11-17`、`ssh-control-socket.ts:27-70`）；远端自动部署 `orcad-template` 支持 `linux-{x64,arm64}-{glibc,musl}` 与 `linux-x64-glibc217`（`orcad-deployment-target.ts:27-36`） | Linux 作客户端或远端目标均原生支持（用系统 OpenSSH 高级特性需宿主机带 `openssh-client`） |
| 5 | **定时任务** | **`能用`**（运行期）<br>**`要改`**（自启/托盘后台） | 进程内 `setInterval` + 唤醒补偿（`vendor/orca/src/main/automations/automation-service.ts:48,96-114`、`automation-wake-settle.ts:1-23`）；防休眠支持 `systemd-inhibit`（`linux-lid-sleep-assertion.ts:97-111`、`linux-sleep-lock-support.ts:3-25`）；无自启实现（`0` 处 XDG autostart） | 运行期间与防休眠可直接用；开机自启与无托盘防隐身退出须接主仓 `electron/linux-autostart.ts:17-60` 与 `linux-tray-host.ts:15-87`（无托盘宿主时关窗直接退出，不能后台驻留） |
| 6 | **电脑操控 (Computer Use)** | **`要改`**（GNOME Wayland 桌面不可用；网页走 CDP `能用`） | Linux sidecar 调 `vendor/orca/native/computer-use-linux/runtime.py`（`desktop-script-provider-bridge.ts:17-28,53`）：X11 下可用；**Wayland 下 `refuse_wayland_input()`（`runtime.py:373-377`）直接拒绝所有坐标点击/拖拽/滚轮/热键，`wayland_screenshot_backend()`（`runtime.py:873,929-970,1058-1065`）仅认 KDE KWin/Hyprland/Sway、明确不支持 GNOME/Mutter（Ubuntu/Debian 默认桌面截屏失败）**；网页自动化优先走内嵌 CDP（`能用`） | 系统包 `python3-gi`/`gir1.2-atspi-2.0`/`xdotool`/`xclip` 在部分国产老源缺包风险高；Ubuntu 22.04/24.04 & Debian 12 默认 GNOME Wayland 下原生桌面操控严重残缺（已定仅做内嵌浏览器 CDP、关闭桌面操控开关并写明原因，见下方定案） |
| 7 | **离线语音** | **`要改`** + **`待核实`** | 推理：`transcribe-cpp@0.6.0` + `koffi@3.3.6` + `@transcribe-cpp/linux-{x64,arm64}-cpu-vulkan@0.6.0`（`speech-platform-support.ts:4-9`、`stt-worker-process.ts:78-85` GPU 崩退 CPU）；采集：`use-audio-capture.ts:152,192`（Web Audio + PipeWire/PulseAudio/ALSA）；模型下载硬编码 `huggingface.co`（`speech-model-gguf-downloads.ts:12-73`、`model-download-catalog.ts:12,225-235`） | ① **必改**：替换 `huggingface.co` 为 §7.2 COS 私有桶 + R2 兜底并修 `.part` 与 `silero-vad`；② **`待核实`**：Linux `x64`/`arm64` 各类 Vulkan/CPU 后端、麦克风采集权限与 `0.6.0` `.so` 符号下限在目标发行版实机表现 |
| 8 | **画布四视图** | **`能用`** | `vendor/infinite-canvas/` 纯前端产物 `dist-canvas/` 跑在独立 `WebContentsView`（`electron-builder.config.cjs` / `02 §2`），Linux 叠加 `electron/linux-renderer-sandbox.ts:32-131` 强校 `Seccomp: 2`；I8 多挂载点选目录替换 Windows 非 C 盘逻辑 | 零原生依赖；须补 Linux 非符号链接/非网络挂载/非移动介质选目录规则与 `Seccomp: 2` 前置拦截 |
| 9 | **本地放大** | **`能用`** | 复用主仓 `electron/image-upscale-worker.ts:5-16,90-91`、`scripts/stage-image-upscale-runtime.cjs:1-23`、`package.json:136`（`onnxruntime-web ^1.31.1` 纯 WASM SIMD） | 源码注释实证单份 WASM 文件在 Linux `x64`/`arm64` 与 Win/Mac 完全通用、无需解包签名，直接使用 |
| 10 | **画布 MCP** | **`能用`** | 回环中继 + `MainBudgetGuard` 主进程硬预算（`06 §2`），4 个声明式粗粒度原语完全在主进程/画布间通信，无平台原生依赖 | 直接可用（仅依赖已通过 `Seccomp: 2` 门禁的画布视图） |
| 11 | **遥控（飞书 / 微信）** | **`能用`** | `electron/bootstrap/codex-remote.ts:89-141`（Linux 仅禁 `getuid() === 0`）、`codex-remote-service.ts:481-482,598-599,711-715`（已适配 POSIX 路径）、`codex-remote-keep-awake.ts:1-76`、`codex-remote-store.ts:231-232,301-340` | 飞书/微信纯消息渠道普通用户可用；无系统密钥环时遥控凭据自动降级为 `'session-only'` 内存态（不落盘明文） |
| 12 | **三合一诊断包** | **`能用`** | `electron/linux-os-release.ts:12-83`、`electron/diagnostics-system-checks.ts:85-106,166-180`、`electron/runtime-log.ts:151-168`、`06 §6`（输出 `manifest.json` + 3 子目录，强制过双层脱敏） | 自动采集脱敏后的发行版名、桌面环境、Wayland/X11 与托盘状态，可直接复用 |
| 13 | **其他桌面客户端** | **`要改`**<br>（逐家实测通过再显示入口，未过前先隐藏） | ① **Claude Desktop**（[Linux 官方测试版](https://code.claude.com/docs/en/desktop-linux.md)、[3P 配置格式](https://claude.com/docs/third-party/claude-desktop/configuration-format.md)）：支持 Ubuntu 22.04+ / Debian 12+（`x86_64` / `arm64`，Cowork 需 KVM/`/dev/vhost-vsock`）；走官方 APT 源 `https://downloads.claude.ai/claude-desktop/apt/stable`（包名 `claude-desktop`，公钥 `key.asc` 指纹 `31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE`）或仓库 `Packages` 索引 `.deb`；3P 配置 `/etc/claude-desktop/managed-settings.json` 与 `~/.config/Claude-3p/configLibrary/`，星芒 `electron/claude-desktop-paths.ts:82-86` **已对 POSIX 配通** `${XDG_CONFIG_HOME:-~/.config}/Claude-3p` 与 `.../Claude`；**代码缺**：`electron/external-client-runtime.ts:996,1011-1012,1246,1356` 在 Linux 返回空检测且不开放安装/启动，缺 `.deb`/APT 探测、签名核验、安装与 `/usr/bin/claude-desktop` 启动，且 `claude-desktop-code-seed.ts` Linux 适配 `待核实`。<br>② **Codex 桌面端**（[ChatGPT Linux 预览版](https://learn.chatgpt.com/docs/linux/linux-app.md)）：**同步纠正原文仅 Win 口径——主仓已在 `electron/platform-capabilities.ts:96-103`、`macos-desktop-app-installer.ts:51-52` 与 `codex-desktop-service.ts:2760-2770,3399,3747-3776` 覆盖 Win 与 Mac 双架构**；官方 Linux 预览支持 Ubuntu 24.04/26.04、Debian 13（`x64`/`ARM64`；未列 Ubuntu 22.04 与 Debian 12，且预览版暂不含自有 Computer Use）；官方直链 `.deb`（`chatgpt_amd64.deb` / `chatgpt_arm64.deb`）并配签名 OpenAI APT 源升级包 `chatgpt`（指纹/签名细节 `待核实`）；配置预计随 `electron/config-files.ts:4900` 共用 `~/.codex`，**Linux 版 `chatgpt` 能否读 `${CODEX_HOME:-~/.codex}` 走星芒自营站点目前无实测依据，严禁提前写成能用（`待核实`）**；**代码缺**：`platform-capabilities.ts:98-103` 与 `codex-desktop-service.ts:2771-2787,3400,3778` 对 Linux 直接返回未支持，缺探测、验签、启动与中转实测。<br>③ **Antigravity**（[官方下载页](https://antigravity.google/download?os=linux)）：支持 Linux `x64`/`arm64`（官方标明 `glibc >= 2.28, glibcxx >= 3.4.25`，Ubuntu 20+、Debian 10+ 等）；走官方 APT 源 `https://us-central1-apt.pkg.dev/projects/antigravity-auto-updater-dev/`（`antigravity-app-debian main`，包名 `antigravity-app`，公钥 `repo-signing-key.gpg`）或 `.deb`/`.AppImage`/`.tar.gz`，CLI 为 `https://antigravity.google/cli/install.sh`（CLI 清单域与整包校验细节 `待核实`）；`electron/antigravity-config-file.ts:38-41` **已按 POSIX 拼出** `~/.gemini/config/config.json`（Linux 实机中转放通 `待核实`）；**代码缺**：`electron/antigravity-cli-release.ts:25,54-60`、`antigravity-desktop-release.ts:27,60-66`、`antigravity-service.ts:82,317-320` 对 Linux 返回 `null`/`supported: false`，缺安装清单核验、检测与启动。<br>④ **WorkBuddy**（[WorkBuddy 官方页面](https://www.workbuddy.cn/work/)、[上架国产商店报道](https://news.qq.com/rain/a/20260903A079ZB00)）：面向统信 UOS/银河麒麟走系统应用商店分发（已上架麒麟/UOS/openKylin/deepin 等国产系统商店），官方常规页面未直接提供通用 `.deb` 独立下载按钮（通用 Linux 发行版包及海外版详情 `待核实`）；**对齐 `2618-1` 口径与 `electron/external-client-contract.ts:56-62`、`external-client-runtime.ts:307-313,1002-1011`：WorkBuddy 只做识别与配置，不提供安装和下载入口**（OpenCode 已在 `external-client-contract.ts:130-148` 全端退役）；`electron/external-tool-config.ts:18,86` **已对 POSIX 配通** `~/.workbuddy/models.json` 与 `~/.workbuddy-ai/models.json`；**代码缺**：`external-client-runtime.ts:996,1012,1356` 在 Linux 返回空检测且拒绝启动，缺已装包路径识别、身份校验与打开逻辑 | Linux 也做，**逐家实测通过再显示入口，没通过的先隐藏**（实测未通过前仍按 `platform-capabilities` 隐藏，不放伪入口；WorkBuddy 保持只识别和配置，不加安装入口；Codex 桌面端走自营站点须先过实测方准开放；Alex 2026-12-23 21:09 已定） |

- **Alex 2026-12-23 21:09 已定：Linux 上「做不了 / 受限功能」的处置方式（按 12-24 的新顺序，Windows 和 Mac 先发，Linux 验收后单独发，测试环境仍待定）**：
  1. **系统级底座不支持范围（已定，直白写进下载页系统要求）**：统信 UOS 20、deepin 20.9（`glibc 2.28`）与龙芯/MIPS 不在 V1.0 Linux 支持列表；V1.0 Linux 官方支持目标为 **`Ubuntu 22.04+ / 24.04+ / 26.04+ / Debian 12 / Debian 13`**（`x64` / `arm64`，均待双架构实包核验）；银河麒麟 V10 SP1 与 UOS V25/deepin 23 列入「实测通过后再放开（Linux 在哪里测仍为「后期再定」）」。
  2. **桌面级 Computer Use（已定：只做内嵌浏览器里的 CDP，桌面操控开关关闭并写明原因）**：Ubuntu/Debian 默认是 GNOME Wayland，上游 `runtime.py` 既不能截屏也不能模拟点击，避免强把 `python3-gi`/`xdotool` 写进 `deb.depends` 导致部分系统装包失败；Linux 上「电脑操控」仅对网页任务走内嵌浏览器 CDP，操控整个桌面的开关在 Linux 上关闭并写明原因（暂支持 Windows / macOS，Ubuntu/Debian GNOME Wayland 下暂不支持桌面操控）。
  3. **iOS 模拟器 & Android 投屏 & 离线语音（已定）**：iOS 模拟器在 Linux 界面不显示；Android 模拟器按实测结果处置，若非自定义 Electron Linux 版实测缺 H.264 `VideoDecoder` 解码支持则一并隐藏；**离线语音**保留进 V1.0 同步随 §7.2 切 COS/R2，若有极端驱动问题靠 `service-status` 的 `featuresOff` 对 Linux 单点熔断。
  4. **其他桌面客户端（已定）**：照样做——Claude Desktop、Codex 桌面端、Antigravity 安装加配置，WorkBuddy 只识别和配置（不开放下载安装入口，对齐 M0-14）；**逐家实测通过再显示入口，没通过的先隐藏**（实测未通过前仍按 `platform-capabilities` / `antigravity-service` 隐藏不放伪入口；Codex 桌面端走自营站点须先过实测方准开放）。

---

## 8. 实施路线、DoR 契约、QA 矩阵、灰度回滚与远期规划

### 8.1 开工前必须冻结的 10 份工程契约（Definition of Ready）
1. `01-monorepo-toolchain.md`（分层并存工具链：根 Node 22+npm vs Orca pnpm/Node 24、Electron `45.7`/`45.6.1`、唯一主进程归属及 `heic-to` LGPL-3.0 清除方案）
2. `02-directory-and-gates.md`（三区目录、彻底删除 `canvas-v2/` 连带清理清单、`WebContentsView` 遮罩与 `scripts/verify-*`）
3. `03-electron-fuses-decision.md`（`RunAsNode=ENABLE` 受控豁免签字、`AGENTS.md` Orca 例外与 6 条安全底线登记）
4. `04-storage-and-i8-contract.md`（`userData/orca/` 隔离、星芒自研多租户画布存储、I8 非 C 盘实目录规则与多根回退栈）
5. `05-cloud-configs-schema.md`（`model-capabilities.json` 与纯数据模板 JSON Schema、禁止主进程 `new Function`、Ed25519 域分离签名、确认卡阈值）
6. `06-mcp-and-remote-control.md`（画布 MCP 原语清单、主进程硬预算、`xm-cu-agent.exe` 协议、三层黑名单、飞书去重与诊断包结构）
7. `07-orca-debrand-checklist.md`（全量云源头清理含 `connector/push/share`、`3 禁删 + 10 拔钉`、白标词条与未登录冻结流）
8. `08-upgrade-and-rollback-sop.md`（Ed25519 v1+v2 双签、正式无损回退包 `0.2.28` 构建演练与可选轻推、`0.2.27` 离线直跳、按站点/平台精确校验本次预期撤回坏版本与发布批次清单摘要（解决停在 `0.2.27` 阻断与防重跑误撤 `1.0.1` 等修补版）、`latest-mac.yml` Darwin 内核版 `minimumSystemVersion` 注入与双架构一致校验、macOS `13.0–13.3`/`13.4`/`13.5+` 含 `13.5+` 拒绝降级与 `13.4` 失败联动规则、Mihomo CAS、应急停推/回滚 SOP）
9. `09-sub2api-parity-recon.md`（只读实测验证 `api.solov.cc` 与 `xm.solov.cc` 视频/音频/编辑/直连白名单真实能力表，及 `xm.solov.cc /api/log/self` `id` 语义、`request_id`/`total`、用户可见稳定任务关联字段、跨页稳定排序依据与异步视频预扣/补扣/退款请求号及日志 `type` 行为）
10. `10-qa-acceptance-matrix.md`（全功能自动化/真机签核基线）

### 8.2 V1.0 全量实施路线与工期基线（已按最终拍板锁定）
- **工期与交付范围已定案**：产品负责人已正式拍板 **全量能力一次进入 V1.0 首版交付**（Orca 应用 + 一键安装配置 + 星芒双站闭环 + 新无限画布全能力 + Windows/Mac 电脑操控 sidecar + 离线语音 + 飞书微信遥控 + 三合一诊断包 + 历史保险箱/恢复收件箱 + 双层安全清债），接受按 Orca 约 4.2 万文件规模估算的 **3~4 个月** 完整研发与安全加固周期：
  - **M0（基建与空壳升降级）**：物理备份 3 处未提交本地目录；冻结 10 份契约与唯一主进程归属；搭建分层构建与门禁；清空 `heic-to` LGPL 依赖并清理 `canvas-v2` 残留；**同期在 `main` 备妥并验证改造版 `0.2.28` 正式无损回退包**；真机跑通老版本 → M0 空壳 → 回退还原验证。
  - **M1（星芒底座 + Orca 去云换皮 + 双层安全底线）**：接入强登录、Loopback Broker、L1/L2/L3 CLI、双站平权；落地 Orca 去云（含 `connector/push/share`）与 6 条安全底线。在星芒主界面接入 Orca、无限画布、一键安装配置和群聊（暂名），验证四个应用间切换不丢未保存的画布草稿，切换账号后星芒内的旧会话不串号。
  - **M2（新无限画布 + 计费对账 + 历史预览）**：`dist-canvas/` + `WebContentsView`（`new Function` 禁入主进程）+ 自研多租户存储 + 4 态确认与完备账单对账 + OS 文件关联入队会话绑定 + 历史只读预览/兼容收件箱（退役旧 `CreatePage` 拼片与写回路径）。
  - **M3（V1.0 必选增值能力集成）**：画布 MCP、`xm-cu-agent.exe` + 360/火绒/Defender 过白、COS/R2 离线语音、飞书微信遥控与三合一诊断包。
  - **M4（盲测灰度 → 阶梯放量）**：内部测试通道 3~5 天（含 **5~10 位真实非技术付费客户盲测**）→ 回滚验收 → 主通道阶梯放量与 1 分钟远程熔断值守。

#### Linux 桌面版里程碑增补（M0–M4）
- **分两批发布（Alex 2026-12-24 改定，取代 12-23 的顺序）**。Windows 和 Mac 先发。Linux 继续开发并参加每轮 CI，等自身验收通过后，星芒站单独发布当时最新的 1.0 版 `.deb`（`x64`、`arm64`），无需与首批同号。
- **M0**。Linux 版 1.0 发布前，备好 `0.2.28` 的 `amd64` 和 `arm64` 回退包，通过安装、开包和卸载测试。Windows 和 Mac 首发无需等待 Linux 回退包。
- **M1**：**Linux 同步**：落地禁 root、无密钥环 `session-only` 降级、托管 Node（现行基线 `v24.22.1`，1.0 升至满足 M0-14 §5.4 `^24.22.3 || >=26.13.1` 的锁定版本）+ CLI + 桌面终端 + `linux-ime.ts` Wayland IME、托盘/自启规则及禁用 `--disable-gpu-sandbox` 绕过。
- **M2**：**Linux 同步**：`Seccomp: 2` 强制门禁、WASM 本地 ONNX 4x 放大、`.xingcanvas` MIME 关联与无盘符安全目录规则。
- **M3**：**Linux 同步**：COS/R2 离线语音源替换、画布 MCP、非 root 飞书/微信遥控与 Linux 诊断包（受限能力按 §7.5 已定条款处置）。
- **M4**。Windows 和 Mac 按各自的验收条件放量，无需等待 Linux 真机验收。Linux 单独放量，测试环境后定，放量前须演练单独停推并回退到 `0.2.28`。

### 8.3 10 大模块 V1.0 首发上线验收矩阵（全项均为 `[V1.0 首发必测]`）
#### Linux 桌面版的发版条件（仅限 Linux 批次，不阻挡 Windows 和 Mac 首发）
- **M-Auth**：**Linux**：阻止 `root`/`SUDO_UID`/`PKEXEC_UID` 启动；分三种密钥环场景（可用后端、`basic_text` 明文占位后端、后端不可用）验证：可用时跨重启恢复登录，`basic_text` 或不可用时降级 `'session-only'` 内存态、退出重登、0 明文伪加密写盘且原数据文件保留。
- **M-Orca Debrand & Security**：**Linux**：分两步验收并由 `amd64`/`arm64` 两架构各自保留两份结果（缺安装后检查不标已验收）——① `.deb` 包检查（`scripts/verify-linux-deb.cjs:163-166,239`：核包内路径/属主、无内置 setuid/`postinst`/`.desktop` 无 `--no-sandbox`、`productName` 为 `xingmang-ai-manager` 且菜单保持中文名）与 ② 安装后检查（`e2e/linux-deb-smoke.mjs:105-107`：核安装后 `/opt/xingmang-ai-manager` 全归 root 无组/他写、`chrome-sandbox` 实为 `root:root 4755`）；Orca 数据按实际 `userData/orca/` 隔离（默认示例 `~/.config/xingmang-ai-manager/orca/`）不碰 `~/.orca`。
- **M-Orca Workbench**：**Linux**：`x64`/`arm64` 验证工作台终端、SSH、Automations（运行期）、内嵌浏览器及 Wayland 中文输入法，禁用 `--disable-gpu-sandbox` 注入；按 §7.5 定案核验受限项（Linux 电脑操控仅做内嵌浏览器 CDP 并关闭桌面操控开关且写明原因、iOS 模拟器不显示、Android 投屏按 H.264 解码实测结论隐藏或放行）。
- **M-CLI**：**Linux**：`x64`/`arm64` 验证升级后满足 M0-14 §5.4（`^24.22.3 || >=26.13.1`）的锁定版托管 Node（现行基线 `v24.22.1` 升级版）SHA-256 校验与 `/usr/bin/tar` 解压、Grok npm 包校验、shell rc 注入/全卸清理、`linux-terminal.ts` 打开工具；桌面端与外部桌面客户端按 §7.5「逐家实测通过再显示入口、未通过前隐藏」策略验收——未开放项按 `platform-capabilities` / `antigravity-service` 正确隐藏不报错，各已实测开放项按 `x64`/`arm64` 分别实测① 官方安装包或 APT 源安装及公钥/签名核对（WorkBuddy 仅测已装识别与启动，不提供安装与下载入口）、② L2 原子备份配置读写（`~/.config/Claude-3p`、`~/.workbuddy*`、`~/.gemini/config/config.json`、Codex 桌面端 `~/.codex`——Codex 桌面端走自营站点须有实测证据方准开放；保留用户自有配置）及③「切回官方账号 / 恢复原配置」并重启重连验证。
- **M-MCP**：**Linux**：在 Linux `x64`/`arm64` 通过相同子进程无 `sk-` 与回环鉴权验收。
- **M-Canvas**：**Linux**：注入 `--no-sandbox`/`ELECTRON_DISABLE_SANDBOX`/`Seccomp != 2` 拒绝打开画布；WASM 本地 4x 超分通过；选目录拒软链/移动介质/网络挂载且 Wayland 中文输入正常。
- **M-Cloud**：**Linux**：验证 `badVersionPlatforms` / `minimumVersionPlatforms` / `rollout.platforms` 对 `linux` / `linux-x64` / `linux-arm64` 生效且不改变 Win/Mac 判定。
- **M-Vault & Recovery Inbox**：**Linux**：验证 `.xingcanvas`（`application/x-xingcanvas`）冷启动与 `second-instance` 切号隔离；按实际 `userData` 只读预览老数据（默认示例 `~/.config/xingmang-ai-manager`），并在**非默认自定义配置目录**演练 `0.2.27 → 1.0 → 0.2.28`，确认全程未在默认目录另建一套目录。
- **M-Control & Speech & Remote & Diagnostics**：**Linux**：按 §7.5 定案核验（电脑操控仅做内嵌浏览器 CDP、关闭桌面操控开关并写明原因）与 COS/R2 离线语音；普通用户验证飞书/微信遥控（含无 keyring 内存态）与诊断包采集 `/etc/os-release`/桌面会话并保证 0 泄露。
- **M-Upgrade & Rollback**：**Linux**：① 签名验收区分发布与客户端——验证发布及恢复的 `latest-linux.yml` 与 `latest-linux-arm64.yml` 均带 Ed25519 `v1`+`v2` 双签齐全，客户端下载核实盘 `.deb` SHA-512 后仅认本安装包所属站 `xm` 的 `v2` 签名通过、缺失本站签名拒止（沿用 `electron/update-package-signature.test.ts:29-46,195-202` 兼容性用例），交接原子复制后复核 SHA-512；② `0.2.27`→本批 1.0 版本与本批 1.0 版本→`0.2.28` 双向无损覆盖及非 deb 停留 `manual`、升级清理暂存，交接两条路径单独验收——图形窗口打不开时当次转终端 1 次，图形窗口已交接打开但未装上时原版重开启动终端 `0` 次仅提示、再次点击安装或确认重试才启动终端 `1` 次（`sudo apt install -y --allow-downgrades`，仍由客户授权）；③ 引用 `08` **分批切换根清单演练**（`.github/workflows/publish-release.yml:1739-1752` 按站点逐份写入），模拟同一批仅 `linux-x64` 切至目标版本、`linux-arm64` 仍为旧版且 Windows 和 Mac 四份清单保持第一批结果时触发回退，断言只恢复匹配预期坏版本与发布批次摘要的 `x64` 清单，另 5 份 0 改写、重跑 0 写入，遇更新版本或摘要变化立即停写核对，并验全 Linux 撤回时仅回退星芒站两份 `latest-linux*.yml` 而 Win/Mac 放量比例及 4 份清单 0 改写；Linux 测试环境**后期再定**。

1. **M-Auth** `[V1.0 首发必测]`：强登录拦截；`xm`/`api` 双站登录/找回/记住密码/多号切换；切官方账号；未登录 Orca daemon 进程 = **0**。
2. **M-Orca Debrand & Security** `[V1.0 首发必测]`：5 分钟抓包原厂域名请求 = **0**（含 `connector/push/share`）；与本机原版 Orca 共存 0 锁/配置冲突；全端无 Orca 展示词与链接；消除 `precheck-runner.ts` `shell:true` 与安装器 `taskkill /IM`，通过 Orca 6 条安全底线、`AGENTS.md` 例外登记与 `heic-to` (LGPL-3.0) 清理/隔离校验。
3. **M-Orca Workbench** `[V1.0 首发必测]`：Worktree、PTY 终端、内嵌浏览器、Agent 编排、Diff/PR、Automations、模拟器、SSH 在 Win/Mac 全绿；登录一次后，在无限画布中编辑但不保存，依次切到 Orca、一键安装配置，再回画布继续编辑。切换账号后，星芒内的旧会话、待审批操作与待处理文件均不串号；保留 `#2561` 行为对照测试基线并验证“剥离 Claude Agent SDK 后其余工作台与画布可独立构建运行”；唯一主进程归属（按一次正式启动中生命周期、认证、更新、退出清理各有唯一负责人验收）与 `canvas-v2/` 全连带清理（含 legacy `App.tsx`/`ipc-contract:1811`/CI 脚本）通过门禁。
4. **M-CLI** `[V1.0 首发必测]`：无 Node 洁净机按需安装（保留 npm SHA-512 对账）；L1 按工具原生目录保存对话，未接入时只读检测（含打包态空目录不创建文件）/ L2 显式授权接入与 UI 一键恢复（含接管后用户手动改文件不静默抹掉、切换 `CODEX_HOME=A→B` 后撤销保持 `B` 原文件 0 变更，明示空目录卸载范围）/ L3 星芒内重启后按 `(siteId, userId)` 和来源恢复原会话；Grok/Claude/Codex 中转保护项与权限保留（按缺项/`true`/`false` 三态）与「允许自动修复托管钩子」正交拆测，经同进程与新进程重启两轮读回验证无钩子回流，分别加面板与底层多工具子集回归约束，并加 Antigravity「打开同站保 `gateway.custom` 与用户菜单 / 换线按原快照 / 切回官方无损原文还原」回归。
5. **M-MCP** `[V1.0 首发必测]`：全量画布 MCP 握手 100%；子进程环境中无明文 `sk-`。
6. **M-Canvas** `[V1.0 首发必测]`：在无限画布应用内切换各项创作功能；双站生图/改图/**单段视频生成与保存**（不含多段时间轴拼接）/电商双槽/本地 ONNX 4x 放大；主进程禁止 `new Function` 自定义脚本并正反验证；4 态余额确认与 NEW/SUB 完备账单对账（含输出目录可写但请求记录写失败时 `POST=0`、有 `taskId` 轮询遇 `403` 不回退“未提交”、NEW 缺字段/字符型/连查无行不判 `settled 0`、**单请求按 `request_id` 筛选+校验归属/原始条数/零解析损失/`total` 且第 100、101 条分处两页 `0, 25`/头部插行 `100→101` 展示序号漂移/静态换序用例（同秒同号 101 条前 100 条 `0`、末条 `25` 仅两次读页间第 100 与 101 条互换导致展示 ID `1–101` 无重复且 `total=101` 仅在可证唯一稳定排序与一致快照时才确认 `25`，否则保留待核对）/首页含 1 条无效行解析剩 99 行截断/超出翻页预算均保持待核对；异步视频按 `(site, userId, task_id)` 汇总预扣+补扣+退款+终态，覆盖「成功视频 `R1=0, R2=补扣25` → 实扣 `25`」「失败视频 `R1=25, R2=退款25` → 已退款净额 `0`」（与从未扣费的「已确认未扣费」严格分态展示、互不混标）、仅 `other.task_id` 不同的同账号多任务不串账（缺真实关联证据不靠时间/金额猜配）与同任务 ID 异账号干扰行，证据不足保留待核对禁宣称未扣费、限次/手动只读复查 CAS 刷新且仅已证实终结账单再 `schedule` 查账 `0` 次、新增生成 `POST=0`**、预置 100 笔待核对+新单取消重启/回退后最早一笔仍保留待核对态不返回 `null`、内存暂存不退出提示及临时 URL 跨号隔离与防双击重下）；`(siteId, userId)` 与 `(siteId, userId, sessionRevision)` 双断言；非 C 盘迁移重装不丢图；`window.xingmang === undefined`。
7. **M-Cloud** `[V1.0 首发必测]`：签名通过即热更新，篡改 1 字节/旧时间戳 100% 退回随包兜底；断网零白屏；`service-status.json` 原样保留 `v1` `releaseGuardSignature` 兼容 `0.2.27`，新增 `switchesUpdatedAt`（同步写入本地开关缓存）与独立 `serviceSwitchesSignature`（`v2`），通过「乱序不覆写、重启保留、新戳显式解除」及「未改动 `0.2.27` 与 `1.0` 共读同份发布样例：`0.2.27` 照常采纳新增 `badVersions`，`1.0` 重启后拒绝晚到的旧开关」联合回归。
8. **M-Vault & Recovery Inbox** `[V1.0 首发必测]`（独立运行、不依赖操控与语音模块）：`0.2.27` 历史保险箱在只读目录连续预览 2 次 0 改写（不触发 `.corrupt-*.bak` 重命名）；预置有旧视频且关联项目不存在的账号，验证 V1.0 首版界面不残留无法履约的「片段合成」卡片、旧作品只读打开且重复打开不多建项目、新媒体指向新存储；冷启动 / Windows `second-instance` / macOS `open-file` 连续投递两份不同 `.xingcanvas` 并在首份读取挂起时模拟 `A→B` 与 `A→B→A` 切号，断言入队瞬间即绑定 `(siteId, userId, sessionRevision)`、失效后第二份不读不展不写库且未登录投递需登录后显式确认；预置 `ai-unsaved-images/` + 双类在途视频跨升级进收件箱并模拟「`0.2.27` 直升 + 成片落盘后回执前中断 → 回退 `0.2.28` → 再完成 101 单后点击首单手动重试」，新增生成 `POST=0`、旧库 0 改写、每笔作品最多交付一次。
9. **M-Control & Speech & Remote & Diagnostics** `[V1.0 首发必测]`：电脑操控黑名单拦截 10/10、急停 `< 300ms`、360/火绒零连坐隔离；241 MB 离线语音模型断网续传成功；飞书/微信遥控与 10 分钟一次性审批卡；三合一诊断包 0 密文泄露。
10. **M-Upgrade & Rollback** `[V1.0 首发必测]`：已备妥验证的 `0.2.28` 回退包与 `0.2.27` 直升（含加速残留代理）原地覆盖 `1.0`；双站 `latest-mac.yml` 校验显式注入对应最终产品下限的 Darwin 内核版 `minimumSystemVersion`、`scripts/merge-macos-free-artifacts.cjs` 两架构一致性断言与主包/助手各自 `Info.plist`+`otool`；macOS 分组验证：① 低于最终下限版本（默认 `13.0–13.3`）分两路单测——`0.2.28` 及错过过渡期带齐 58 条随包说明且首页已有专属提示的 `0.2.27` 在线自动/手动检查（验证不下载不兼容包、原应用可启、不向兼容机误报、不兼容用户可获知原因与留用路径），以及离线已复制独立 `.dmg` 手装路径（不以“未下载”作通过条件，单测安装前可见最低系统要求与旧版留用指引、误覆盖后可用 `0.2.28` 无损回退恢复）；② `13.4`（`macos-daemon-launchd` 替代路径启动与恢复，不达标则按 L72 规则暂缓放量或全链路同步升至 `13.5` 并重验边界机）；③ `13.5+`（随包运行时及**已有 launchd 守护进程分阶段交接失败拒绝降级分支**，断言旧守护仍服务、旧会话可恢复、同一端点无第二实例）；核对双站正式包身份锚点唯一保持 `com.xingmang.ai.manager`（及 `productName`/exe 名一致）；`service-status` 分别验收 `rollout` 停自动放量、`badVersions` 拒手动更新与自动退回；**按 `08` 契约演练“已推或部分已切 `0.2.28` vs 根清单仍停 `0.2.27` 且双站共 4 份清单切 `1.0.0` 中途（1/2/3 份失败）中断”回退验证：在不放开 `< target` 保护前提下，按每个站点、平台精确核对本次预期撤回的坏版本（如仅 `1.0.0`）与发布批次清单摘要，仅撤回并恢复匹配项、已恢复项跳过不写、未切换 `0.2.27` 清单保持原样、遇到未知新版本（如修补版 `1.0.1`）或摘要变化立即停写核对；补演练 `[1.0.1, 0.2.28, 0.2.28, 0.2.28]` 目标 `0.2.28` 顺序重跑，断言 `1.0.1` 不进 `badVersions`、根清单不降级、其余站点零改写且二次重跑零额外改写**；安装包双向无损覆盖；核验最终双包内服务选站、欢迎页客服、反馈二维码与更新源四项，且故意交换两站服务 JS 被门禁报错拒绝。
    - **第一批必须验证 Linux 旧版不受影响**。`platforms=both` 只切双站 Windows 和 Mac 的四份根清单，星芒站两份 Linux 清单摘要不变。检查 `service-status` 的 `rollout.platforms`、`minimumVersionPlatforms` 与本批撤回范围均限定到目标平台。用 Linux `0.2.27`、`0.2.28` 两个版本各测自动和手动检查，均无 1.0 升级提示，启动和使用均不受 1.0 最低版本限制。第二批 `platforms=linux` 只切星芒站两份 Linux 清单，复核前四份摘要不变。

#### §4.1、§5.1、§5.2 与 §5.4 的补充验收用例（首发必测）

| 模块 | 在原验收项上增加的用例 |
| --- | --- |
| M-Group Chat（群聊，暂名） | 发送前列明接收的每家 AI 和各自的扣费来源。检查每家每一版的成品放在独立文件夹，同名文件也不互相覆盖。成员回复里点名其他成员不会唤起新一轮。一家失败后，其他家仍可完成，失败项不自动补做。客户选定一版后，只有对应的 AI 继续修改。 |
| M-Mail Digest（邮件每日汇报） | 仅用本机模拟邮箱。首次同意前连接和外发均为零。未读信汇报后仍未读，无删除、移动、标记或发信。邮件要求改文件、访问网站或发信时，三种操作均为零。界面不回显授权码，日志、诊断包和反馈中无授权码、邮箱地址或信件内容。换号看不到原邮箱和汇报。 |
| M-Orca Workbench | 选一个 AI，默认在终端打开它自己的界面或命令行。首页不展示派任务功能，无独立入口。实验面板关闭时，Orca 项目内默认仍可派任务。DeepSeek、Codex、Claude 轮流做主会话，分别给另外两家派任务并收回结果。原生聊天和终端分别验证子会话提问、失败退回、额度用完、换号和中途停止，确认不串账号、不借其他来源重试。 |
| M-Orca Workbench | 原生聊天默认「每次询问」，终端沿用工具自己的默认设置。分别用「每次询问」「完全访问」、工具自己的设置和终端作主会话，核对子会话实际权限不高于主会话，后两种一律「每次询问」。验证只有客户能批准，主会话 AI 可以拒绝。 |
| M-CLI | 分别在空目录、客户已有同名技能和安装后客户改过技能的目录验证安装与卸载。拒绝 L2 授权时不改外部配置。卸载只移除星芒安装且未经客户改动的 `orchestration` 技能，客户原文件逐字节不变。 |
| M-Orca Workbench | 在主界面分别用 Claude、Codex 原生聊天开始任务，选择「在终端继续」。验证命令行拿到对话副本，前文可用、工作目录不变、账号和计费来源一致。追加消息后原对话不变。切号后原授权失效，不能借新账号继续。 |
| M-Orca Workbench | 从星芒新建一条 Codex 对话，在 Codex 桌面端和命令行中分别找到原记录并接着聊。默认目录和自定义 `CODEX_HOME` 都要测，核对启动与一键配置的 `model_provider` 相同，分别记录列表可见性和续聊结果。 |
| M-Orca Workbench | 用两个本机模拟服务商切换默认项，区分交互式会话和脚本会话，分别核对列表是否可见、按编号能否恢复、续聊请求到达哪个端点、使用哪份模拟凭据。星芒内续聊须核实原会话绑定的账号和计费来源，无法核实时停止发送。原生应用独立续聊时，不能从当前默认服务商或星芒登录账号推定计费来源。 |
| M-Orca Workbench | Claude 默认目录和自定义 `CLAUDE_CONFIG_DIR` 都要测。分别用命令行、原生聊天的 SDK 建对话，核对 Claude Code 和 Claude Desktop 的 `/resume` 列表、Desktop 侧边栏及按编号恢复结果。按编号能恢复不算列表可见。 |
| M-Orca Workbench | 在同一台电脑上从 A 切到 B。星芒的列表、搜索和续聊不带出 A 的会话，工具自己的历史仍按其规则显示。切回 A 能找回原记录。Harness 两个固定服务商编号不能混用。移除原来源后续聊须提示并停止，不得向另一来源发送请求。 |
| M-Orca Workbench | Harness 续聊时，即使两个账号使用同一服务商编号，也要逐项核验原站点、账号和收费来源。分别用同站换号、跨站同号、归属缺失的记录验证。核对不上时不加载、不发送，切回原账号后能继续原对话。 |
| M-Orca Workbench | Harness 只共享对话记录，验证命令行能列出并续聊文字对话、外部缺少图片时有「图片只在星芒里能看」提示。真机分别试改项目内文件和运行命令，两项均须先询问，拒绝后不执行。无法保证时核对实际权限文案和子会话限制。 |
| M-Orca Workbench | Harness 分别测未设和自定义 `DSH_HOME`，两种收费来源都从星芒新建对话。Windows 和 Apple 芯片 Mac 上验证官方桌面端能列出并打开对话，客户原有的密钥、设置和服务商配置逐字节不变。分别记录图片能否打开、缺少同名服务商时能否续聊。仅有记录文件不算通过。退回隔离目录时，另验不可见提示。 |
| M-Orca Workbench | 按 §5.4 逐条验证聊天、终端、定时任务、协作成员和 AI 写提交说明，覆盖新建与复用、冲突设置、换号续聊、远端和 WSL 断线。托管只到所属站，官方与自带密钥不扣星芒余额。复查原账号页关闭、模型选择、余额刷新和历史搜索。 |
| M-CLI | 未点击接入或中途取消时，不发起托管对话，客户原有配置文件逐字节不变，官方登录不变。确认后先备份再写，写入失败回滚，撤销时只恢复获准的配置。星芒不改写、移动或删除工具生成的对话记录。 |
| M-CLI | 用模拟网关和测试密钥核对本次启动只给出回环地址和临时转发授权。启动前后对比配置文件，地址与临时授权均未写入。子进程、渲染层和日志均拿不到真密钥。 |
| M-CLI | 首次打开未装好的托管 AI，按需安装，取得必要授权并配好后再启动。再次打开不重复安装，不弹出无须处理的提示。确认一键安装配置常驻入口可用。 |
| M-CLI | 分别验证 Claude Desktop、Codex 桌面端、Antigravity 的安装与配置。覆盖只装一端、两端已装、补装、配置失败恢复和切回官方账号。 |
| M-CLI | WorkBuddy 未装时，无安装或下载入口，不触发下载安装。客户自行装好后能识别，授权后能配置，保留原有自定义设置。 |
| M-CLI | 默认只装官方 `dsh`。未选 Harness 终端或选后取消确认，社区组件安装次数均为 0，原生聊天可用。主动选择终端后，安装界面在确认前标明「社区作品」。确认后只装锁定版，SHA-512 不符拒装，重启和更新检查均不自动升级。 |
| M-CLI | 选用自带密钥并确认安装后，用模拟网关和测试密钥启动 `dsh-tui .`。核对组件的参数、环境、可读配置与请求，只能使用本次会话的转发授权，拿不到真密钥。切号后旧授权失效。模拟隔离失败，终端不开放，聊天照常。 |
| M-CLI | 验证「更多工具」独立计费、三种来源的重启续聊，分别测试 Harness 的已保存密钥优先级、无界面模式和 ACP 启动。旧 Codex 三种选择都要从 0.2.25 起的受影响样本升级，再退回 0.2.28，另测未受影响的账号、手改和官方脚本样本。 |

### 8.4 灰度防线与全量翻车应急 SOP
- **前置修复硬门槛（`origin/main` 已证实漏洞 + `0.2.27` 验签兼容约束）**：1.0 上线依赖 `service-status.json` 的 `featuresOff` 做 5 模块紧急熔断前，**必须先修复 `electron/updater.ts:1403-1406` 无时间戳检查即覆写 `serviceSwitchesPatch`（会被 CDN/直连节点乱序旧状态清空 `featuresOff`）以及 `service-status.ts:578-584` 开关缓存缺时间戳的问题**；同时严禁改动既有 `service-status.ts:656-735` 的 `v1` `releaseGuardFields`/`releaseGuardSignature`（避免未改造 `0.2.27` 验签失败而连 `badVersions` 一起丢弃），改为**原样保留 `v1` 签名兼容 `0.2.27`，为 `serviceSwitches` 另设 `switchesUpdatedAt` 与独立 `serviceSwitchesSignature`（`v2`）**。
- **L0（客户端自救）**：启动崩溃安全舱连续 2 次失败第 3 次自动进极简核心舱（保 CLI 可用 + 一键回退 `0.2.28`）。**Linux 端**：崩溃安全舱与异常提示同步引导经下载页/系统安装器 `sudo apt install -y --allow-downgrades` 装回 `0.2.28` `.deb`。
- **L1（1~5 分钟远程止血）**。按本批实际版本和平台在 `service-status.json` 停放量（`rollout.percent` 置零并限定 `rollout.platforms`）。拒绝手动更新时，`badVersions` 同时配对应的 `badVersionPlatforms`。按需用 `featuresOff` 熔断受影响模块。仅将已切换且符合预期坏版本与清单摘要的平台恢复至已验证的 `manifests/0.2.28/` 清单。保留其他平台、未切换项及后续修补版。
  - **Linux 单独停推与回退条款（现有能力 vs 发版前必补项）**：现有 `service-status` 已支持 `badVersions`/`rollout`/`minimumVersion` 按 `linux`、`linux-x64`、`linux-arm64` 定向生效（`docs/SERVICE-STATUS.md:272-317`、`electron/service-status.ts:62,282-377`），但现有 `rollout` 只有单条全局规则（直接覆盖会改到 Windows/Mac 放量比例），且 `.github/workflows/rollback-release.yml:18-29` 只按站点回退（会一并回退 Windows/Mac，见 `docs/SERVICE-STATUS.md:313`）。因此 **首批须保证只操作 Windows 和 Mac，Linux 批次放量前须补齐 Linux 单独停推与按清单摘要精确回退**（按 `08-upgrade-and-rollback-sop.md` 分批核对根清单，覆盖同一批仅切换单个 Linux 架构如仅 `linux-x64` 的部分切换状态）：Linux 出问题时须做到单独停止对应 Linux 架构/平台自动放量与仅撤回本批实际版本（范围为 `linux` 或单架构 `linux-x64` / `linux-arm64`），仅精确恢复已切换且匹配版本与批次摘要的星芒站 `manifests/0.2.28/latest-linux*.yml` 清单，**未切换架构清单及 Windows/macOS 的放量比例与 4 份根清单保持 0 改动**。
- **L2（30 分钟客服兜底）**：官网下载页与客服话术卡即刻切换已备妥验证的 **`0.2.28`** 经典版回退直链（本地数据双向兼容，回退后登录态、余额与旧画布完好无损；Linux 无可用密钥环走 `'session-only'` 内存态时退出后应重登、原数据文件保持原样）。**Linux 端**：同步提供 `0.2.28` Linux `amd64`/`arm64` `.deb` 直链与 `sudo apt install -y --allow-downgrades <路径.deb>` 命令，并核查下载页不因单平台 `1.0.0@linux` 撤回而误退 Windows/Mac 按钮（参见 `docs/SERVICE-STATUS.md:314`）。

### 8.5 V1.1 / V1.2 后续演进规划（本期不阻塞 V1.0）
- **V1.1**：基于 V1.0 实测反馈采购并接入 **Windows EV/OV 代码签名 + Apple Developer ID 公证**（发过渡引导版切入永久自动更新）；抽离 Rust **`xingmang-compose.exe`**（3~6 MB 零 FFmpeg MP4+字幕+BGM 合成器，补齐并独立验收“多段断网本地时间轴重排/裁剪导出 MP4”）与 **`xm-win-helper.exe`**（提速 100~500 倍替掉慢 PowerShell）。
- **V1.2**：独立手机端按先 **Mobile Web / PWA + `relay.solov.cc`**（约 150~300 元/月，E2EE v2），后 **官网直装 Android APK + 合规上架 iOS App Store**（过 App ICP 备案、严格 0 充值入口合规、自建 `push.solov.cc` APNs 推送）推进，届时一并交付与验收「桌面显式开启局域网配对 + 手机客户端扫码/审批/版本兼容拦截/跨渠道并发单次审批/设备撤销」。
