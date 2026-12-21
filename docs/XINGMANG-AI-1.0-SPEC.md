# 星芒 AI 1.0 商用融合规格确认书（终稿）

> **状态声明**：本规格书由 3 波共 59 路只读源码审计、3 轮 12 题深度访谈及 6 路多视角对抗复核形成，并经第 1–2 轮多 AI 跨 PR 对抗审查（`#2559` / `#2560` / `#2561`）对全部已证实反例完成闭环修订，作为 **星芒 AI 1.0** 后续工程实施与验收的唯一基线契约。
> **当前动作边界**：本文档仅用于规格确认与存档，**暂不执行**代码融合、依赖修改、工作区清理或发布流程变更；需待产品负责人审阅确认后按 M0–M4 里程碑推进。
> **与前期方案的关系**：在 PR `#2559`（`docs/XINGMANG-ORCA-INFINITE-CANVAS.md` 初期对接草案）基础上，补充了 `0.2.27` 双站分包现状核查、Orca `v1.4.316` 与 `infinite-canvas v1.1.0` 全量源码拆解、星芒 Rust 重构资产评估、三轮决策锁定及全套发布/安全/验收硬标准。

---

## 1. 核心业务与产品决策总表（已全部锁定）

| 序号 | 决策域 | 最终锁定口径 | 关键约束与配套要求 |
| :---: | :--- | :--- | :--- |
| 1 | **品牌与版本号** | 对外品牌名 **「星芒 AI」**，大版本号 **`1.0.0`** | 安装包底层身份四件套（见 §2.1）锁死不变，确保 `0.2.27` / `0.2.28` 原地覆盖升级不掉登录、不双份安装；品牌视觉列为独立优化项（M1 前单出视觉稿） |
| 2 | **升级方式与双站策略** | 现役 `0.2.27` / `0.2.28` **原地覆盖大升级**；维持 `xm` / `api` **分站双安装包**，且双站 **100% 功能平权** | 保留 `XINGMANG_PACKAGE_SITE=xm|api` 6 处隔离切口；严禁跨站 UI/文案暴露；后端未放通的能力按能力交集动态亮灯（见 §5.3） |
| 3 | **Orca 能力边界** | **100% 保留全部 Orca 进阶能力**（含多 Agent、Worktree、终端、内嵌浏览器、定时自动化、飞书、模拟器、SSH 远端、电脑操控等），**彻底去上游云端与品牌** | 换皮与去云必须做到“零功能破坏”；不设“阉割版开关”，改用顶部零门槛 **「标准创作｜极客工作台」一键切换** + 自然分层披露 |
| 4 | **画布替换与布局** | **移除旧 `canvas-v2`**，引入 **`basketikun/infinite-canvas` `v1.1.0`**；采用 **主窗最左导航条 + 右侧全幅画布**（保留 `画布 / 创作 / 资产 / 素材` 四视图 + 可选分屏） | 以隔离 `WebContentsView` 承载，严守 `AGENTS.md` I15 零 Key 红线；清掉 12 家竞品赞助商、7 个 GitHub 提示词源、百度/GA 埋点与上游标志 |
| 5 | **Claude Agent SDK** | **无视 `@anthropic-ai/claude-agent-sdk` 专有条款，直接保留** | 保留 `pnpm-workspace.yaml` 平台依赖裁剪（约 1.35 MB / 6 文件），契约明确区分「上游仓库许可 / 随包分发合规边界 / 本地 CLI `stream-json` 认证 / 中转代结算」四项，修复 8 项暗坑（§5.2），并加“剥离该 SDK 后 Codex/工作台/画布独立可构建运行”证明 |
| 6 | **Windows/Mac 电脑操控** | V1.0 **正常做完 Windows 与 macOS Computer Use**；**证书采购暂缓，待真机实测后再拍板** | Windows 严禁直接携带动态编译/PPID 伪造木马特征；改用无网络、UI Automation 优先、固定哈希的独立 Sidecar + 免费提前申诉杀软白名单（见 §7.1） |
| 7 | **本地离线语音** | **保留本地离线语音输入**，不完全用 OpenAI 云端代替；支持本地离线 + 星芒云端双模 | `transcribe-cpp` + `koffi` 随包签入；**241 MB 模型采用方案 A：腾讯云 COS 私有桶 + 现有 `desktop-bucket-ticket` 为主，R2 自定义域名兜底**（见 §7.2） |
| 8 | **远端连接与手机端** | **V1.0 只交付飞书 + 微信遥控（已有原生客户端零门槛）；独立手机端及局域网 App 扫码配对排入 V1.2** | `mobile/` Expo 客户端（含局域网 RPC 配对码与协议兼容检查）随 V1.2 独立移动端上线时一并交付与整包验收，V1.0 文档不承诺尚未交付配套客户端的扫码入口（见 §7.3、§8.5） |
| 9 | **老数据衔接** | **不删除、不做自动迁移**；1.0 左下角内置轻量只读 **「0.2.27 历史保险箱」**，外加**付费在途恢复收件箱** | 历史保险箱禁用会写回旧库的函数（零改动旧文件，导出副本须用户显式另存）；对 `0.2.27` 升级前已扣费暂存图与在途视频设站点+账号隔离恢复收件箱（§2.4） |
| 10 | **仓库与演进模式** | **留在原 PUBLIC 仓 `xufei5620/xingmang-ai-manager`**（不转私有）；`main` 维护 `0.2.28`，建 `v1-orca` 开发 `1.0.0` | **前期里程碑挑拣同步上游 → 后期走向彻底买断自研**；商业燃料外置、保留 MIT LICENSE/NOTICE、自研区标注 Source-Available（见 §3） |
| 11 | **账号冷启动与防呆** | 强登录门禁 → 零等待进主界面 → CLI 按需国内镜像安装；二级设置保留 **「切回官方账号」**；**分级「余额使用确认」卡** | 外部 CLI 接管仅在显式授权后执行（§5.1）；确认卡禁绝笼统“报错不扣费”，改为按 4 态精准展示（含内存暂存不可退出警示）与硬预算封顶（见 §7.3） |
| 12 | **灰度与放量安全阀** | **3~5 天内部测试通道（含 5~10 位真实非技术客户盲测）** → 主通道走 `service-status.json` **20% → 50% → 100% 三天阶梯放量** | 配套 1.0 **启动崩溃安全舱（2 次崩溃自动降级核心模式）** + 5 模块 1 分钟远程熔断 + 发版前双向升降级真机演练（见 §8.4） |

---

## 2. 身份锁死与 `0.2.27` / `0.2.28` 原地覆盖升级规范

### 2.1 必须锁死的跨版本身份锚点（P0 铁律）
老客户端的数据存储目录、`safeStorage`（DPAPI / Keychain）密钥、注册表升级入口全部绑定以下锚点，**`1.0.0` 严禁变更**：

