# M1-14b 打包基准与实包生命周期实证报告

本报告记录 M1-14b（Orca 工作台隔离子包正式纳入打包、加固校验、第三方许可清单与 CI/发布构建流水线）在 Windows x64 同机环境下的无签名测试包对比数据与 `app.asar` 生命周期实证。

## 1. 测试环境与构建口径

- **测试时间（UTC）**：`2026-12-24T18:07:13Z`
- **基准机硬件与运行时**：`AMD Ryzen 9 7950X 16-Core Processor`（32 vCPU / 64 GB 内存），Windows x64，Electron `45.7.0`
- **对照基线**：`v0.2.27`（临时只读 worktree 独立 `npm ci` + 全量编译打包，采完即删）与 M1-14b 本地工作树（`g/m1-14b-orca-packaging`）
- **构建命令（均未签名、未发布）**：
  - 解包目录：`npm run build:win:ci`（`XINGMANG_LOCAL_BUILD=1 CSC_IDENTITY_AUTO_DISCOVERY=false electron-builder --win --x64 --dir --publish never`）
  - NSIS 安装包：`npx --no-install cross-env XINGMANG_LOCAL_BUILD=1 CSC_IDENTITY_AUTO_DISCOVERY=false electron-builder --config electron-builder.config.cjs --win --x64 --publish never`
- **隔离原则**：全部实测均通过 `--user-data-dir`、独立 `HOME`/`USERPROFILE`/`CODEX_HOME` 隔离，全程未连接 `xm.solov.cc` / `api.solov.cc`。

---

## 2. 安装包、解包目录与 `app.asar` 体积对比

### 2.1 总体产物大小对比（字节）

| 产物指标 | `v0.2.27`（字节） | `M1-14b`（字节） | 差值（字节） | 变化率 |
|---|---:|---:|---:|---:|
| NSIS 安装包（`XingMang-AI-Manager-0.2.27-Setup.exe`） | `115,467,238` | `115,424,682` | `-42,556` | `-0.04%` |
| 解包运行目录（`release/win-unpacked/`） | `366,345,782` | `366,214,484` | `-131,298` | `-0.04%` |
| 核心归档（`resources/app.asar`） | `39,761,829` | `39,629,044` | `-132,785` | `-0.33%` |
| 第三方许可清单（`resources/THIRD-PARTY-NOTICES.txt`） | `757,538` | `759,025` | `+1,487` | `+0.20%` |

### 2.2 `resources/app.asar` 内部顶层目录明细（`@electron/asar` 实测）

| 顶层目录 / 类别 | `v0.2.27` 文件数 / 字节 | `M1-14b` 文件数 / 字节 | 差值（字节） | 占比（M1-14b 文件内容之和） |
|---|---:|---:|---:|---:|
| `dist-image-upscale/` | `29` / `14,976,238` | `29` / `14,976,238` | `0` | `38.33%` |
| `bundled-catalog/` | `13` / `6,307,333` | `10` / `6,290,017` | `-17,316` | `16.10%` |
| `dist-canvas/` | `6` / `5,574,920` | `6` / `5,578,984` | `+4,064` | `14.28%` |
| `node_modules/` | `672` / `4,428,914` | `672` / `4,428,914` | `0` | `11.34%` |
| `dist-electron/` | `588` / `3,727,713` | `615` / `3,909,207` | `+181,494` | `10.01%` |
| `dist/` | `65` / `3,749,791` | `70` / `3,762,998` | `+13,207` | `9.63%` |
| `assets/` | `27` / `403,191` | `8` / `194,332` | `-208,859` | `0.50%` |
| **`dist-orca/`（新增工作台子包）** | **—** | **`3` / `131,953`** | **`+131,953`** | **`0.34%`** |
| `bundled-skills/` | `10` / `256,553` | `—` | `-256,553` | `0.00%` |
| `<root-files>`（`package.json`） | `1` / `854` | `1` / `883` | `+29` | `<0.01%` |

其中 M1-14b `dist-orca/main/` 三个文件字节构成如下：

- `dist-orca/main/xm-backend-entry.js`：`94,480` 字节（utilityProcess 后端入口）
- `dist-orca/main/xm-workbench.js`：`26,725` 字节（宿主挂载适配入口）
- `dist-orca/main/xm-workbench-manifest.json`：`10,748` 字节（包含 `decloudEnforced: true` 与 71 项 LF 归一化输入 SHA-256 指纹）
- **子包代码合计**（加固校验统计）：`2` 个 JS 子包共 `121,205` 字节（含清单共计 `131,953` 字节），未带入 `vendor/orca/node_modules`，且明确不含上游桌面入口 `dist-orca/main/index.js`。
- **根运行依赖零增量**：`node_modules/` 保持 `672` 个文件 / `4,428,914` 字节，`THIRD-PARTY-NOTICES.txt` 共 `161` 项（含 `147` 个 npm 包与 `14` 项手工登记，新增 `StablyAI Orca` `1.4.316` MIT 许可与全文，增加 `1,487` 字节）。

---

## 3. 启动耗时同机对比（`spawn` 至渲染页 `page.loaded`）

采集方法：分别以隔离 `--user-data-dir` 与 `HOME`/`USERPROFILE` 启动正式解包可执行程序（`release/win-unpacked/星芒AI管理工具.exe`），测量从子进程拉起到写入 `logs/runtime.jsonl` 中 `"source":"renderer","event":"page.loaded"` 的耗时。冷启动每次使用全新空数据目录；热启动先预热 1 次后连续复用同一数据目录测量 3 次。

