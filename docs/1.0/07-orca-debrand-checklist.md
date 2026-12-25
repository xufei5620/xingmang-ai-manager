# M0-07 · Orca 去上游云、白标重构与防回流门禁清单（1.0 DoR）

- **契约编号**：`M0-07`
- **责任人**：`G · Gemini (Antigravity)`
- **主控**：`M · Claude-win`
- **依据冻结规格**：`docs/XINGMANG-AI-1.0-SPEC.md` @ `99b53f10`（§2.5、§4.2、§4.3、§7.5、§8.1 第 7 项，衔接 §2.1、§5.2、§5.4），已同步 **Linux 版（`M0-13` `#2615`、`#7993792542`、`08` `#2625`）** 与 **客户自带 DeepSeek 密钥（`M0-14` `#2618`、`M1-04a` `#2633`、`#8013421583`）**
- **适用版本**：星芒 AI 1.0（Windows & macOS 先发，Linux 仅星芒站 `xm` `.deb` `x64`/`arm64` 验收通过后跟上；Linux 按 `platform-capabilities` 与 `#7993792542` 同步处理）
- **上游参考基线（只读核对）**：`origin/v1-orca` @ `79806382`、`orca` @ `2c4d6387`

---

## 1. 目标、诚实边界声明与跨契约依赖

本契约冻结将上游 `stablyai/orca` 改造为星芒商业闭源整合区（`vendor/orca/` + `xingmang/` 隔离桥接）时的**全量断云清单**、**「3 禁删 + 10+ 拔钉」精确文件处置表**、**深链协议统一与未登录冻结流**，以及**源码 + 产物双层 `verify-brand-scrub` CI 门禁工程规范**。

### 1.1 诚实功能边界声明（彻底断云后的公开产品口径）

上游 Orca 中有 4 类能力原生强绑定官方云端服务（`onorca.dev` / `orca.dev` / GitHub 遥测及远端目录）。**1.0 彻底断云后，客户端与对外文档不得保留失效入口或虚假可用提示，一律按以下清晰边界处理**：

| 上游功能模块 | 原生上游绑定 | 1.0 彻底断云后处置 | 保留状况与说明 |
| :--- | :--- | :--- | :--- |
| **Mobile Relay（云端手机中继）** | `login.onorca.dev` + `relay.onorca.dev` + `push.onorca.dev` | **移除服务端/手机端云配对入口** | 手机消息遥控改为走星芒已有纯消息通道 **飞书 / 微信（`codex-remote-*`）**；配套手机 App 排入 V1.2 |
| **官方插件市场与社区翻译外链** | `orca.dev/plugins`、远程 Marketplace Git/Catalog 拉取 | **移除云端市场浏览与外链入口** | 保留**本地内置与本地目录/用户自选插件与 Skill 加载能力**，关闭官方云市场自动拉取 |
| **Artifacts Cloud Share（云分享）** | `share.onorca.dev`（`artifact-cloud-config.ts`） | **移除云端发布与外链分享按钮** | 保留**本地 Artifacts 预览、导出与文件保存**能力 |
| **云端 Connectors & Composio** | `connector.orca.dev`、`backend.composio.dev` | **切断官方云端连接器与 Composio 远端调用** | 飞书（本地扫码建应用）与本地 MCP/Agent 正常可用；`connector-cloud/` 仅留本地主机生命周期壳 |
| **其余本地核心工作台能力** | 本地进程 / SQLite / Git / 终端 / 工作树 / 编排 / 定时任务 | **100% 完整保留并平滑融合** | 多 Worktree、Diff/Git、多 Tab 终端、Subagents/Orchestration、Automations 定时任务、MCP 共享中继全数保留 |

### 1.2 跨契约协同边界

| 相关契约 | 与 M0-07 的分工边界 | 协同约定 |
| :--- | :--- | :--- |
| **M0-01 分层工具链** | 许可证合法合规 & `LICENSE` / `NOTICE` 生成 | M0-07 `verify-brand-scrub` 白名单明确保留 `vendor/orca/**/LICENSE*` 与 `THIRD-PARTY-NOTICES.txt` |
| **M0-02 三区目录与门禁** | `scripts/verify-*` 清单归口与注册 | M0-02 注册运行 `verify-brand-scrub.cjs` 到 CI 必跑流程 |
| **M0-03 Electron fuses 与安全底线** | `AGENTS.md` I4 例外与 Orca 6 条安全底线登记 | 本清单负责第 ⑤ 条（0 连 Orca 云）与第 ①–④/⑥ 条精确代码缺陷靶点（`precheck-runner.ts`、`shell:openUrl`、`fs:writeFile` 等）索引 |
| **M0-06 MCP 与遥控** | 飞书扫码去品牌与语音去 HuggingFace | M0-06 落实 `lark-register-client.ts` 删除 `'node-sdk/orca'` 与语音切 COS/R2 |
| **M0-08 升级回退 SOP** | 跨版本身份锚点（ASCII `userData` / `AppUserModelId`） | 同步锁死 Windows `userData` 与安装包身份，禁用 Orca 原生更新器 |

---

## 2. 3 处（含 1 分支）严禁整目录删除护栏

以下 3 处路径看似与“云端”或“第三方”相关，但在 Orca 源码中承载本地核心能力或存在跨模块强值引用。**严禁整目录 `rm -rf` 删除**，否则会导致编译直接断裂或本地功能瘫痪：

| 禁删编号 | 精确路径 | 被谁强依赖 / 承担什么核心作用 | 误删后果 | **1.0 唯一正确处置** |
| :---: | :--- | :--- | :--- | :--- |
| **G-KEEP-01** | `src/main/connector-cloud/` | `src/main/lark/` 与 `src/main/telegram/` 多个文件（`lark-host-install.ts`、`lark-credential-store.ts`、`telegram-host-install.ts` 等）**按值导入**其 `local-connector-host-lifecycle` | `lark` 与通用本地连接器主机生命周期直接编译报错/运行时崩溃 | **保留目录及 `local-connector-host-lifecycle`**；仅切断 `connector-origin.ts` 云端外连与云端拉取逻辑；飞书运行消费收口见 M0-06 |
| **G-KEEP-02** | `src/main/core-desktop/bot-subsystems-demand.ts` | 负责本地 **Automations（定时任务）** 启动判定（`profileUsesBotSubsystems`）与懒加载触发 | 本地 Automations 定时任务静默失效 | **完整保留该模块与定时任务调起链**；仅确保内部状态判定不依赖 Orca 云账号登录状态 |
| **G-KEEP-03** | `src/main/orca-profiles/` **及** `src/main/foreign-sqlite-readers/` | ① `orca-profiles/` 包含本地多 Profile SQLite 管理与在**几十个主进程文件中引用**的 `cloud-auth/active-team-capabilities.ts` 本地权限放行桩；<br>② `foreign-sqlite-readers/` 包含 Codex state db / OpenCode 等本地工作区辅助读取器 | 全工程数十处 Team Capability 查询全部崩断；本地 Codex/OpenCode 状态读取失效 | ① 保留 `orca-profiles/` 与 `active-team-capabilities.ts`（改为纯本地单机放行默认态）；<br>② **在 `foreign-sqlite-readers/` 中仅精确摘除 `readers/browser-history*`、`readers/browser-site-cookie*` 及对应结果类型/IPC，其余本地读取器全保留** |