- `package.json.name`：固定 **`"xingmang-ai-manager"`**（决定 `userData` 目录与 macOS 钥匙串条目名 `xingmang-ai-manager Safe Storage`）。
- `appId`：固定 **`"com.xingmang.ai.manager"`**（与 Windows `windowsAppUserModelId`、`electron/login-launch.ts` 保持同一真源，确保 Toast 通知与任务栏图标一致）。
- **Windows `userData` 目录名**：保持纯 ASCII 路径（`%APPDATA%\xingmang-ai-manager`），避免 Orca `speech/model-cache-path.ts` 因中文路径把语音模型强行塞进 `C:\ProgramData\Orca\`。
- **禁止正式版触发身份改写**：彻底关闭 `dev-instance-identity.ts` 在正式环境对 `appName`/`userData` 的改写；仅在安装脚本快捷方式与应用内展示层（标题栏/关于页/托盘/Mac `CFBundleDisplayName`）使用 **「星芒 AI」**。
- **`userData` 目录共存红线**：经源码逐项核对，`0.2.27` 顶层目录与 Orca 顶层目录（`orca-data.json`、`orca-profile-index.json`、`profiles/`、`ai-vault/` 等）**0 命名冲突**。Orca 本地运行数据必须收拢至星芒 `userData/orca/` 下，严禁读写系统上原版 Orca 的 `~/.orca`。

### 2.2 Windows 原地覆盖升级硬约束
1. **安装作用域锁死 `perMachine: true`**：沿用 `0.2.27` 的 `oneClick: false`、`perMachine: true`、`allowToChangeInstallationDirectory: true`（装在 `HKLM` / `Program Files`），防止 `0.2.27` 提权自动更新时把新版装进管理员账号自己的 `%LOCALAPPDATA%` 造成桌面“双份软件”。
2. **合并安全 NSIS 逻辑（`installer.nsh` + `orca-installer-hooks.nsh`）**：
   - 完整保留 `0.2.27` 的 `XINGMANG_INSTALL_DIRECTORY_SDDL`（自选安装目录锁属主防提权）与 `Format=2` 清单式升级卸载（`afterPack` 继续生成 `XINGMANG_PACKAGE_ENTRIES`，绝不 `RMDir /r $INSTDIR`）。
   - **进程查杀只准按 `$INSTDIR` 路径前缀精确匹配**（`QueryFullProcessImageNameW`），**彻底禁用 `taskkill /IM`**（防止误杀 Orca 复制到 `%LOCALAPPDATA%` 下脱离安装目录运行的常驻终端守护进程）。
   - 修正 Orca 安装钩子中 `SetShellVarContext current` 在 UAC 提权时指向管理员目录的 Bug（安装锁收归 `ProgramData` 并做 SDDL 保护）。
   - 剔除 Orca 不兼容星芒路径的 `windows-update-install-directory.ts`（拒含空格路径）与 `windows-bridge-onehop`。
3. **Ed25519 v1+v2 双签与提权更新交接**：
   - 更新清单必须保留 `0.2.27` 验签所需的 **v1/v2 分站 Ed25519 签名**（`xingmangSignature` / `xingmangSiteSignature`），`1.0.0` 自身更新器在无 Authenticode 证书期间必须完整移植 `verified-install.ps1` 与 `windows-update-handoff.ts`。
   - **双站 6 切口复用**：保持 `resolvePackageSite()` fail-closed 校验、`extraMetadata.xingmangPackageSite`、`generic` 分站更新源、Ed25519 分站签名、账号域锁死，以及 `verify-package-site.cjs` / `publish-guard.cjs --other-site` 双门禁；**彻底移除 Orca 原生 GitHub Release Feed**。
4. **`electronFuses.runAsNode` 校准（P0）**：
   - Orca 守护进程、CLI 重定向、`mcp connect`、`orcad-local-serve` 等强依赖 `ELECTRON_RUN_AS_NODE=1`（同时存在 50+ `asarUnpack` 项）。
   - **V1.0 阶段放开 `RunAsNode=ENABLE`、`onlyLoadAppFromAsar=false`**，但**必须死守**：`EnableNodeOptionsEnvironmentVariable=DISABLE`、`EnableNodeCliInspectArguments=DISABLE`、`grantFileProtocolExtraPrivileges=false`、`enableCookieEncryption=true`；更新 `electron-fuse-hardening.cjs` 与 `verify-packaged-hardening.cjs` 为受控豁免模式，并由 CI 门禁死守“任何提权边界/外部子进程均剥离 `ELECTRON_RUN_AS_NODE`（守住 `AGENTS.md` I2）”。长期可在将守护进程迁往独立 `utilityProcess` 或精简 pinned Node 后重新关闭。

### 2.3 macOS 权限修复与未来证书切换策略
1. **立即修复 `SIGABRT` 闪退风险**：`0.2.27` 曾把 `NSMicrophoneUsageDescription` 等设成 `null` 删除。1.0 必须恢复中文 `NSMicrophoneUsageDescription`、`NSCameraUsageDescription`、`NSAudioCaptureUsageDescription`、`NSScreenCaptureUsageDescription`、`NSAppleEventsUsageDescription`，并同步更新 `verify-macos-free-artifacts.cjs`（拆分为按主包 / 嵌套 `.app` / 原生助手的最小权限白名单）。
2. **嵌套二进制与启动零骚扰**：对 3 个嵌套 `.app`（`Computer Use`、`Menu Bar`、`Agents/Terminal Host`）、`Contents/MacOS/` 下辅助二进制以及 `koffi`/`transcribe-cpp` 全套 `.dylib` 按依赖拓扑由内向外递归签名；替换硬编码的 `ORCA_MAC_TEAM_ID = '6CX3WHS9HZ'` 与 `com.stablyai.orca.*`；应用启动阶段 **0 权限弹窗**，仅在用户主动触发语音或电脑操控时先弹白话预告卡再唤起系统授权。
3. **自签与未来切 Developer ID 的衔接预案**：
   - 在暂缓购买 Apple Developer ID（99 美元/年）期间，沿用现役免费自签证书可保证 Mac 老客原地静默覆盖升级（需向用户清晰告知自签期间版本更新后会重置辅助功能/录屏 TCC 授权，并提供“一键直达系统设置”恢复向导）。
   - **未来采购 Apple Developer ID 时**：因 Squirrel.Mac Designated Requirement 钉死叶证书 SHA-1，切换前必须先用旧自签发一版极轻 **`0.2.28` / `1.0.x` 过渡引导版**，引导老 Mac 用户手工下载拖入一次公证 DMG 覆写（覆盖后即永久告别钥匙串反复弹窗；同时完整保留 `realm-account-vault.ts` 的 Keychain 拒权探针保护，误点拒绝绝不清空凭据库）。
   - 关注系统版本基线差异：`0.2.27` 支持 macOS `13.0+`，Orca 依赖 `13.5`（Node 24 运行时约束），发版前需明确兼容测试下限并在不兼容旧系统上提前提示，不静默崩溃。
   - **DMG 公证铁律**：一旦启用公证，必须遵循「`.app` 签名公证 → 先压 `ULFO`/`ULMO` → 对 DMG `codesign` → `notarytool` 公证 → `stapler staple`」，严禁公证后二次重压破坏票据。

### 2.4 Mihomo 残余代理兜底 & 老数据零改动保护 & 升级告知边界
1. **2×`lstat` 极轻系统代理兜底**：彻底移除 30 MB Mihomo 内核与加速 worker；仅在主进程启动延迟阶段做 `lstat(<userData>/acceleration-development/proxy-lease.json)` 与 `.lock` 检查，99.9% 无残留用户 0 开销；一旦命中租约，**完整保留并执行老版 `restoreSystemProxyFromLease()` CAS 还原逻辑**（仅当系统代理仍指回星芒旧端口时还原，绝不覆盖用户自己的 Clash/代理设置）。同时保留 `stale-proxy-environment.ts` 清理子进程僵尸环境变量。
2. **「0.2.27 历史保险箱」严禁复用写回型老接口**：
   - 新无限画布使用独立存储目录；`uninstall-cleanup.ts` 严禁触碰旧 `canvas-projects/`、`XingmangAI/`、`星芒画布/` 与 `chat-history/`；
   - **纯只读与显式导出分离**：历史保险箱不得调用会改写 `lastOpenedAt` 的 `canvas-project-store.ts:open()`、在损坏/安全校验拒绝时把文件改名为 `.corrupt-*.bak` 的 `AiVideoTaskStore.read()`/`list()`（`ai-video-task-store.ts:403-423`）、自动导入新项目的 `canvas-window.ts` 双击导入器，或调用 `forgetLegacyHistory()` 清理索引的旧聊天读取函数；必须改为独立的零写入预览器 + 用户主动「导出副本到新位置」，并经“只读目录连续预览两次，原件哈希/`lastOpenedAt`/项目计数/已清空聊天及损坏占位文件均 0 变更”断言验收。
3. **升级前已扣费在途任务的兼容性收件箱（明确 `0.2.27` vs `0.2.28` 回退边界与全恢复路径）**：针对 `0.2.27` 遗留的磁盘暂存图（实盘目录 `ai-unsaved-images/`，模块 `ai-unsaved-image-stash`）、在途画布视频与剪辑视频任务（`canvas-video-tasks/`、`chat-video-tasks/`），`1.0.0` 设立按 `(siteId, userId)` 隔离的只读接收与归档收件箱——升级后原账号登录可一次性续查取回并存入新 `v1` 目录（异号不可见，绝不写回老 `.xingcanvas` 项目文件，0 新增付费 POST）。同时因未改造的 `0.2.27` 不识别 `v1` 完成记录且 `ai-video-service.ts:783-805` 在“成片落盘”与“完成标记提交”之间中断时旧队列仍保留任务记录，正式支持的回退版本 `0.2.28` 须合入**覆盖登录自动续查、定时轮询与用户手动点击重试（`resumeRequest`/`useVideoStudio`）的全路径无上限 `v1` 交付记录识别**（**严禁仅依赖上限 100 条的旧 `finished` 表**，已交付直接定位成片、无法判定进入待核对而非返回 `null` 触发重提；同时明确强行退回未经改造的 `0.2.27` 无法识别跨目录完成标记）；验收须模拟「`0.2.27` 直升 + 成片落盘后回执前中断 → 回退 `0.2.28` → 再完成 101 单后点击首单重试」，断言新增生成 POST = 0、旧库 0 改写且每笔作品最多交付一次。
4. **「升级前弹窗」vs「首启欢迎卡」两条路径严格拆分（不误用 `minimumVersion`）**：
   - 已核实 `0.2.27`（`update-install-prompt.ts:77-112, 383-398`）文案已固化且 Windows 标准账户与 Mac 闲时无窗路径会跳过提示；同时 `updater.ts:1267` 在 `Boolean(minimumRequired)` 为真时会**绕过 `stagingPercentage`**，且 `latest.yml` 切向 `1.0.0` 后无法靠 `minimumVersion: "0.2.28"` 强迫离线跳级老客先装 `0.2.28`。
   - 因此 **“升级前 10 秒大版本专属弹窗”仅作为先推 `0.2.28` 过渡版（在 `latest.yml` 指向 `1.0.0` 前单推窗口期，且绝不开启会击穿放量的 `minimumVersion` 强挡）对当时在线老客的加强告知**；对于过渡期离线、直接从 `0.2.27` 跳级或手工安装包升级的老客，统一由 **`1.0.0` 首次启动过渡欢迎卡 + 历史保险箱 + 7 天 `0.2.28` 经典版回退直链** 兜底告知与退路，不再把无法靠 `0.2.27` 兑现的升级前弹窗当作唯一前置承诺。

---

## 3. 原仓演进、公开仓防抄袭隔离与构建架构

### 3.1 `v1-orca` 三区物理目录（零 `.patch` 地狱）
留在原 PUBLIC 仓 `xufei5620/xingmang-ai-manager` 不锁仓：`main` 继续维护 `0.2.28` 过渡与回滚线，新建 `v1-orca` 分支开发 `1.0.0`。采用“物理三区 + 补丁预算门禁”架构，支撑 **前期里程碑挑拣同步 → 后期按需一键买断自研**：

```text
03-ai-manager/ (branch: v1-orca)
├── electron/                    # 【星芒安全与商业核心底座 · 保持不走 bundler 可审计】
│   ├── ...                      #   I1–I15 信任边界、双站 AuthFlow/线路/CLI配置/更新/codex-remote 底座
│   └── adapters/                # 【唯一桥接层】Loopback Credential Broker、画布 IPC 宿主桥、遥控适配、黑名单守卫
├── vendor/                      # 【上游纯净区 · 完整保留 MIT LICENSE 与 NOTICE】
│   ├── orca/                    #   Orca v1.4.316 源码（改动严格受 `// XINGMANG-HOOK:` 预算门禁约束）
│   └── infinite-canvas/         #   infinite-canvas v1.1.0 独立子工作区（独立打包至 dist-canvas/）
├── xingmang/                    # 【星芒自研商业区 · Source-Available】
│   ├── core/                    #   纯无 Node 依赖契约层（tsconfig 映射 `@xingmang/core/*`）
│   ├── panels/                  #   原生 React 星芒面板（登录/余额/历史保险箱/设置/余额确认卡）
│   └── overlays/                #   非侵入覆写层（深浅双主题 CSS Variables、~300 条 i18n 品牌词条覆写、去云 stub）
├── bundled-catalog/             # 随包兜底快照（无密文商业配方的通用模板与能力快照）
└── scripts/                     # 升级原有门禁 + 新增 verify-vendor-diff-budget / verify-brand-scrub 门禁
```

### 3.2 PUBLIC 公开仓防换皮与防 DMCA 停摆隔离
1. **“引擎开源、商业燃料云端化 + 逻辑能力 ID 契约”**：公开仓只保留通用渲染器、协议骨架与 1 套 Demo 模板；精选电商双槽工作流配方、高转化提示词、模型评测倍率与能力路由表**全部脱离 Git 仓**，客户登录星芒账号后由主进程拉取（并做本地签名缓存兜底）。模板引用星芒私有**逻辑能力 ID**（如 `xm.ecom.promo.v1`）而非裸模型名，彻底防止同行 1 小时克隆换皮。
2. **敏感视觉包与法务敏感受控外置**：精品品牌视觉资产包在受保护的 `publish-release` 审批阶段从受限私有存储拉取注入；给 `@anthropic-ai/claude-agent-sdk`、微信 iLink 协议适配器建立明确法律隔离边界（第三方目录保留 MIT 版权，星芒自研区声明 Source-Available 禁止商用换皮与转接第三方 API）。
3. **发版与回滚防断链备份**：除 GitHub Actions 外，另备独立私有镜像仓库与可在本地 10 分钟独立签发 `service-status.json` / 执行 `rollback-release` 的离线应急脚本，确保极端情况主仓异常时线上仍可止血。

### 3.3 工具链大一统与 CI 优化
- **统一工具链**：`v1-orca` 切换至 **`pnpm@12.18.0` + Node `24.22.3` + Bun `1.5.0` + Electron 45 + Rust toolchain + Xcode Swift**，保留 Orca 的 32 个 `patchedDependencies`（含消除 Defender 误报的 `@vscode/windows-process-tree` 补丁和 ConPTY 修复）。
- **子包依存隔离**：`infinite-canvas`（`zod v3` + `lucide-react v1`）与 Orca（`zod v4` + `lucide-react 0.577`）必须物理隔离构建为独立产物 `dist-canvas/`，绝不混进同一渲染器依赖树。
- **CI 双包编译瘦身与站点防混装边界**：`publish-release.yml` 与 `macos-build` 只跨站共享已验证与站点完全无关的原生二进制缓存（Rust/Swift/C++/Electron、`dist-canvas/`）；主进程与渲染层 JS **严禁**直接复制含构建期 `__XM_SITE__` 的产物冒充另一站——要么将全部选站与客服二维码收口为运行期唯一读 `package-site.ts`（`extraMetadata.xingmangPackageSite`），要么双站各自独立执行轻量 Vite/esbuild 打包。由于现行 `scripts/verify-package-site.cjs:63-87` 仅校验 `app-update.yml` 与 `package.json`（会放过混装的异站服务 JS，而共享运行时面板如 `panel.js` 当前可能字节相同），双包门禁须升级为对最终包实测核对**服务入口实际选站、欢迎页客服、工作台反馈二维码与更新源四项**，并加入「故意交换 `xm`/`api` 服务 JS → 门禁报错拒绝」负向测试（不武断要求所有共享渲染 JS 字节不同）。

### 3.4 本地未提交工作区与已有资产处置矩阵（待后续备份阶段执行）
- **开工前高危备份清单（只拷不删）**：`03-ai-manager-rust`（含 4.58 万行未提交代码 + 16 万行 `rust/scratch/`）、`xm-orca`（0 提交）、`<TEMP_PROTOTYPE>/product`（0 提交）。冻结独立历史仓库 `xingmang-rust` 与 PR `#2556~#2558`。
- **`xm-orca` 20 个 `electron/` 文件改造规则**：其中 6 个直接合入、4 个借壳改 `account:sync-managed-cli-keys` 契约的直接废弃拆出独立通道（保留双向拒绝回归）；另外 10 个合入前**必须修复已查出的 4 P0 + 5 P1 暗雷**（将 `preserveToolPermissions` 精准拆界，**绝不允许跳过**，且按缺项/`true`/`false` 三态单独断言：Grok `turnOffGrokVideoTools` 防每次 3.84 美元白扣费、Claude `denyClaudeRelayTool`/`skipClaudeWebFetchPreflight`、Codex `leaveCodexDesktopChatGptWorkMode`/`keepCodexRelayResponsesUninterrupted`；同时修死 Windows Grok「允许自动修复托管钩子」经重启后从 `controller` 读配置路径触发回流、底层 `account-cli-provisioner.ts` 多工具子集 `>1` 项调用静默全签（面板入口 `policy.ts:41-44` 当前已拦多选，须在面板与底层两层分别设回归约束）与 Antigravity 旧变量不退役、点击“打开桌面端”在已配置同站时只启动不剥除 `gateway.custom`/自选菜单、纯换线按原读取快照仅改地址、切回官方走无损文本级可逆恢复防 `JSON.parse` 舍入大整数与抹掉同期用户编辑）。
- **`integrations/orca/` 资产留/扔与“废弃”范围明确**：复用 `host/realm/*`、`host/tools/{access,routes,status,roots,antigravity-guard}` 与 `panel/` 纯业务状态机及单测；`WebContentsView` 外挂浮窗、11 层 `.patch` 队列、`preview/` 与打包热补丁脚本**不随正式商用包交付**（即不再作为生产运行时方案），但**须保留一套可还原旧样板的行为对照测试脚本（覆盖登录、左栏、设置、画布切换及同上游快照更新冲突基线）**，直到新三区架构在同组行为测试与双站验收全部超越后再正式退役清理；并修复已证实的 `#2561` `2c8a6cf8` 跨零点翻页空行（`meter.ts`）、`usage-ledger.ts` 构造账本行边界过早压平为标量 `quota`（必须自账本构造阶段起直接保留可空 `actualCostUsd: number | null`、`totalCostUsd: number | null` 与 `billingType: 'balance' | 'subscription' | null`，严禁到面板才补救）与 `scanTruncated` 混用（`meter.ts`）、`__XM_APP_ROOT__` 绝对路径（`build.mjs`）及 `surface.ts` 切号缺少「持久化归属 `(siteId, userId)` + 会话执行租约 `(siteId, userId, sessionRevision)`」双重校验问题。
- **Rust 资产分期吸收**：V1.0 **只用纯 TS 吸收阻塞主链路的 3 套核心算法**（`BigInt` 微美元计费与 `expiry_limited` 判定、绑定单次登录的 `Review` 一次性扣费令牌、价格表 `1e-500` 假零防御与反回显）；其余 3 套算法参考、`crates/media`+`native-media` 零 FFmpeg MP4 合成器（修 4 处隐患后抽 3~6 MB `xingmang-compose.exe`）与 `xm-win-helper.exe`（替掉 24~27s 慢 PowerShell）规划在 **V1.1** 落地。