| 启动类型 | `v0.2.27` 3 次样本（ms） | `v0.2.27` 中位数 | `M1-14b` 3 次样本（ms） | `M1-14b` 中位数 | 差值（M1-14b − v0.2.27） |
|---|---:|---:|---:|---:|---:|
| 冷启动（Cold） | `17,369` / `17,083` / `17,137` | **`17,137 ms`** | `17,259` / `17,135` / `17,030` | **`17,135 ms`** | **`-2 ms`** |
| 热启动（Warm） | `1,196` / `1,164` / `1,201` | **`1,196 ms`** | `1,130` / `1,199` / `1,165` | **`1,165 ms`** | **`-31 ms`** |

结论：冷启动与热启动中位耗时与 `v0.2.27` 处于同一基线水平，无启动延迟回退（冷启动 `-2 ms`、热启动 `-31 ms`）。根本原因是工作台采用静态目录 + 登录后惰性挂载设计，未登录启动阶段不 `require('dist-orca/main/xm-workbench.js')`、不启动工作台 `utilityProcess`。

---

## 4. 加固门禁与 `app.asar` `utilityProcess.fork` 实包实证

1. **打包加固、启动隔离与 ASAR 防篡改（三道冒烟全通过）**：
   - `node scripts/verify-packaged-hardening.cjs release/win-unpacked`：`8` 项 Electron fuse 全检通过、`app.asar` 与随包更新说明（`0.2.27`，`58` 条）、第三方许可清单（`161` 项，含 `StablyAI Orca 1.4.316`）、放大运行库（`29` 个文件）及 `Orca 工作台子包 2 个文件（121205 字节）`全部校验通过，禁止 `dist-orca/main/index.js` 与上游云端片段规则生效。
   - `node e2e/packaged-hardening-smoke.mjs "release/win-unpacked/星芒AI管理工具.exe"`：渲染页与 IPC 正常、配置仅首次迁移并保留备份、远程调试参数被拒。
   - `node e2e/asar-tamper-smoke.mjs release/win-unpacked`：篡改 `app.asar` 内文件后，正式程序以非零退出码 `2147483651` 拒绝启动。

2. **A 段（未改动的 8-fuse 正式 `exe` 启动零助手检查）**：
   - 启动未经任何修改的 `release/win-unpacked/星芒AI管理工具.exe` 至 `page.loaded` 后，核对 `Win32_Process`：`xingmang-orca-workbench` / `xm-backend-entry` 相关工作台助手进程数为 **`0`**，`runtime.jsonl` 中 `workbench.*.failed` 错误日志数为 **`0`**。

3. **B 段（真实 `release/win-unpacked/resources/app.asar` 的 ASAR 加载 + `utilityProcess.fork` 闭环实证）**：
   - 注：B 段在未修改正式 `exe` fuse（保持 `RunAsNode=DISABLE` / `OnlyLoadAppFromAsar=ENABLE` / `EnableEmbeddedAsarIntegrityValidation=ENABLE`）的前提下，由测试用 Electron 二进制加载上述正式打包出的 `resources/app.asar/dist-electron/orca-workbench-host.js`（传入 `appRoot: path.resolve('release/win-unpacked/resources/app.asar')`）执行端到端生命周期：
     - 登录前：`phase: 'unauthenticated'`、`helper: null`，主进程去云守卫拦截计数 `0`；
     - 登录挂载：`syncAccount({ siteId: 'xm', userId: 42, sessionRevision: 1 })` 直接从 `app.asar/dist-orca/main/xm-workbench.js` 经 `utilityProcess.fork` 拉起 `app.asar/dist-orca/main/xm-backend-entry.js`（无需拆出 `asarUnpack`），落盘租户数据库 `orca/xm-account/user-42/profiles/default/profile-state.db`；
     - `ping()`：`ok: true`、`dbOpen: true`、`decloudActive: true`、`blockedCloudAttempts: 0`；
     - `dispose()`：`disposedEvidence.verified: true`、`shutdownAckReceived: true`、`decloudActive: true`、`blockedCloudAttempts: 0`，助手 PID 完全退出，主进程黑名单出网命中 `0`。

---

## 5. 基于实测构成的下一步瘦身与按需加载建议

1. **`dist-orca/main/` 继续保持全打包内 `app.asar` + 按需延迟加载（不加 `asarUnpack`）**：实测表明 `utilityProcess.fork` 已可直接从完整 `app.asar` 内拉起 `xm-backend-entry.js` 且代码体积仅 `128.9 KiB`（`131,953` 字节）；后续引入更多工作台能力时应沿用单独的 esbuild 打包清单与 71+ 输入指纹校对机制，仅把真实被用到的工作台模块打入 `dist-orca/`，防止将 `vendor/orca/node_modules` 或前端大包混入。
2. **`dist-image-upscale/`（`14.98 MB`，占 `app.asar` 内部字节 `38.33%`）**：当前为 `app.asar` 第一大单一目录（含 `onnxruntime-web` 运行库）；若后续阶段继续收缩首装包体，可评估将该高清放大运行库改为“首次触发画布超分时按需下载至受控本机缓存 + SHA-256 校验”。
3. **`bundled-catalog/`（`6.29 MB`）与 `dist-canvas/`（`5.58 MB`）**：保持惰性读取，不进入 Electron 主进程开机同步 `require` 链路；后续若引入工作台独立界面或扩展适配器，也应遵循“隔离入口 + 惰性挂载”原则，确保未打开工作台或未登录时的启动零回退。