---

## 3. 全量云源头清理：1 总开关 + 3 独立 Origin + 10+ 处真实出网源拔钉清单

### 3.1 总开关与 3 个绕过总开关的硬编码独立 Origin（P0 首要断云）

仅仅修改 `getOrcaCloudAuthConfig` **不够**，实码核查存在 3 个直接绕过总开关的独立 Origin 模块。必须同步全部切断：

| 序号 | 精确源码文件与符号 | 原生线上域名 / 默认行为 | 1.0 强制改造与可勾选验收标准 |
| :---: | :--- | :--- | :--- |
| **C-00** | `src/main/orca-profiles/cloud-auth/profile-cloud-auth-config.ts`<br>`getOrcaCloudAuthConfig()` | `login.onorca.dev`、`relay.onorca.dev`。<br>**隐蔽陷阱**：第 55 行对打包构建默认 `packaged ? PRODUCTION_API_BASE_URL : null`，导致**打包态默认返回 `configured: true`**！ | - [ ] `getOrcaCloudAuthConfig()` 无条件返回 `{ configured: false, setupMessage: '...' }`；<br>- [ ] 阻断生产态环境变量 `ORCA_CLOUD_*` 注入；<br>- [ ] `allowsPlaintextOrcaCloudSession` 与 `isOrcaCloudDevAuthEnabled` 恒返回 `false` |
| **C-01** | `src/main/connector-cloud/connector-origin.ts:5`<br>`DEFAULT_CONNECTOR_ORIGIN` | `https://connector.orca.dev`（`resolveConnectorOrigin` 绕过 C-00 直接回落此常量） | - [ ] 禁止返回任何线上 Origin；切断云端连接器 HTTP/WS 建连入口（仍保留 G-KEEP-01 本地生命周期接口） |
| **C-02** | `src/main/runtime/push/push-gateway-origin.ts:4` 与 `profile-cloud-auth-config.ts:109` | `https://push.onorca.dev`（`resolvePushGatewayOrigin` 无账号亦尝试推送） | - [ ] 置空/移除推送网关外连逻辑，所有调用设为 no-op 并记录关闭态 |
| **C-03** | `src/main/artifacts/artifact-cloud-config.ts:3`<br>`PRODUCTION_ARTIFACTS_API_URL` | `https://share.onorca.dev`（硬编码 `onorca.dev`/`orca.dev` 校验） | - [ ] 切断云端上传/分享 API 请求；隐藏或移除前端分享链接按钮，仅保留本地 Artifacts 管理 |

### 3.2 10+ 处真实出网源与冗余资产逐条拔钉清单

> 说明：以下路径均逐一经 `orca @ 2c4d6387` 非测试源码实核验证。具体打包后体积收益须在 M1/M2 构建产物中实测记录，本清单不编造静态估算字节数。