---

## 4. Orca 全能力保留与“去云去品牌零破坏”手术清单

### 4.1 零阉割自然分层呈现
- 顶部常驻 **「标准创作 ｜ 极客工作台」** 一键切换胶囊（零功能裁剪）：
  - **标准创作**（新客与纯做图/文案用户默认）：仅突出「首页（模板场景）」「做图画布」「AI 对话」「桌面助理」，隐藏底层研发黑话，技术词全做白话映射；
  - **极客工作台**（检测到 `0.2.27` 已装 CLI 或手动一键切入）：100% 展示完整 Orca 工作台、Worktree、多 Agent 编排、PTY 终端、Diff/PR 审查、内嵌浏览器、定时自动化、MCP、远端与模拟器。

### 4.2 去上游云「3 禁删 + 7 拔钉」精确边界
- **3 处（含 1 分支）严禁整目录删除**：
  1. `src/main/connector-cloud/`：**飞书连接器 `src/main/lark/` 强复用其中 3 个本地文件**，只能断云连接、留本地壳；
  2. `src/main/core-desktop/bot-subsystems-demand.ts`：同时负责本地 **定时任务（Automations）** 懒加载，不可误删；
  3. `src/main/orca-profiles/` & `src/main/foreign-sqlite-readers/`：前者是本地多 Profile/SQLite 根底座（同时含 `active-team-capabilities.ts` 本地常放行桩，214 处引用）；后者包含 Codex/Cursor/OpenCode 读取器，只能摘除 `browser-*` 分支。