| 编号 | 模块与精确源码路径 | 原生出网域名 / 冗余载体 | **前置剥离动作（若有混装功能）** | 1.0 处置方法 |
| :---: | :--- | :--- | :--- | :--- |
| **N-01** | Android 投屏助手随包内置（**Nova 裁定 3 + Linux `#7993792542`**）：<br>`src/main/emulator/android/scrcpy-server-download.ts:13` | `https://github.com/Genymobile/scrcpy/releases/...`（含重定向追踪） | 保留第三方许可证声明（`THIRD-PARTY-NOTICES`）与固定 SHA-256 摘要校验 | - [ ] **默认随包内置 `scrcpy-server` 资产**，彻底移除 GitHub 直连下载；M1/M2 先实测打包体积增量；**Linux 不显示 iOS 模拟器，Android 投屏按实测结果缺 H.264 解码即隐藏入口** |
| **N-02** | Orca 自身更新与灰度策略：<br>`src/main/updater/releases/updater-emergency-policy.ts`<br>`src/main/updater/rollout/rollout-flags.ts`<br>`src/main/updater/linux-package/` 及 `src/main/updater/` 目录 | `orca.dev` 更新 Feed / 遥测开关 / 应急下线拉取 / Linux 原生更新命令行拼装 | 确认与星芒 `electron/` 更新器无共享函数 | - [ ] **整体关闭 Orca 更新器（含 `linux-package/`）与后台 Feed/Rollout 轮询**；1.0 客户端更新唯一归属星芒 Ed25519 更新器（M0-08，Linux 统一走 `electron/linux-deb-update.ts` 先验 `xm` 站 v2 签名再交系统安装） |
| **N-03** | GitHub 催星弹窗：<br>`src/main/star-nag/`<br>`src/preload/api/onboarding/star-nag-bridge.ts`<br>`src/renderer/src/components/star-nag/` | GitHub Repo Star 检测与催星引导外链 | 无（从 `stats.onAgentStarted` 摘除监听与 IPC 注册） | - [ ] **彻底移除服务启动、Preload 桥、IPC（`star-nag:*`）及全部 UI 组件** |
| **N-04** | 新手 Feature Wall 英文大媒体与页面：<br>`resources/onboarding/feature-wall/`<br>`src/renderer/src/components/feature-wall/`<br>`src/shared/feature-education/explore/feature-wall-*.ts` | 多枚独立英文动图/媒体与教学向导 | **【硬前置步骤，先迁移再删】**：<br>1. 迁出 `setup/agent-capabilities/use-computer-use-permission-status.ts` & `ComputerUseAccessButton.tsx`（电脑操控权限检测）；<br>2. 迁出 `commit-pr-settings/`（`useAiCommitPrSettings.ts`、`AiCommitPrSettingsCard.tsx` 等 Git AI Commit 选择器） | - [ ] 前置迁移并通过独立设置单测后，删除英文媒体与引导模态弹窗源码 |
| **N-05** | PostHog 行为遥测：<br>`src/main/telemetry/posthog-client-start.ts`<br>`posthog-transport.ts`、`client.ts` | PostHog 云端采集端点 | 保留公开导出函数签名 `track(...)` 作为 no-op 桩，免改动上百处调用 | - [ ] 清空 PostHog SDK 初始化与网络发送栈；确认运行期 0 遥测包发出 |
| **N-06** | 官方插件市场与社区翻译外链：<br>`src/main/ipc/plugins/plugin-marketplaces.ts`<br>`src/main/plugins/catalog/plugin-marketplace-fetch.ts`<br>`src/shared/plugins/catalog/plugin-install-link.ts`<br>`src/renderer/src/components/settings/appearance/language-dropdown-groups.tsx:17` | `https://orca.dev/plugins`、`https://orca.dev/plugins?kind=translations`、远端社区插件目录 Git/HTTP 拉取 | 保留本地已装插件扫描、禁用/启用与本地 Skill 加载 | - [ ] 移除插件市场云端目录刷新、`orca.dev` 翻译外链与 `orca://plugins` 远端安装流 |
| **N-07** | Chrome 敏感数据导入器：<br>`src/main/foreign-sqlite-readers/readers/browser-history*.ts`<br>`src/main/foreign-sqlite-readers/readers/browser-site-cookie*.ts` | 读取本机外部浏览器历史记录与敏感站点 Cookie | 按 G-KEEP-03 保留同目录下 Codex / OpenCode / Agent 状态读取器 | - [ ] **仅精准删除 `browser-*` 系列读取器、IPC 与导入 UI**，避免杀软行为查杀与隐私合规风险 |
| **N-08** | DNS 探测外连：<br>`mobile/src/diagnostics/...` | `dns.google/resolve` | 桌面 `src/main/` 经实核当前为 **0 处** | - [ ] `mobile/` 目录不进入桌面端构建打包；同时在 `verify-brand-scrub` 纳入 `dns.google` 黑名单防回流 |
| **N-09** | 多语种 Locale 冗余精简：<br>`src/renderer/src/i18n/locales/` | 非中文（`zh`）/ 英文（`en`）的其他语种词库 | 确保语言设置面板只暴露中文与英文选项 | - [ ] 仅保留 `zh`（简体中文）与 `en`，清除其余语种文件并由 `verify-brand-scrub` 验证体积与语种清单 |
| **N-10** | 隐蔽出网点补充清单（实码扫描额外检出，必须一并拔除）：<br>① `src/main/agent-cli-update/agent-cli-model-requirements.ts:16`<br>② `src/main/agent-cli-update/agent-cli-latest-release.ts` & `grok-unified-release.ts`<br>③ `src/main/speech/model-download-catalog.ts` & `speech-model-gguf-downloads.ts`<br>④ `src/main/composio/composio-api.ts:31`<br>⑤ `src/renderer/src/components/sidebar/chrome/HelpMenuItems.tsx:30-32` & 账号删除页引用 | ① `raw.githubusercontent.com/stablyai/orca/main/...`<br>② `cdn.agentclientprotocol.com`、`antigravity-cli-auto-updater`、`formulae.brew.sh`、`api.github.com`<br>③ `huggingface.co`（含 `silero-vad`）<br>④ `backend.composio.dev`<br>⑤ `orca.dev/docs`、`orca.dev/changelog`、`github.com/stablyai/orca`、`console.onorca.dev` | ③ 语音模型清单与哈希保留（仅替换下载与校验底座，见 M0-06）；①② CLI 版本托管权收归星芒 `electron/` | - [ ] ①② **彻底关闭 Orca 第二套 CLI 更新检查器**，CLI 管理 100% 归星芒；<br>- [ ] ③ 语音 URL 改为 COS 私有桶票据 / R2；<br>- [ ] ④ 1.0 默认关闭并隐藏 Composio 面板与发包；<br>- [ ] ⑤ 帮助菜单外链与账号页替换/清除 `orca.dev`/`onorca.dev` |
| **N-11** | 外部图床、第三方 Favicon 与外部视觉 CDN（对齐 SPEC §4.2）：<br>① `src/renderer/src/components/agent/icons/AgentIcon.tsx:87` & `src/shared/repository/appearance/repo-icon.ts:30,106`<br>② `src/shared/native-chat/visuals/native-chat-visual-csp.ts:7-8`<br>③ `src/renderer/src/components/github/github-user-avatar.tsx:16` & `bots/github/GitHubTryItPreview.tsx:51`<br>④ 画布渲染层外部图床直连 | ① `www.google.com/s2/favicons`<br>② `cdn.jsdelivr.net`、`unpkg.com`<br>③ `avatars.githubusercontent.com`<br>④ 任意第三方外部图床直连 | 保留本地静态 SVG / 首字母占位与随包资源渲染路径 | - [ ] 移除外部 Favicon 查询、收紧可视化 CSP 剔除 `cdn.jsdelivr.net`/`unpkg.com`、禁后台自动拉取外部头像，画布预览图仅允许 `bundled://` 或主进程同源验签中转（M0-05 §5.2） |
| **N-12** | 外部 JSON Schema 在线目录与远端拉取（对齐 SPEC §4.2）：<br>① `src/renderer/src/lib/editor/monaco/monaco-json-schemas.ts:20`<br>② `src/renderer/src/lib/editor/monaco/json-schema-cache.ts:8-11`<br>③ `src/renderer/src/components/settings/editor/EditorJsonSchemasSetting.tsx` | `schemastore.org`、`json.schemastore.org`、`www.schemastore.org`、`json-schema.org`、`www.json-schema.org` | 保留随包本地 JSON 编辑高亮与本地离线 Schema | - [ ] 默认禁用在线 Schema Catalog 与远端 HTTP 拉取；Monaco 仅使用随包本地 Schema，禁止自动外连上述域名 |
| **N-13** | Linux 沙箱护栏与原生桌面操控清理（`M0-13` `#2615`、`#7993792542`）：<br>① `src/main/startup/configure-process.ts:342-346`<br>② `native/computer-use-linux/runtime.py` & `config/electron-builder.config.cjs` | ① Wayland 非单卡 Intel `i915` 下自动注入 `--disable-gpu-sandbox`；<br>② Linux 原生桌面操控侧车与强绑 `python3-gi`/`xdotool`/`xclip` | 保留主仓 `electron/linux-ime.ts` 注入 `--enable-wayland-ime` 与 `electron/linux-renderer-sandbox.ts` `Seccomp: 2` 强制校验；网页自动化仅走内嵌 CDP | - [ ] ① 屏蔽注入 `--disable-gpu-sandbox` 的开关，任何位置严禁 `--no-sandbox` / `--disable-gpu-sandbox`；<br>- [ ] ② Linux 不打包不运行 `runtime.py`，`deb.depends` 沿用主仓兼容列表不强绑上述包，**桌面操控开关关闭并写明原因** |

### 3.3 新无限画布（`vendor/infinite-canvas/`）专项清理清单（对齐 SPEC §6.1）

> 说明：经核对 `#2570`（`g/m0-12a-skeleton-gates-ic` @ `2f64a1b2`）及 `2597-6` 核对口径，`vendor/infinite-canvas/apps/web/`（19 个文件，含统计脚本）、`vendor/infinite-canvas/apps/desktop/`（4 个文件）、`vendor/infinite-canvas/apps/proxy/`（3 个文件）以及上游 `vendor/infinite-canvas/apps/docs/`（含赞助商文档、外部开发文档与多处上游外链）均整目录清除；同步删除上游 `CHANGELOG.md` 与 `SECURITY.md`，并清理 `apps/cli/README.md`、`agent-plugins/infinite-canvas/`、`plugins/` README 中的上游外链/软件源/WebDAV 描述（**完整保留 `vendor/infinite-canvas/LICENSE`、`packages/workbench/public/icons/LICENSE-lobe-icons.txt` 与 `plugins/director-desk/LICENSE` 三份 MIT / 第三方许可证文件**）。以下 **8 类条目（`IC-01` ~ `IC-08`）**面向 `vendor/infinite-canvas/` 源码目录、包、插件与构建产物 `dist-canvas/`（含 `dist-xm-ui/`）。