- **正确去云总开关 + 7 处绕过出网点拔除**：
  - 将 `profile-cloud-auth-config.ts` 的 `getOrcaCloudAuthConfig()` 锁死返回 `{ configured: false }`（自动切断 `login.onorca.dev`/`relay.onorca.dev`/`connector.orca.dev`）；
  - 定点拔除 7 处绕过该开关的出网点：① `push.onorca.dev`（`main-process-push-startup.ts`）；② Android 模拟器 `scrcpy-server-download.ts` 直连 GitHub（**必须镜像到星芒存储或随包内置，否则国内模拟器必黑屏**）；③ `updater-emergency-policy.ts` & `rollout-flags.ts`；④ `StarNagService` 求标星；⑤ `feature-wall` 9.19 MB 英文媒体（先迁出混装在里面的 Computer Use 权限检测与 Git AI Commit 选择器再删媒体）；⑥ Artifact/Skill/Bot 云分享 RPC；⑦ 社区插件源、`www.google.com/s2/favicons`、`dns.google/resolve`、`schemastore.org`、PostHog 遥测空壳、`heic-to`（LGPL 省 3 MB）、Chrome 窃密式 Cookie/密码导入器（高危杀软误报源）及 8 个非中英语种（省 ~16 MB）。

### 4.3 换皮不断链修正 & 防回流门禁
- 修正 4 处源码硬编码：Windows 保持 ASCII `userData`、修改 `model-cache-path.ts` 与 `daemon-host-relocation.ts` 的 `'Orca'` 路径常量、修改 `dev-instance-identity.ts` 的 `BASE_APP_USER_MODEL_ID` 为 `com.xingmang.ai.manager`、将 6 处 `orca://` 统一抽为 `APP_PROTOCOL_SCHEME = 'xingmang'`（并与 `0.2.27` 深链路由合并）；macOS 嵌套 Helper 路径（`macos-native-provider-paths.ts`、`mac-menu-bar-child.ts`）与构建脚本同源绑定。
- 对外展示词条与图标 100% 白标（含改造 `locale-brand-mistranslations.mjs` 防止把中文强转回 `Orca`），内部生态契约（`.orca` / `ORCA_*` / `orca-plugin.json`）一期保留兼容并新增 `xm` CLI 别名。
- 上线双层 CI 门禁 `verify-brand-scrub`（同时扫源码与 `out/`/`dist-canvas/`/`app.asar` 编译产物）：阻断黑名单域名/包名、非白名单外链域名（必须人工登记）以及表层 Orca 品牌泄露。

---

## 5. 星芒中转站零配置无缝接入（双站平权闭环）

### 5.1 统一凭据中枢（零 Key 暴露）与外部 CLI 三层授权边界
- 用户只需走 **强登录门禁（复用 `0.2.27` AuthFlow）→ 结束**；全端无需手动填 URL 或复制 Key，线路 1 / 线路 2 自动故障转移与底栏余额实时同步全部自动生效。
- CLI 工具在登录后秒进工作台的同时采用 **按需国内镜像一键安装**（守住 npm 官方 SHA-512 对账与 I1/I8/I9 事务安全写）；二级设置保留「切回官方 Claude/Codex 账号」入口。
- **「工作台内嵌」vs「外部系统 CLI」三层物理与授权边界（纠正 `roots.ts:18` 打包态直接指向真实外部目录的设计歧义）**：
  1. **L1 工作台内嵌即用（零改外部，真 Key 永不出主进程）**：客户登录星芒后，工作台内嵌 Native Chat、Agent 编排及内置终端通过主进程 Loopback Credential Broker 与工作台专属隔离运行时目录（含打包态空目录隔离）运行，**绝不擅自写入或覆盖用户外部 `~/.claude`、`~/.codex`、已有 `CODEX_HOME` 或官方登录**；「真 Key 永不出主进程」严格作用于该内嵌会话与无限画布。
  2. **L2 外部 CLI 接管（显式动作 + 目录与版本绑定 + 原子备份 + UI 撤销与防换根/防抹后改）**：启动后只读探测外部目录；仅当用户主动点击「同时接入外部 CLI」并确认**绝对目标根目录**后，才复用 `0.2.27` `official-credential-service.ts` 原子建备份并写入外部配置（无论原目录有官方配置还是空目录），并记录「初次接管目标绝对目录 + 写后文件版本指纹」。面板契约与设置页必须暴露**「一键恢复原外部配置」**撤销入口（不得套用 `backups.ts:405-422` 按当前 `CODEX_HOME` 重算相对路径的迁移恢复逻辑：**若检测到当前 `CODEX_HOME`/目录已切换，如 `A → B`，或用户接管后自行修改过文件，必须立即停下提示并拒绝静默改写 `B` 或抹掉用户后改内容**；原空目录撤销范围明示仅清理 `providerConfigPaths` 托管配置文件，对 `AGENTS.md` 或留存备份文件的处置策略须在界面写明）。
  3. **L3 会话来源粘性（细粒度站点+账号绑定）**：工作台会话持久绑定创建时的具体凭据来源 **`(xm-managed, siteId, userId)` vs `official`**（非笼统 `"星芒"` 标签），支持预置官方登录 + 自定义 `CODEX_HOME` 环境下星芒会话 A 与官方会话 B 并存、重启续聊各自沿用原来源不串线。

### 5.2 Orca 侧 3 大接缝与 Claude Agent SDK 8 坑修复
1. **L1 隔离运行与 L2 显式外部写锁统一**：内嵌路径与 L2 显式外部写入均合入星芒 I8/I9 原子写队列，严格禁掉 Orca 自身的 `ClaudeProfileRouter`（防未授权覆写 `CLAUDE_CONFIG_DIR`）与 Codex 独立托管目录抢权。
2. **主进程「本地回环凭据网关（Loopback Credential Broker）」**：绑定 `127.0.0.1:<随机端口>` + 高熵一次性 `session-nonce` + `Host` 白名单，Orca Native Chat / 多 Agent / AI Commit 等调用通过网关透明注入星芒 `chat-credential-coordinator` + `relay-line-fetch` 真实凭据与线路（内嵌会话真 Key 永不出主进程，切号毫秒级热切换）。
3. **关闭海外官方探测 + 修复 Claude Agent SDK 8 坑**：禁止后台直连 `api.anthropic.com/api/oauth/usage` 与 `chatgpt.com/backend-api/*`；调用 Claude Agent SDK 前强制剥离残留 `ANTHROPIC_API_KEY`（防 `x-api-key` 压倒 `Bearer` 致 401）、清零 `BEDROCK/VERTEX/MANTLE/GATEWAY` 环境变量、硬设 `CLAUDE_CODE_ARTIFACT=0`/`DISABLE_AUTOUPDATER=1`/`DISABLE_NONESSENTIAL_TRAFFIC=1`、保留 `permissions.deny: ["Artifact","DesignSync"]` 与 `skipWebFetchPreflight`、Windows **必须传原生 `claude.exe` 而非 `claude.cmd`**（防 `cmd.exe` 命令注入违背 I1）；云端语音端点改走星芒中转 `/v1/audio/transcriptions`。另须单列 SDK 仓库许可、随包分发、本地认证与代结算边界，并维持“剥离该 SDK 后其余能力独立构建运行”的离线验证。