| 编号 | 清理类别 | 精确源码与资源路径 | 上游原行为 / 外连点 | 1.0 强制清理与替代方案 |
| :---: | :--- | :--- | :--- | :--- |
| **IC-01** | **第三方赞助商（12 家条目 + 12 枚图标 + README 推广段）** | `packages/workbench/src/constant/channel-sponsors.ts`（第 11–22 行）<br>`packages/workbench/public/sponsors/*`（12 枚静态图）<br>`packages/workbench/src/components/layout/config-channels.tsx`<br>`apps/docs/`（整目录清除，含 `support/sponsor.mdx`）<br>`vendor/infinite-canvas/README.md`（赞助商推广段落及外链） | 内置 12 家第三方 API 服务商入口、官网推广链接（共 24 条外链涉及 18 个主机）与推广图标，及 README 大段第三方商业推广 | - [ ] **彻底清空** `channelSponsors` 与渠道推广展示面板，删除 `public/sponsors/` 全部 12 枚图标及 `apps/docs/` 整目录；清理 `README.md` 赞助商推广段落与上游外链（**保留必要的 MIT 开源许可证与第三方许可证声明**）；<br>- [ ] 清理前从固定上游基线 `2f64a1b2` 自动提取上述 24 条链接去推广参数后的 **18 个主机名**，作为源码/`dist-canvas/`/`README.md`/5 分钟抓包共用的只读禁用主机清单 |
| **IC-02** | **GitHub 提示词来源（7 个预设远端源及上游外链）** | `packages/workbench/src/services/api/prompt-source-presets.ts`（第 12、26–32 行）<br>`packages/workbench/src/services/api/prompt-source-runtime.ts`<br>`packages/workbench/src/components/layout/config-prompt-sources.tsx`<br>`packages/workbench/src/components/layout/app-config-modal.tsx`<br>`packages/workbench/src/hooks/use-version-check.ts`<br>`packages/workbench/src/components/layout/github-link.tsx`<br>`packages/workbench/src/constant/env.ts`<br>`agent-plugins/infinite-canvas/`、`CHANGELOG.md`、`SECURITY.md` | ① `raw.githubusercontent.com/yukkcat/image-prompts/main/dist/sources` 与全部 **7 个预设仓库主页**；<br>② `use-version-check.ts` 挂载即请求 `raw.githubusercontent.com/basketikun/infinite-canvas/main/VERSION`；<br>③ 上游 GitHub 链接与 `docs.canvas.best` | - [ ] **全量移除**全部 7 个外部 GitHub / GitHub Pages 提示词源、在线同步入口与版本自动探测请求；移除上游 GitHub 菜单、`docs.canvas.best` 外链、上游 `CHANGELOG.md`/`SECURITY.md` 及 `agent-plugins/` 上游链接，并将 7 个仓库主页与源地址全部列入 5.2 节禁用清零清单 |
| **IC-03** | **远程插件市场与任意 URL 安装流** | `packages/shared/src/plugins.ts`（`DEFAULT_PLUGIN_REGISTRY`）<br>`packages/workbench/src/components/layout/plugin-market.tsx`<br>`packages/workbench/src/components/layout/config-plugins.tsx`<br>`packages/workbench/src/services/plugins/{browser,http}.ts`<br>`packages/server/src/plugins/manager.ts`<br>`packages/workbench/public/plugin-files-sw.js`<br>`apps/cli/src/{cli,plugins}.ts`、`apps/cli/README.md` | 默认从 `raw.githubusercontent.com/basketikun/infinite-canvas/plugins-dist-v1/index.json` 拉取插件目录，支持输入任意 `.tgz` URL 远端安装 | - [ ] **彻底移除**远程插件市场、`DEFAULT_PLUGIN_REGISTRY` 远端拉取、`npm-package-arg`、Service Worker 模块代理、`apps/cli/README.md` 远端源命令行示例及任意外部 URL 安装入口；所有可运行能力仅由星芒主进程经 `model-capabilities.json` 验签下发与本地内置原语承载 |
| **IC-04** | **WebDAV 云同步** | `plugins/webdav-sync/`（含 `src/plugin.ts`、`src/transports/webdav.ts`、`plugin.json`、`GUIDE.md`）<br>`packages/workbench/src/components/plugins/sync-connection-settings.tsx` | 通过 WebDAV 协议向外部网盘上传/同步画布工程与媒体 | - [ ] **彻底删除** `plugins/webdav-sync/` 与同步连接配置界面；项目与媒体持久化唯一归属星芒主进程多租户本地目录（M0-04） |
| **IC-05** | **S3 / 外部对象存储上传（含面板、类型与上传实现/调用方）** | `packages/shared/src/object-storage.ts`<br>`packages/model-runtime/src/object-storage.ts`（第 22–62 行实际上传客户端）<br>`packages/workbench/src/services/object-storage.ts`（第 5–9 行工作台调用方）<br>`packages/workbench/src/components/layout/config-object-storage.tsx`<br>`packages/workbench/src/components/layout/app-config-modal.tsx`（`ConfigObjectStorage` 页签） | 用户配置第三方 S3 Endpoint、AccessKey 与公开 URL 并发起 `PUT` 上传素材 | - [ ] **彻底删除**对象存储配置面板、共享类型、`model-runtime` 实际上传客户端与 `workbench` 调用方；本地媒体根目录选择与读写**直接遵循 `M0-04` §3 目录规则**（优先内置非 C 盘，仅系统盘时允许手选合规系统盘实目录；移动盘、越界与重解析点拒绝）及主进程双站直传通道 |
| **IC-06** | **自带服务地址、密钥输入与本机代理（改用宿主模型菜单）** | `packages/workbench/src/components/layout/config-channels.tsx`、`channel-editor-panel.tsx`（渠道、服务地址与密钥输入）<br>`packages/workbench/src/stores/use-config-store.ts`（第 56 行起默认地址 `https://api.openai.com` 与本机保存的密钥字段、`LOCAL_PROXY_PACKAGE`/`DEFAULT_LOCAL_PROXY_URL`）<br>`packages/workbench/src/services/config-file.ts`（配置导入导出中的渠道和密钥）<br>`packages/workbench/src/components/layout/config-local-proxy.tsx`、`services/api/local-proxy.ts`、`services/network/browser.ts`、`apps/proxy/`（3 个文件，`@basketikun/canvas-proxy`、`127.0.0.1:23210`） | 允许用户在画布设置里自行填写服务地址/密钥并导入导出，或启动/配置本机 CORS 代理，与 `M0-05` §4.2「画布不接触密钥」及按星芒登录账号决定地址的设计直接冲突 | - [ ] 从画布界面（`app-config-modal.tsx` 设置页签）与 `dist-canvas/` 产物中**彻底去掉**渠道、服务地址、密钥输入与导出，删除 `https://api.openai.com` 默认值、本机保存的密钥字段及本机代理面板/代码/目录 `apps/proxy/`；画布统一使用宿主下发的模型菜单（由星芒主进程按当前登录站点代理出网） |
| **IC-07** | **上游独立 Web 前端应用与埋点统计（`apps/web/`）** | `vendor/infinite-canvas/apps/web/` 全部 **19 个文件**（含 `src/lib/analytics.ts` 动态注入 Google Analytics 与百度统计脚本） | 留存上游浏览器网页端壳及百度/谷歌第三方统计脚本加载逻辑（`hm.baidu.com`、`www.googletagmanager.com`） | - [ ] **彻底删除** `vendor/infinite-canvas/apps/web/` 整目录（共 19 个文件），并将 `hm.baidu.com` 与 `www.googletagmanager.com` 纳入 §5.2 画布外源与产物黑名单 |
| **IC-08** | **上游独立桌面壳（`apps/desktop/`）** | `vendor/infinite-canvas/apps/desktop/` 全部 **4 个文件**（`main.mjs`、`build.mjs`、`package.json`、`README.md`） | 留存上游独立 Electron 壳、`shell.openExternal` 无白名单直开及独立打包入口 | - [ ] **彻底删除** `vendor/infinite-canvas/apps/desktop/` 整目录，画布仅允许运行于星芒主进程托管的隔离 `WebContentsView` 宿主中 |

---

## 4. 源码硬编码白标修正、`xingmang://` 深链统一与未登录冻结流

### 4.1 源码硬编码身份、路径与本地化词表修正清单

| 修改项 | 精确路径与现状符号 | 1.0 强制修正目标 | 安全 / 兼容制约说明 |
| :--- | :--- | :--- | :--- |
| **生产应用名与 AUMID** | `src/main/startup/profile-startup/dev-instance-identity.ts:5-6`<br>`BASE_APP_NAME = 'Orca'`<br>`BASE_APP_USER_MODEL_ID = 'com.stablyai.orca'` | `BASE_APP_NAME = '星芒 AI'`（英文回退 `Xingmang AI`）<br>`BASE_APP_USER_MODEL_ID = 'com.xingmang.ai.manager'` | Windows 上与历史覆盖升级锚点一致（M0-08） |
| **Windows / Linux 身份锚点与 `userData` 目录** | `electron` 主入口 `app.getPath('userData')`、`package.json.name`、`electron-builder.config.cjs` | **Windows 必须锁定纯 ASCII**：`xingmang-ai-manager`；**Linux 同样固定英文包名与 `productName` `xingmang-ai-manager`**（安装目录 `/opt/xingmang-ai-manager`，桌面菜单展示名保持中文「星芒AI管理工具」，`userData` 以实际目录为准、默认示例 `~/.config/xingmang-ai-manager`、支持自定义配置目录，硬拦截 `root`/`SUDO_UID`/`PKEXEC_UID`，严禁读写 `~/.orca`） | **严禁使用中文 `星芒 AI` 作为磁盘路径名**，防止部分底层原生组件与 SQLite ANSI API 路径失效；沿用 `0.2.27` 路径保障 Win/Linux 零损升级 |
| **绑定工具去任意地址/密钥与「客户自己的 DeepSeek 密钥」唯一受控入口** | ① 托管 AI 任意服务地址/密钥输入与 `automatic-account-switch.ts` 后台自动换号；<br>② **DeepSeek Harness**：`electron/harness-account-store.ts` & `electron/harness-directories.ts`（`M1-04a` `#2633`） | ① 对绑定星芒的工具**彻底去掉任意服务地址/密钥输入与后台自动换号**（「更多工具」约 40 种工具保留原启动方式，逐项注明「使用该工具自己的账号，不扣星芒余额」）；<br>② **仅对 DeepSeek Harness 保留「客户自己的 DeepSeek 密钥」（`customer-own-deepseek` / `customer-own-credential`）**：经主进程 `safeStorage` 加密存于 `userData/harness-accounts/v1/<owner>/account.dat`（Linux 无密钥环时拒绝明文落盘），按 `(siteId, userId, source)` 分配独立 `DSH_HOME` 并通过本机转发代填真密钥——只填一次、写明「由 DeepSeek 收费，不扣星芒余额」、不生成星芒扣费记录、与星芒账号不自动切换；<br>③ 去掉旧版 Codex 新设「DeepSeek 开放平台」入口（仅按 `#8013421583` 四条件只读识别旧配置供客户确认是否搬入 Harness） | 与画布设置全量去除 `api.openai.com`/自建密钥/本机代理（`IC-06`）严格隔离：**工作台 DeepSeek 自带密钥绝不流向画布、MCP 子进程，也绝不绕过 L2 擅改 Codex 配置** |
| **语音与 Daemon 重定向本地根路径** | ① `src/main/speech/model-cache-path.ts:59`（`join(root, 'Orca', 'speech-models', ...)`）<br>② `src/main/daemon/executable-host/windows/daemon-host-relocation.ts:47`（`LOCAL_HOST_ROOT_NAME = 'Orca'`） | ① 改用星芒共享非 C 盘目录 / `XingmangAI`<br>② `LOCAL_HOST_ROOT_NAME = 'XingmangAI'`（对齐 NSIS 清理路径与 M0-04） | 保留非 ASCII 用户目录时的 ASCII 回退逻辑，不得留存 `'Orca'` 磁盘目录名 |
| **macOS CU Bundle ID & 扫码源** | ① `src/main/computer/macos-permissions/macos-computer-use-permissions.ts:21`（`com.stablyai.orca.computer-use`）<br>② `src/main/lark/lark-register-client.ts:15`（`SDK_SOURCE = 'node-sdk/orca'`） | ① 改为 `com.xingmang.ai.manager.computer-use`<br>② 改为 `node-sdk/xingmang-ai`（见 M0-06） | macOS 重签 TCC 身份唯一绑定 |
| **本地化反向替换脚本修正** | `config/scripts/locale-catalog/locale-brand-mistranslations.mjs` & `src/renderer/src/i18n/locales/{zh,en}.json` | **移除 `Orca: ['虎鲸', '逆戟鲸']` 及其强制回退 `Orca` 规则**；在构建期脚本新增星芒中英品牌词锁定校验（例如将遗留界面里的 “Orca” 品牌文案替换为 “星芒 AI”） | 若不修改该脚本，运行 i18n 工具会把已翻译/改写的中文重新强制改回英文 `Orca` |

### 4.2 `APP_PROTOCOL_SCHEME = 'xingmang'` 深链协议统一表

统一定义唯一协议常量 `APP_PROTOCOL_SCHEME = 'xingmang'`，**Windows（`orca-protocol-registration.ts` `setAsDefaultProtocolClient`）、macOS `Info.plist` 与 Linux `xingmang-ai-manager.desktop`（仅注册 `x-scheme-handler/xingmang` 与 `.xingcanvas` MIME `application/x-xingcanvas`）均只注册 `xingmang://`，彻底停止注册 `orca://`**；将 Orca 原 `deep-link-state.ts` 路由合并入星芒 `origin/v1-orca:electron/external-deep-links.ts` 的单一严格入口（长度 `<= 2048`、禁空白/反斜杠/控制字符、禁 `username`/`password`/`port`/`hash`、永不直接作导航 URL）：