### 5.3 双站（`new-api` vs `sub2api`）真实差异排查与平权实现
- 源码核实表明 `0.2.27` 中 `solov-api`（`api.solov.cc`）视频生成被 `bootstrap/ai-services.ts` 硬编码禁用、全仓未接 `/v1/audio/speech`、且 `sub2api` 缺少 `GET /api/user/models?group=`、价目接口与 `X-Oneapi-Request-Id` 对账；同时 `sub2api` 余额不足返 403 `billing_error` 会被 `infinite-canvas` 误判为 `MODEL_AUTH`；另外 **`sub2api` 用量记录本身已直接返回美元实付 `actual_cost` 与倍率前费用 `total_cost`（`sub2api-relay-backend.ts:113-122`、`UsageDetails.tsx:56-95`），不应强绑余额查询才能换算显示，且实付严禁用 `total_cost` 兜底**。
- **平权实现规范**：
  1. 开工前（M0 `09-sub2api-parity-recon.md`）先实测确认 `xm.solov.cc` 与 `api.solov.cc`（含各自线路 2 `xm-direct`/`api-direct` nginx 白名单）对 `/v1/videos`、`/v1/audio/speech`、`/v1/images/edits` 及 `chat/completions` 音频模态的放通情况；
  2. 客户端全面摘除对 `solov-api` 的硬禁用，为 `infinite-canvas` 代理桥统一接入 `classifySub2apiBillingFailure` + `classifyRelayQuotaFailure` 错误归类，并在双站各自校验 `openai-image`（`image[]`/`output_format`）与 `openai-chat-image`（`extra_body.google.image_config`）参数适配；在 **`usage-ledger` 构造账本行边界**直接保留可空 `actualCostUsd`、`totalCostUsd`（单列倍率前费用）与 `billingType`（**严禁先压平为标量 `quota`**），对 `sub2api` **实付栏仅读取有效 `actualCostUsd`**（`0` 显示 `$0.00`，缺失留 `null` 显示 `—`，**严禁用倍率前费用 `totalCostUsd` 兜底**），同步标明「订阅额度」vs「账号余额」扣费来源（绝不把订阅消耗解释为现金余额扣款），彻底与余额查询解耦并拆开 `costAvailable` 与 `scanTruncated`（5 笔对照：仅倍率前 0.75、余额实付 0.75、订阅抵扣 0.75、实付 0 且倍率前 0.50、双缺失，在余额成功/失败两态下均显示「`—`、余额 `$0.75`、订阅 `$0.75`、余额 `$0.00`、`—`」，均不报扫描截断）；
  3. **`new-api` 防 429 护栏**：所有目录查询必须走 `GET /api/user/models?group=`，**严禁**让多 Agent 或画布扫描触发消耗 `CriticalRateLimit`（20 次/20 分钟封 IP）的 Key 明文接口；`sub2api` 侧加分组模型本地 TTL 缓存 + 单分组签发防抖锁；
  4. 界面严格按 **「当前账号实际可用模型 ∩ 该站已验证通过的协议族」** 动态亮灯：未上音频模型时自动隐藏「音频创作」Tab，一旦中转站上线并更新云端能力表，老客户端免升级自动亮灯生效。

---

## 6. 新无限画布融合、云端协议表与场景模板引擎规格

### 6.1 嵌入方式与 I15 安全隔离
- **布局与视图**：主窗口最左统一导航条 + 右侧全幅渲染 `infinite-canvas`，保留 **`画布 / 创作 / 资产 / 素材`** 4 个原生视图，同时提供一键与左侧工作台同屏分屏 / 切回工作台能力。
- **物理隔离容器（守住 I15）**：严禁把画布直接混编进主渲染 DOM；必须采用独立 **`WebContentsView` + 独立 origin（`xingmang-canvas://`）+ 独立 `canvas-preload.ts` + 严格 CSP**，渲染层 `window.xingmang === undefined`；协调主窗口下拉/模态/设置的 z-order 遮罩（补齐缺失遮罩点）与输入快捷键（不抢画布 `Ctrl+V`/`Cmd+Z`/滚轮缩放）。
- **彻底清杂与主题同步**：去掉 12 家竞品赞助商、`apps/web`（百度/GA 埋点）、7 个 GitHub 提示词源、远程插件市场与 WebDAV/S3；修掉 `index.html` 主题缓存键拼写错误（少了 `-v1`），改为首屏 `?theme=` 参数注入 + 宿主桥主题广播，彻底消除“左白右黑”割裂。

### 6.2 账号隔离存储与非 C 盘大素材防呆
- **废除浏览器 IndexedDB 与上游明文 HTTP 服务**：切为主进程 IPC 托管的 `FsStorage`，持久化数据物理路径定为 **`<customRoot>/<realmId>/user-<userId>/...`**（明确拆开 **持久化归属键 `(siteId, userId)`** 与 **会话执行租约 `(siteId, userId, sessionRevision)`**——切换同数字 `userId` 跨站不撞目录，重登 A 可找回原草稿与作品，但 A 前次登录积压的副窗口恢复、延时回调与待审批请求在 B 登录及 A 重登时执行次数必为 0，需当前会话重新授权），切号释放 `.canvas.lock` 并刷新隔离作用域的 `device_preferences`。
- **非 C 盘引导与 I8 边界兼容**：
  - 首次使用引导一键推荐空间最大的本地非 C 盘（如 `D:\星芒AI素材`）；
  - 手动选目录强校验 **4 大防呆规则**：选盘根目录自动建专属子目录、硬拦截 U 盘/移动硬盘、预警百度网盘/OneDrive/iCloud 同步盘、温和提醒桌面/文档仍在 C 盘；严禁指向软链/重解析点或网络共享盘（守 I8）；
  - 更改存储目录时默认自动执行跨盘校验搬家（保留多根只读回退栈与 `.xingmang-media-root.json` 标识，防卸载重装或盘符漂移后丢图）。

### 6.3 云端动态能力表 & 纯数据场景模板引擎 & 增值功能
1. **主进程固化强类型协议族 + `model-capabilities.json`（含 1.0 视频范围硬边界）**：
   - 主进程固化 4 套经过实测的强类型执行器（Chat/Multimodal、Images、Audio Speech、参数化异步 Video，完整承接 `0.2.27` 写前落盘防重扣、120 MB 大素材上传超时、Clash Fake-IP `198.18.0.0/15` 放行与 `/content` 兜底下载）。
   - **V1.0 视频交付硬边界**：`1.0.0` 已移除旧 `canvas-v2` 且原生合片器 `xingmang-compose.exe` 排入 `1.1`，因此 **V1.0 仅支持单段 AI 视频生成、首尾帧/图生视频、抽帧与单段 MP4 下载保存，不包含多段离线时间轴拼接、顺序调整与裁剪导出成片**（该能力明确归属 `1.1` 验收）。
   - 云端 `model-capabilities.json` 强制使用 `XINGMANG_UPDATE_SIGNING_KEY` **Ed25519 独立域分离头验签 + `issuedAt` 防回放**（沿用 `acceleration-online-nodes.ts` 机制），仅允许声明模型与**封闭协议族枚举**绑定、参数范围、`costTier`、站点适配与 `minAppVersion`，**严禁下发自定义任意 URL 或脚本表达式**；验签失败按条目/整表安全退回随包兜底快照。
2. **「星芒场景模板引擎」（纯数据声明式 JSON，零 DSL 注入风险）**：
   - 同样走 Ed25519 验签（`xingmang-canvas-templates/v1`）+ 硬编码节点数/并发上限 + 受控预览图策略；
   - 仅支持 `meta`（名称/分类/逻辑能力 ID）+ `slots`（4 种静态表单控件 `image/text/select/ratio`）+ `graph`（标准画布 JSON + `{{slot.<id>}}` 占位替换），用户应用模板后仍可在画布内自由微调；
   - **V1.0 首批内置「电商商品宣传图（参考图 + 自有产品图双槽）」模板**（结合 `canvas-reference-order` 与逻辑能力 ID 解析）。