| 原协议 / 星芒既有路由 | 1.0 统一路由 (`xingmang://...`) | 1.0 运行时处置与安全要求 |
| :--- | :--- | :--- |
| 星芒 `0.2.27` 支付回跳 | `xingmang://pay`（`?order=<id>`） | **完整保留**：校验 `order` 匹配 `^[A-Za-z0-9_-]{1,128}$`，无其余多余参数 |
| 星芒 `0.2.27` 邀请码 | `xingmang://invite`（`?code=<code>`） | **完整保留**：校验 `code` 匹配 `^[A-Za-z0-9_-]{1,64}$` |
| 原 `orca://bot/...`（打开本地 Bot / 会话） | `xingmang://bot/<botId>` | **仅本地匹配转发**：验证 `botId` 与可选参数合法性且仅对当前已登录账户本地 Bot 生效 |
| 原 `orca://skills/share/...`、`orca://bots/share/...`、`orca://pair?...`、`orca://pairing`、`orca://plugins/...`、`orca://bot/access-request`、`orca://<source>/link` | 废弃或限缩 | **断云直拒（防伪配对与云触发）**：1.0 断云后对涉及云配对（`pair`/`pairing`）、官方市场安装（`plugins`）与上游云分享链接一律**静默拒绝或提示「当前版本不支持该链接类型」**，绝不向 `onorca.dev`/`orca.dev` 发任何探测请求；旧 `orca://` 不再受 OS 接管 |

### 4.3 未登录冻结流（商业化登录前零后台启动与账号隔离）

作为星芒付费客户客户端，**用户未登录星芒账号（`xm` 或 `api` 站）完成有效会话建立前，必须保持全量后端与工作台守护进程处于冻结态**：

1. **启动门控状态机**：
   - `App Launch` → 加载星芒极简启动与账号态检查 → **未登录态**：仅挂载主窗口星芒登录视图；**禁止拉起 `orcad` / Orca daemon、禁止启动共享 MCP 子进程、禁止初始化飞书/微信遥控通道、禁止挂载画布 AI 请求通道与本地 Automations 定时触发**；
   - **已登录且站点/Key 校验通过**：按需惰性初始化 Orca 工作台服务、画布存储（绑定当前 `(siteId, userId)`）与本地守护进程；
   - **退出登录 / 切换站点或账号**：必须先向运行中的 Orca 工作台、MCP、遥控与画布执行优雅停止/强收回收，**确保上一账号的 daemon 上下文与凭据绝不跨越到下一个账号会话**。

### 4.4 与 Orca 6 条安全底线（M0-03）及 I4 的联动靶点索引

配合 M0-03 完成 `AGENTS.md` 登记前，本清单同时锁定以下源码级安全债必须在进入整合区阶段同步消除：
- 消除 `src/main/automations/dispatch/precheck-runner.ts:167` 的 `shell: true` 及危险 `process.env.COMSPEC` 命令拼接（对齐 I1 / I14）；
- 对 Orca 原生 `fs:writeFile`、`shell:openUrl`、`app:restartAsAdministrator` 补齐 sender URL 校验、I8 实目录写校验与 `I12` 全等白名单限制；
- 主窗口、画布 `xingmang-canvas://` 与内嵌终端严格执行三视图隔离及严格 CSP；
- 更新器仅允许调用星芒 Ed25519 校验链路（完全停用 Orca `src/main/updater/`）。

---

## 5. 双层 CI 门禁 `verify-brand-scrub` 工程设计（源码 + 产物双层）

参照星芒既有门禁（`scripts/verify-package-site.cjs`、`scripts/verify-canvas-external-links.test.cjs`、`scripts/verify-packaged-hardening.cjs`），在仓库根目录建立 `scripts/verify-brand-scrub.cjs` 与对应单测 `scripts/verify-brand-scrub.test.cjs`（由 M0-02 注册入 CI 必跑流水线）。

### 5.1 双层扫描对象

| 扫描层级 | 扫描范围 | 运行阶段 |
| :--- | :--- | :--- |
| **层 1：源码与资源层** | `electron/`、`xingmang/`、`vendor/orca/src/`（排除 `*.test.*` 与明确批准的夹具）、`vendor/orca/resources/`、`vendor/infinite-canvas/README.md`、`vendor/infinite-canvas/apps/`、`vendor/infinite-canvas/packages/`、`vendor/infinite-canvas/plugins/`、`package.json`、`build/` | 本地 `npm test` 与 PR 代码门槛实时运行 |
| **层 2：编译与打包产物层** | `out/`、`dist/`、`dist-canvas/`（含 `vendor/infinite-canvas/dist-xm-ui/` 与 `app.asar` 内的 `dist-canvas/` 全部构建输出）、通过 `@electron/asar` 枚举读取 `app.asar` 全量脚本与 HTML/JSON、NSIS 元数据、macOS `Info.plist`，以及 **Linux `.deb` / `linux-unpacked` / `linux-arm64-unpacked`、`xingmang-ai-manager.desktop` 与控制元数据** | CI 打包流水线运行（防止编译宏替换漏网或第三方依赖/新画布资源、`--no-sandbox`、`--disable-gpu-sandbox` 透出） |

### 5.2 阻断规则清单（4 组硬黑名单）

1. **禁止出网域名与画布外源黑名单**（大小写不敏感匹配 URL 与字符串字面量，**不依赖 `channelSponsors` 等源码变量名是否保留**）：
   - `onorca.dev`、`orca.dev`、`stably.ai`、`posthog.com`、`i.posthog.com`
   - `raw.githubusercontent.com/stablyai/orca`、`github.com/stablyai/orca`、`github.com/stablyai/orca-plugins`、`github.com/stablyai/orca-community-plugins`（运行时代码与 UI 菜单中禁止）
   - `huggingface.co`（语音/模型下载路径禁止）
   - `backend.composio.dev`、`dns.google`、`cdn.agentclientprotocol.com`、`antigravity-cli-auto-updater`
   - **外部图床 / Favicon / 外部视觉 CDN / 在线 Schema 黑名单（N-11、N-12）**：`www.google.com/s2/favicons`、`cdn.jsdelivr.net`、`unpkg.com`、`avatars.githubusercontent.com`、`schemastore.org`、`json.schemastore.org`、`www.schemastore.org`、`json-schema.org`、`www.json-schema.org`（注：仅白名单放行本地静态 JSON Schema 元数据 `$schema` 声明常量，严禁出现在网络请求、Catalog URL 或 CSP 允许源中）
   - **新画布上游、提示词、插件与统计外源黑名单（§3.3 `IC-02`/`IC-03`/`IC-07`）**：`raw.githubusercontent.com/yukkcat/image-prompts`、`glidea.github.io/banana-prompt-quicker`、`github.com/davidwuw0811-boop/awesome-gpt-image2-prompts`、`github.com/freestylefly/awesome-gpt-image-2`、`github.com/ZeroLu/awesome-gpt-image`、`github.com/ImgEdify/Awesome-GPT4o-Image-Prompts`、`github.com/YouMind-OpenLab/awesome-gpt-image-2`、`github.com/YouMind-OpenLab/awesome-nano-banana-pro-prompts`、`raw.githubusercontent.com/basketikun/infinite-canvas`、`github.com/basketikun/infinite-canvas`、`docs.canvas.best`、`hm.baidu.com`、`www.googletagmanager.com`
   - **赞助商推广域名共享禁用基线（§3.3 `IC-01`）**：清理前先从固定上游基线 `2f64a1b2` 的 `packages/workbench/src/constant/channel-sponsors.ts:11-22` 确定性提取 24 条外链去掉推广参数后的全部 **18 个主机名**，作为源码层、`README.md`、`dist-canvas/`（`dist-xm-ui/`）产物扫测与 `M07-T04b` 5 分钟抓包的共同只读禁用基线，严禁在产物、文档推广段或网络请求中命中任意 1 个主机；
   - **`dist-canvas/` 画布产物专属清零检查（`IC-01`~`IC-08`，仅作用域 `dist-canvas/` / `dist-xm-ui/`，Orca 部分不受以下画布专属自建渠道与本机代理串影响，亦不与工作台 DeepSeek Harness 受控的「客户自己的 DeepSeek 密钥」入口混淆——该密钥在主进程 `harness-account-store.ts` 隔离保管并受零流向画布/MCP 子进程约束）**：构建产物 `dist-canvas/`（含 `dist-xm-ui/`）中严禁存在上述 18 个赞助商主机、`sponsors/` 图标路径、`DEFAULT_PLUGIN_REGISTRY`、WebDAV 传输代码、**S3 对象存储配置入口与实际导出函数名 `uploadPublicMedia` / `toPublicMediaUrl`（`packages/model-runtime/src/object-storage` 与 `packages/workbench/src/services/object-storage` `PUT` 直传代码）**、统计域名 **`hm.baidu.com` 与 `www.googletagmanager.com`**，以及画布自带服务地址与本机代理三条专属禁用串：**`api.openai.com`、`127.0.0.1:23210`、`@basketikun/canvas-proxy`**。