3. **本地 ONNX 4 倍免费放大 & 画布 MCP 闭环**：
   - 直接复用 `0.2.27` 的 `image-upscale.ts`（ONNX Real-ESRGAN 2x/4x），画布提供「本地免费 4x 超分」与「云端精修放大」双选项；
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
    2. **明确失败**（服务端 4xx 明确拒收或异步任务状态 `failed`）：`xm` 站仅在取得响应头 `x-oneapi-request-id` 并查账实扣为 0 后标注「已确认未扣费」，`api` 站及未查实前一律显示「任务失败，实际扣费以账单明细为准」；**一旦此前已拿回持久化 `taskId` 且轮询阶段遇到 `403`，绝不允许把先前已受理任务降级标为「未提交」**；
    3. **结果待核对 / 首包前断线超时**（无响应头账单 ID 或已得 `taskId` 但轮询中断）：写前按本地 `requestId` 落盘锁定并跨重启保留待核对态（仅有本地 `requestId`、无 `taskId` 时不承诺必可自动取回），**UI 禁止自动重发或新起同类扣费提交**；同时**严禁沿用 `ai-video-task-store.ts:360-361` 固定 100 笔上限静默淘汰最早一笔待核对记录**——改为安全扩容或在容量满时先拒绝新付费提交，确保新单取消、重启或回退后未闭环旧单永不被挤掉返回 `null`；
    4. **已扣费但保存/下载失败（按实际恢复凭据严格细分 4 路）**：① 若 `ai-unsaved-image-stash` 已成功落盘（`disk`）或持有服务端可续查 `taskId`，提示「清理空间后重启/运行期间自动存入」；② 若**仅保留在内存（`memory`，`ai-image-service.ts:275`）**，**必须提示「退出后将丢失！请暂勿退出星芒，先清理空间等待原进程补存，勿重新生成」**；③ 若协议适配器允许返回临时下载 URL（非直接字节且无 `taskId`）而在下载阶段中断（`ai-image-service.ts:731-819`），须以 `(siteId, userId, projectId, requestId)` 隔离暂存防止跨账号/同请求号互相覆盖，**暂勿退出、提供「重新下载原图」**并防双击重发（`403/404/410` 过期即清理入口并引导核对原单；若 1.0 全部收口为直接收字节则以协议白名单与适配器单测封闭该路径）；④ 若磁盘、内存与链接均未保住（`null`），直白提示「暂无可恢复本地副本，请勿直接重试并核对原单」；全部子路径均断言总生成 `POST = 1`。
- **双渠道遥控（V1.0 范围收窄为纯消息渠道）**：V1.0 直接复用 `0.2.27` `codex-remote-*` 飞书/微信基础设施抽象共享执行目标，结合 Orca 飞书 3 秒扫码建应用；高危桌面动作必须经过 10 分钟一次性审批卡片确认。由于配套手机客户端排在 V1.2，V1.0 不向外承诺独立的手机扫码端入口。
- **三合一脱敏诊断包**：一键汇总 ① 星芒核心日志/自检/线路摘要 + ② Orca daemon/MCP 握手日志 + ③ 画布协议与错误日志，强制过 `redaction-patterns.ts` + 路径脱敏，**硬排除**电脑操控截图、聊天正文、画布提示词正文、遥控凭据及所有 Key/Cookie/Token。

### 7.4 全新品牌视觉规范要求
- 默认采用 **深色专业优先**，同步维护高质量 **浅色主题**；统一导航栏、工作台、终端、右侧 `WebContentsView` 画布、登录与确认弹窗的主题 Token，彻底消除原型图左白右黑视觉割裂；M1 开工前由视觉设计与 `08-brand` 资产共同定稿。

---

## 8. 实施路线、DoR 契约、QA 矩阵、灰度回滚与远期规划

### 8.1 开工前必须冻结的 10 份工程契约（Definition of Ready）
1. `01-monorepo-toolchain.md`（pnpm/Node/Bun/Rust/Swift/Electron 45 与双站原生复用构建方案）
2. `02-directory-and-gates.md`（三区目录、`WebContentsView` 坐标遮罩与 `scripts/verify-*` 改造范围）
3. `03-electron-fuses-decision.md`（`RunAsNode=ENABLE` 受控豁免签字与 I2 隔离细则）
4. `04-storage-and-i8-contract.md`（`userData/orca/` 隔离、`FsStorage` 跨站账号分层、I8 非 C 盘实目录规则与多根回退栈）
5. `05-cloud-configs-schema.md`（`model-capabilities.json` 与纯数据模板 JSON Schema、Ed25519 域分离签名、分级确认卡阈值）
6. `06-mcp-and-remote-control.md`（画布 MCP 原语清单、主进程硬预算、`xm-cu-agent.exe` 协议、三层金融黑名单与三合一诊断包结构）
7. `07-orca-debrand-checklist.md`（184 Host / 385 URL 处置状态表、3 禁删 + 7 拔钉、白标词条与未登录冻结流）
8. `08-upgrade-and-rollback-sop.md`（Ed25519 v1+v2 双签、内测通道分流、Mihomo 2×`lstat` 还原、5 分钟停推 / 30 分钟离线回滚 SOP）
9. `09-sub2api-parity-recon.md`（实测验证 `api.solov.cc` 与 `xm.solov.cc` 视频/音频/编辑/直连白名单真实能力表）
10. `10-qa-acceptance-matrix.md`（全功能自动化/真机签核基线）

### 8.2 严格按依赖推进的 5 阶段路线（M0 → M4）
- **M0（基建与空壳升降级，约 1 周）**：先物理备份 3 处未提交本地目录；冻结 10 份契约；搭好 `v1-orca` 工具链与门禁；打出可装空壳包，真机跑通 **`0.2.28 → M0 空壳 → rollback 回 0.2.28`** 与 Mihomo 代理还原验证。
- **M1（星芒底座 + Orca 去云换皮，约 2 周）**：接入强登录门禁、Loopback Broker、CLI 按需安装、双站平权骨架；完成 Orca 去云去品牌与 ASCII 目录隔离；上线“启动崩溃安全舱”+ 双主题 + 顶部双视图切换。DoD：抓包对 Orca 原厂域出站请求 = **0**，Win/Mac Orca 全能力通过验收。
- **M2（新无限画布 + 云端能力/模板 + 历史保险箱，约 2 周）**：独立子包 + 右侧 `WebContentsView` + `FsStorage` 按账号隔离/非 C 盘 4 坑拦截搬家 + Ed25519 云端能力表/电商双槽模板 + 本地 4x 放大 + 余额确认卡 + 历史保险箱。DoD：`verify-canvas-renderer-boundary` 0 违规、篡改云端 JSON 1 字节 100% 拒收、双站业务全通。
- **M3（MCP + 电脑操控 + 语音 + 遥控，约 1.5~2 周）**：画布 MCP 与预算熔断 + `xm-cu-agent.exe`（送 360/火绒/Defender 过白）+ 红色 `ESC` 急停 + 三层金融黑名单 + COS/R2 离线语音（`.part` 续传与 `silero-vad`）+ 飞书/微信遥控 + 三合一诊断包。DoD：黑名单拦截率 **100%**、Win 杀软零连坐报毒、此时实机拍板 Win/Mac 证书采购决策。
- **M4（盲测灰度 → 阶梯放量，约 1 周）**：内部测试通道 3~5 天（含 **5~10 位真实非技术付费客户盲测**）→ 核验回滚包完整 → 主通道 `service-status.json` **20% → 50% → 100%** 三天阶梯全量推送 + 5 模块 1 分钟远程熔断值守。

### 8.3 9 大模块上线验收矩阵
1. **M-Auth**：强登录拦截；`xm`/`api` 双站登录/找回/记住密码/多号切换；切官方账号；未登录 Orca daemon 进程 = **0**。
2. **M-Orca Debrand**：5 分钟抓包原厂域名请求 = **0**；与本机原版 Orca 共存 0 锁/配置冲突；全端无 Orca 展示词与链接。
3. **M-Orca Workbench**：Worktree、PTY 终端、内嵌浏览器、Agent 编排、Diff/PR、Automations、模拟器、SSH 在 Win/Mac 全绿；保留 `#2561` 行为对照测试基线并验证“剥离 Claude Agent SDK 后其余工作台与画布可独立构建运行”。
4. **M-CLI**：无 Node 洁净机按需安装（保留 npm SHA-512 对账）；L1 工作台默认隔离（含打包态空目录 0 创建外部文件）/ L2 显式授权接入与 UI 一键恢复（含接管后用户手动改文件不静默抹掉、切换 `CODEX_HOME=A→B` 后撤销保持 `B` 原文件 0 变更，明示空目录卸载范围）/ L3 双会话重启精确 `(siteId, userId)` 来源粘性全部实测过关；Grok/Claude/Codex 中转保护项与权限保留（按缺项/`true`/`false` 三态）与「允许自动修复托管钩子」正交拆测，经同进程与新进程重启两轮读回验证无钩子回流，分别加面板与底层多工具子集回归约束，并加 Antigravity「打开同站保 `gateway.custom` 与用户菜单 / 换线按原快照 / 切回官方无损原文还原」回归。
5. **M-MCP**：全量画布 MCP 握手 100%；子进程环境中无明文 `sk-`。
6. **M-Canvas**：四视图切换；双站生图/改图/**单段视频生成与保存**（不含多段时间轴拼接）/电商双槽/本地 4x 放大；4 态余额确认与断网防重发（含输出目录可写但请求记录写失败时 `POST=0`、有 `taskId` 轮询遇 `403` 不回退“未提交”、预置 100 笔待核对+新单取消重启/回退后最早一笔仍保留待核对态不返回 `null`、内存暂存不退出提示及临时 URL 跨号隔离与防双击重下）；`(siteId, userId)` 与 `(siteId, userId, sessionRevision)` 双断言（同号切页保留、跨站同 ID 防撞、异号清零与过期重登不重放积压审批）；非 C 盘迁移重装不丢图；`window.xingmang === undefined`。
7. **M-Cloud**：签名通过即热更新，篡改 1 字节/旧时间戳 100% 退回随包兜底；断网零白屏；`service-status.json` 原样保留 `v1` `releaseGuardSignature` 兼容 `0.2.27`，新增 `switchesUpdatedAt`（同步写入本地开关缓存）与独立 `serviceSwitchesSignature`（`v2`），通过「乱序不覆写、重启保留、新戳显式解除」及「未改动 `0.2.27` 与 `1.0` 共读同份发布样例：`0.2.27` 照常采纳新增 `badVersions`，`1.0` 重启后拒绝晚到的旧开关」联合回归。
8. **M-Control & Speech & Vault**：黑名单拦截 10/10；急停 `< 300ms`；360/火绒零连坐隔离；241 MB 模型断网续传成功；诊断包 0 密文泄露；`0.2.27` 历史保险箱在只读目录连续预览 2 次 0 改写（不触发 `.corrupt-*.bak` 重命名），预置暂存图(`ai-unsaved-images/`)+双类在途视频跨升级进收件箱且模拟「`0.2.27` 直升与成片落盘后回执前中断 → 回退 `0.2.28` → 再完成 101 单后点击首单手动重试」，新增生成 `POST=0`、旧库 0 改写、每笔作品最多交付一次。
9. **M-Upgrade & Rollback**：`0.2.27`/`0.2.28`（含加速残留代理）原地覆盖 1.0（含跳过过渡版直升路径）；核对双站正式包身份锚点唯一保持 `com.xingmang.ai.manager`（不得混用 `com.stablyai.orca` 或 `cc.solov.xingmang.workbench` 导致单实例/通知/覆盖漂移）；`service-status` 分别验收 `rollout: {"version":"1.0.0","percent":0}` 停自动放量、`badVersions: ["1.0.0"]` 拒手动更新与自动退回 `0.2.28`；`0.2.28` 安装包手动覆写 `1.0.0` 双向无损；核验最终双包内服务选站、欢迎页客服、反馈二维码与更新源四项，且故意交换两站服务 JS 被门禁报错拒绝。

### 8.4 灰度防线与全量翻车应急 SOP
- **前置修复硬门槛（`origin/main` 已证实漏洞 + `0.2.27` 验签兼容约束）**：1.0 上线依赖 `service-status.json` 的 `featuresOff` 做 5 模块紧急熔断前，**必须先修复 `electron/updater.ts:1403-1406` 无时间戳检查即覆写 `serviceSwitchesPatch`（会被 CDN/直连节点乱序旧状态清空 `featuresOff`）以及 `service-status.ts:578-584` 开关缓存缺时间戳的问题**；同时严禁改动既有 `service-status.ts:656-735` 的 `v1` `releaseGuardFields`/`releaseGuardSignature`（避免未改造 `0.2.27` 验签失败而连 `badVersions` 一起丢弃），改为**原样保留 `v1` 签名兼容 `0.2.27`，为 `serviceSwitches` 另设 `switchesUpdatedAt` 与独立 `serviceSwitchesSignature`（`v2`）**。
- **L0（客户端自救）**：启动崩溃安全舱连续 2 次失败第 3 次自动进极简核心舱（保 CLI 可用 + 一键回退 `0.2.28`）。
- **L1（1~5 分钟远程止血）**：`service-status.json` 按规范对象停放量 **`"rollout": {"version": "1.0.0", "percent": 0}`**（拒绝手动检查更新须同时写 **`"badVersions": ["1.0.0"]`**）+ `featuresOff` 按 5 模块单点熔断 + 原子恢复备份好的 `manifests/0.2.28/` 清单。
- **L2（30 分钟客服兜底）**：官网下载页与客服话术卡即刻切换 `0.2.28` 经典版回退直链（本地数据双向兼容，回退后登录态、余额与旧画布完好无损）。

### 8.5 V1.1 / V1.2 后续演进规划（本期不阻塞 V1.0）
- **V1.1**：基于 V1.0 实测反馈采购并接入 **Windows EV/OV 代码签名 + Apple Developer ID 公证**（发过渡引导版切入永久自动更新）；抽离 Rust **`xingmang-compose.exe`**（3~6 MB 零 FFmpeg MP4+字幕+BGM 合成器，补齐并独立验收“多段断网本地时间轴重排/裁剪导出 MP4”）与 **`xm-win-helper.exe`**（提速 100~500 倍替掉慢 PowerShell）。
- **V1.2**：独立手机端按先 **Mobile Web / PWA + `relay.solov.cc`**（约 150~300 元/月，E2EE v2），后 **官网直装 Android APK + 合规上架 iOS App Store**（过 App ICP 备案、严格 0 充值入口合规、自建 `push.solov.cc` APNs 推送）推进，届时一并交付与验收「桌面显式开启局域网配对 + 手机客户端扫码/审批/版本兼容拦截/跨渠道并发单次审批/设备撤销」。