2. **禁止协议与身份标识黑名单**：
   - `orca://`（仅允许特定安全自检用例明确声明的“拦截测试用例”）
   - `com.stablyai.orca`（涵盖 `.computer-use`、`.serve` 等子标识）
   - `node-sdk/orca`、`StarNagService`、`star-nag:`、`--no-sandbox`、`--disable-gpu-sandbox`（仅允许守卫正则拒绝串本身）
3. **禁止危险环境变量与绕过开关（生产生效代码）**：
   - 任何在非测试路径重新放开 `ORCA_CLOUD_API_URL`、`ORCA_CONNECTOR_URL`、`ORCA_PUSH_GATEWAY_URL`、`ORCA_ARTIFACTS_API_URL` 指向非空远端的生产分支。
4. **用户可见界面文案回流扫描**：
   - 扫描 `zh.json`、`en.json`、Electron 菜单/弹窗/托盘字符串、`index.html` `<title>`、`Info.plist` `CFBundleName` / `CFBundleDisplayName` / `CFBundleURLSchemes`，严禁向用户露出 `Orca` / `Stably`（作为星芒产品自身名称或品牌描述）。

### 5.3 严格可控的法务与内部兼容白名单机制

白名单配置必须在门禁脚本内**集中以带逐条原因的字符串字面量数组声明**（参考 `verify-canvas-external-links.test.cjs` 的结构锁定，新增条目须 CODEOWNERS 审阅）：

| 白名单类别 | 允许范围与理由 | 禁止滥用红线 |
| :--- | :--- | :--- |
| **MIT 法务合规公告** | `vendor/orca/LICENSE`、`LICENSE*`、`NOTICE`、`THIRD-PARTY-NOTICES.txt` 以及关于页「开源软件声明 / Third-Party Notices」静态文本中保留上游 MIT 原作者/版权声明 | 不得把普通界面按钮、欢迎语、官网跳转放入 `NOTICE` 目录伪装过关 |
| **内部只读兼容符号白名单**（带到期/目的标签） | 因兼容历史升级或目录迁移不得不保留的极少量内部代码路径（如 `vendor/orca` 目录名本身、迁移旧路径读检查等），每条必须列明**精确文件 + 精确符号 + 不对外展示原因** | 任何用户可见文案、域名 URL、`orca://` 注册均**不可**加入内部白名单 |

---

## 6. DoD 验收清单、门禁自测矩阵与实机零外连检查

### 6.1 工程交付验收（Definition of Done）

1. [ ] G-KEEP-01/02/03 三处禁删模块完整存活，本地 Automations、本地多 Profile、Codex/OpenCode 读取器全功能通过构建与单测；`browser-*` Chrome 敏感读取分支已彻底摘除。
2. [ ] 总开关 `profile-cloud-auth-config.ts` 返回 `{ configured: false }` 且 3 个独立 Origin（`connector.orca.dev` / `push.onorca.dev` / `share.onorca.dev`）及 N-01~N-10 全部完成断云与前置剥离（Computer Use 权限检测 & Git AI Commit 选择器提前迁出无丢失）。
3. [ ] 身份锚点、Win/Linux ASCII `userData`、`com.xingmang.ai.manager.computer-use` 与 `xingmang://` 单协议（含 Linux `xingmang-ai-manager.desktop`）统一完毕；`locale-brand-mistranslations.mjs` 不再反向改写品牌词；Linux 屏蔽 `--disable-gpu-sandbox`、关闭桌面操控开关写明原因并隐藏未实测端；DeepSeek Harness 支持「客户自己的 DeepSeek 密钥」并与星芒账号/画布/Codex 严格隔离。
4. [ ] 未登录星芒账号前启动状态机验证：Orca daemon / MCP / 遥控进程数量为 `0`。
5. [ ] 双层 `verify-brand-scrub.cjs` 及正反单测落地（含源码、`dist-canvas/` 与 Linux `.deb`/`linux-unpacked` 扫描、`N-11`/`N-12`/`N-13` 黑名单、`IC-01..IC-08` 清理检查，含仅面向画布产物的自带服务地址/密钥/本机代理与统计域名清零检查）并在 CI 与本地打包阶段均 `0` 失败；登录后打开工作台与画布交互 5 分钟抓包请求黑名单域名为 `0` 且画布设置无自建渠道/密钥/本机代理入口（工作台自带 DeepSeek 密钥零泄漏至画布/MCP）。

### 6.2 `verify-brand-scrub` 与去品牌正反验证矩阵（供 M0-10 直接吸收）

| 用例 ID | 类型 | 测试构造 / 验证操作 | 预期结果 |
| :--- | :---: | :--- | :--- |
| `M07-T01` | 正例 | 对完整改造后的源码树、`dist-canvas/` 与打包 `app.asar` 运行 `node scripts/verify-brand-scrub.cjs` | **通过（退出码 0）**：MIT `LICENSE`/`THIRD-PARTY-NOTICES` 正常放行，无任何黑名单与画布被清模块命中 |
| `M07-T02` | 反例 | ① 在 `vendor/orca/src/main/`、`dist-canvas/` 或 `app.asar` 临时注入 `share.onorca.dev`、`connector.orca.dev`、`www.schemastore.org`、`www.google.com/s2/favicons`、`docs.canvas.best`；② **无变量名残留反例**：在 `dist-canvas/` 单独留 1 个由 `channel-sponsors.ts` 提取的推广主机、单独留 1 个 7 提示词仓库主页网址（如 `github.com/ZeroLu/awesome-gpt-image`），或在 `vendor/infinite-canvas/README.md` 留推广链接；③ **仅删面板保留 S3 上传实现/调用反例**：删掉 `config-object-storage.tsx` 但保留 `uploadPublicMedia`（`model-runtime/src/object-storage`）或 `toPublicMediaUrl`（`workbench/src/services/object-storage`）；④ **画布产物专属与统计反例**：在 `dist-canvas/` 注入 `api.openai.com`、`127.0.0.1:23210`、`@basketikun/canvas-proxy`、`hm.baidu.com` 或 `www.googletagmanager.com`（另对照 `vendor/orca/` 不因画布专属 `api.openai.com` 检查误报） | **上述各反例分支全部独立红灯阻断（退出码非 0）**，精确报错到文件路径与命中串，绝不依赖变量名是否保留；且 `vendor/orca/` 正常通过不受画布专属三条自建地址规则误伤 |
| `M07-T03` | 反例 | 在 `zh.json` / `en.json`、`index.html`、`xingmang-ai-manager.desktop` 或 Linux 构建启动参数注入 `"Welcome to Orca"`、`orca://session`、`--no-sandbox` 或 `--disable-gpu-sandbox` | **红灯阻断**，拦截 UI 品牌回流、旧协议残留与沙箱破坏参数 |
| `M07-T04` | 正例/反例 | **冷启动登录页 60 秒抓包与进程树统一判据（`2597-7`）**：① **正例（无自发 GitHub 操作）**：冷启动客户端停留在登录页 60 秒，抓取系统网络请求并检查进程树；② **反例（离线抓包对照）**：向同一 60 秒离线抓包记录注入 1 条未授权出网请求（如向 `github.com` / `raw.githubusercontent.com` / 下载重定向主机 `objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`codeload.github.com` 发起的旧 `scrcpy-server` 直连请求，或任一 `N-10` 旧更新器来源 `cdn.agentclientprotocol.com` / `antigravity-cli-auto-updater` / `formulae.brew.sh` / `api.github.com` / `huggingface.co` / `backend.composio.dev` / `orca.dev` / `onorca.dev` 请求） | ① **正例通过**：`github.com`、`raw.githubusercontent.com`（含 GitHub 下载重定向主机）、全部 `N-10` 旧更新器来源及 §5.2 全部黑名单域名请求次数均为 **`0`**；`orcad` / MCP 子进程数量为 **`0`**；② **反例阻断**：任一注入请求即判本项验收**失败**；*作用域声明：该 `github.com` / `raw.githubusercontent.com` 零请求判据仅约束本验收窗口与 `M07-T04b`，不全局禁用用户在日常开发中的正常 GitHub 操作* |
| `M07-T04b` | 正例/反例 | **已登录态工作台与画布 5 分钟常规交互统一判据（`2597-7`）**：① **正例（无自发 GitHub 操作）**：已登录态同时打开 Orca 工作台与无限画布面板，连续交互抓包 5 分钟（覆盖设置页检查**确认无服务地址、密钥输入和本机代理入口，仅显示宿主下发模型菜单**、JSON 文件编辑器、画布四视图、提示词/资产、插件/连接器/分享相关入口）；② **反例（离线抓包对照）**：向同一 5 分钟离线抓包记录注入 1 条 `github.com` / `raw.githubusercontent.com` / 下载重定向主机或任一 `N-10` 旧更新器来源请求 | ① **正例通过**：画布设置页**无自建服务地址、密钥与本机代理入口**；5 分钟内向 `github.com`、`raw.githubusercontent.com`（含 `objects.githubusercontent.com` / `release-assets.githubusercontent.com` / `codeload.github.com`）、全部 `N-10` 旧更新器来源（`cdn.agentclientprotocol.com`、`antigravity-cli-auto-updater`、`formulae.brew.sh`、`api.github.com`、`huggingface.co`、`backend.composio.dev`、`orca.dev`、`onorca.dev`）及 §5.2 全部黑名单域名（上游云、图床/Favicon/CDN、Schema、全部 7 个提示词源仓库、`docs.canvas.best`、`hm.baidu.com`、`www.googletagmanager.com` 及提取的 18 个赞助商推广主机）发起网络请求 **`= 0`**；② **反例阻断**：任一注入请求即判本项验收**失败**（同样仅约束规定验收步骤，不全局禁用用户日常 GitHub 功能） |
| `M07-T05` | 正例 | 先删除 `feature-wall`，验证从设置/工作台触发 Computer Use 权限检测与 Git AI Commit 选择器 | 两项迁出功能 100% 正常工作，无缺失模块报错 |
| `M07-T06` | 正例/反例 | 系统（Win/Mac/Linux `.desktop`）调起 `xingmang://pay?order=123` 与 `orca://pair?code=abc`；工作台写入「客户自己的 DeepSeek 密钥」并在工作台与画布交叉核查 | `xingmang://pay` 正常入信箱；`orca://pair` 不被星芒协议端注册接管且解析器拒发任何网络请求；Linux `.deb` 仅声明 `x-scheme-handler/xingmang` 与 `application/x-xingcanvas`；自带 DeepSeek 密钥仅存在于 `harness-accounts` 与独立 `DSH_HOME`，画布与 Codex 配置 `= 0` 读取与改写 |
| `M07-T07` | 正例/反例 | 禁用 S3（IC-05）后，在**仅系统盘**测试机上按 `M0-04` §3 分别选择合规 C 盘实目录与越界/软链/重解析点目录保存画布素材 | 合规 C 盘实目录可正常选中并保存，`PUT` 外部 S3 请求 `= 0`；越界、移动盘与软链/重解析点目录仍拒绝 |

---

## 7. 未决事项与跨契约协调

| 编号 | 未决项 | 协同方 | 收口安排 |
| :--- | :--- | :---: | :--- |
| **O-07-01** | ~~`scrcpy-server` 1.0 是内置还是按需下载~~（**已按 Nova 裁定 3 定案**） | **M / yoyo / W** | **定案**：`scrcpy-server` 默认随包内置、硬编码固定 SHA-256 与保留第三方许可、禁止直连 GitHub；M1/M2 先实测打包体积增量，若明显变大再提出来讨论是否改源 |
| **O-07-02** | Orca 侧高危系统 IPC 通道与 `precheck-runner.ts:167`（`shell: true`）在 `AGENTS.md` 中的最终例外清单文本 | **W (M0-03)** | 由 M0-03 统一完成 `AGENTS.md` I4/6 底线登记草案并与本清单互相索引 |
| **O-07-03** | 本地 Automations / 定时任务若涉及旧深链或外部工具唤醒时的精确本地迁移映射表 | **C (M0-02) / M (M0-10)** | 实施迁移阶段结合 M0-02 目录收口确定本地测试矩阵 |
