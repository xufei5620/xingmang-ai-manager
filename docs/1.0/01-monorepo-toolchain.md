# M0-01 分层并存工具链

落点 `docs/1.0/01-monorepo-toolchain.md`。状态：已验收（主控 M · Claude-win，2026-12-22）。依据[规格 §1 表第 10 项、§3.1–3.3、§8.1 第 1 项](https://github.com/xufei5620/xingmang-ai-manager/blob/99b53f10983975ffb56edfb83d27aa95dd511b39/docs/XINGMANG-AI-1.0-SPEC.md#L87-L122)。目标 `v1-orca@79806382`，仅适用 1.0。主线 0.2.27 和 0.2.28 回退包不迁移工具链。[#2559](https://github.com/xufei5620/xingmang-ai-manager/pull/2559) 仅供架构参考，[#2561](https://github.com/xufei5620/xingmang-ai-manager/pull/2561) 仅作行为对照。

## 1. 推荐选择

采用**独立安装、独立编译、星芒宿主按需 require 一个无启动副作用的 CJS 子包**。发布时只带根 Electron。按站分别构建服务与界面。下表中的新增路径、命令、时间分配均为待实现约定。

| 选择 | 收益 | 成本与决定 |
| --- | --- | --- |
| A. 根 tsc + 子包 electron-vite 输出 CommonJS，由适配器加载 | 根更新与认证链维持原形，上游已有 CJS 输出，可保留分块和原生模块定位 | 推荐。需清点外部依赖、子进程入口及解包文件，强制装包后测试 |
| B. 同一独立子构建再把工作台 main 打为单文件，由适配器加载 | 初看文件少 | 暂不采用。动态加载、daemon 路径、原生绑定仍需部署，二次打包增加与上游差异。禁止把根 main 也交给 bundler 或直接启动上游桌面入口 |

## 2. 输入、产物与落点

| 区域 | 固定输入 | 产物与约束 |
| --- | --- | --- |
| 根 | [`.nvmrc`](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/.nvmrc) Node 22、npm ci、`package-lock.json` 锁 Electron 45.7.0，`package.json` 声明 ^45.7.0 | `tsconfig.electron.json` 保持 rootDir=electron、CommonJS → `dist-electron/`。原有 renderer、legacy、签名、更新、四连检照留。记录实际 Node/npm 补丁版，锁漂移拒绝 |
| `vendor/orca/` | [v1.4.316 @ 2c4d6387](https://github.com/stablyai/orca/blob/2c4d6387ff75d332e5c5189f6b1e575cd877dfef/package.json#L327-L432)，Node 24、pnpm 12.18.0（保留 packageManager 完整校验串）、Electron 45.6.1、独立 workspace/lock、32 个补丁 | `electron.vite.config.ts` 与 `config/build-plugins/main-build-entry-points.ts` 增加专用构建目标，保留必需 worker、CLI、daemon。输出 `out/main/xm-workbench.js`、依赖块、preload 与 renderer。白名单拷入 `dist-orca/`，排除上游桌面 index、独立 Electron 及发布器 |
| `vendor/infinite-canvas/` | [v1.1.0 @ 8f53e360](https://github.com/basketikun/infinite-canvas/blob/8f53e3604398534558bf799d9eeb67c7b6e80e0e/package.json)，另用 pnpm 12.18.0 和自身锁，建议独立 Node 24 作业验证 | 从 `apps/cli/ui` 单建纯渲染目标，输出 `dist-canvas/`。禁止直接带入 CLI 服务、`apps/web`、独立桌面壳或模型脚本。工作区统一至 zod 4，CLI 的 lucide-react 1 与工作台 lucide-react 0.577 各自解析 |

- 三个工作目录各自安装，禁止根通配 workspace、共用 node_modules、跨树 hoist、跨树 React 实例或把上游移动端独立锁并入。用隔离作业或子 shell，进入目录后核验 Node、包管理器版本与解析根。根和子树锁在冻结安装后均须干净。拟新增的 `scripts/verify-toolchains.cjs` 输出输入 SHA、锁摘要、实际工具版本、补丁清单、目标平台/架构、产物清单与摘要。缺件、重复键、链接越界、非清单输入即失败。
- [Orca workspace](https://github.com/stablyai/orca/blob/2c4d6387ff75d332e5c5189f6b1e575cd877dfef/pnpm-workspace.yaml#L153-L185) 的键、相对路径、文件内容分别钉住。读取 [pnpm-lock.yaml](https://github.com/stablyai/orca/blob/2c4d6387ff75d332e5c5189f6b1e575cd877dfef/pnpm-lock.yaml#L183-L236) **全部 YAML 文档**，唯一含应用补丁表的文档与 workspace、受审基线逐键相等，校验锁内补丁标识和独立文件摘要，再冻结安装。禁止仅断言数量或只读第一段。少一个、等量替换、改一字节、补丁未应用都要红。上游升级经重新审计才改基线。
- 原生模块分测试态 Node、上游 Electron 45.6.1 和成品 Electron 45.7.0 三份输出。上游 [rebuild-native-deps.mjs](https://github.com/stablyai/orca/blob/2c4d6387ff75d332e5c5189f6b1e575cd877dfef/config/scripts/native-build/node-addons/rebuild-native-deps.mjs#L66-L68) 读取所装 Electron 版本，直接复制 postinstall 输出不能证明成品可用。独立 staging 对最终 headers、ABI、OS、arch 重建并验证实际加载，含 patched node-pty 会话、Windows 原生助手、Rust/Swift、daemon 与解包路径。按进程实际运行时分别探测，跨编译通过仍须目标架构实跑。禁止把开发目录绝对路径或 pnpm 外部链接带入安装包。

## 3. 一次启动只有一条责任链

1. [根 package.json](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/package.json) 物理入口保持 `dist-electron/platform/entry.js`。[entry.ts:125](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/electron/platform/entry.ts#L125) 分流安全检查、卸载清理和加速 worker 后，普通桌面走 [desktop-entry.ts:27](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/electron/platform/desktop-entry.ts#L27) → `electron/main.ts`。后者是唯一桌面生命周期所有者。直接改 package.main 指向 main.js 会绕开分流。
2. 根负责单例、协议、主窗创建/关闭、AuthFlow、账号租约、更新及退出顺序。新 `electron/adapters/orca.ts` 只从固定包内路径按需加载 `dist-orca/main/xm-workbench.js`，导出版本化 `mount(context) → { dispose }`。只传受控窗口能力与经校验的服务接口。并发挂载共享一次初始化，失败撤销半注册并回到可恢复界面。切号撤销旧租约，退出按依赖逆序释放，重复 dispose 安全。
3. 以 `vendor/orca/src/main/xm-workbench.ts` 为新入口，隔离顶层副作用。禁止直接 import [上游 index.ts:203–234](https://github.com/stablyai/orca/blob/2c4d6387ff75d332e5c5189f6b1e575cd877dfef/src/main/index.ts#L203-L234)，它会注册文件、协议、IPC、退出和 ready。原型 [login-first.patch:63–79](https://github.com/xufei5620/xingmang-ai-manager/blob/2c8a6cf8efc24344cda83308552fc23abd936bd6/integrations/orca/patches/login-first.patch#L63-L79) 同进程加载 host.cjs，1.0 去掉运行时注入。保留必要助手，逐个登记入口、属主、退出与资源路径。
4. `electron-builder.config.cjs` 只收录当站清单，显式登记必须解包的原生文件和独立进程依赖闭包。根 `compile:runtime` 当前调用 `scripts/minify-electron.cjs`。1.0 保留 tsc 可审计输出，调整该步使根主进程免压缩混淆，另存私有映射并剔除内联源码，更新对应测试，不向包内泄漏 map。fuses 以 03 为准。
5. 成品冷启动、重复激活、退出取消再退出、子包缺失分别记录调用轨迹。正常启动窗口生命周期、认证、更新、清理各一个所有者，第二次激活无重复注册，子包缺失不能回落到上游启动器。禁用 Agent SDK 后仍能构建并打开工作台和画布。

## 4. 清除 heic-to

选移除。删除 Orca `package.json` 的 heic-to 1.6.7，使用固定 pnpm 重生成并审查应用锁，检查 importer、packages、snapshots、传递依赖和 [转换 worker:74–99](https://github.com/stablyai/orca/blob/2c4d6387ff75d332e5c5189f6b1e575cd877dfef/src/renderer/src/components/native-chat/attachments/intake/conversion/agent-image-convert.worker.ts#L74-L99) 的 `heic-to/csp` 懒加载。优先走可用的系统解码，保留尺寸、截断与色彩校验。不可用时明确提示本地转为 PNG/JPEG，不上传、不静默改后缀。测试有效 HEIC/HEIF、P3、超限/损坏、无解码器及普通图片回归。

`scripts/verify-vendor-licenses.cjs` 扫依赖图、构建模块表、动态 chunk、WASM、asar 及 unpacked，拒绝残留实现或别名绕过。仅历史归属记录可列名。按实际分发清单在两区及成品保留 MIT LICENSE/NOTICE、字体及第三方声明，根专有许可独立。同步 `scripts/third-party-{collector.mjs,notices.cjs}`，不以删除许可证代替去依赖。

## 5. CI 与验收

[macos-build](https://github.com/xufei5620/xingmang-ai-manager/blob/798063824c3382a7dc6574ec89616e591c3941f8/.github/workflows/publish-release.yml#L707-L718) 同一作业内双站合计 150 分钟。提议预算为准备与锁检 12、原生及共用资源 35、xm 35、api 35、双站验收和归档 18，共 135 分钟，留 15 分钟。记录冷/热缓存各阶段墙钟，135 分钟预警，150 分钟硬停，任一站失败整批不可发布。只复用已证明站点无关的原生二进制及纯画布静态资源，键含源码、锁、补丁、OS/arch、工具链、Electron/ABI、编译选项。主进程、服务、欢迎页与反馈 JS 分站清洁重建，输出、签名、清单隔离。按 02 验最终包。未证明无关的缓存不跨站复用。

下列为实施验收入口，按目录切换指定工具链，命令逐条要求退出码 0。依赖用受控镜像，测试用模拟服务且禁生产访问。

```sh
# 根 Node 22
node -v && npm -v && npm ci
npm run typecheck && npm test && npm run check:v2 && npm run test:v2
# vendor/orca，Node 24 + pnpm 12.18.0
node -v && pnpm -v && pnpm install --frozen-lockfile
pnpm run typecheck && pnpm run test
pnpm run build:xm  # 拟新增，electron-vite 专用目标及原生 staging
# vendor/infinite-canvas，独立 pnpm 12.18.0
pnpm -v && pnpm install --frozen-lockfile
pnpm run build:xm  # 拟新增，仅建画布 UI
# 回根 Node 22，以下 verify 命令为拟新增门禁
node scripts/verify-toolchains.cjs
node scripts/verify-vendor-licenses.cjs
node --test scripts/verify-toolchains.test.cjs scripts/verify-main-ownership.test.cjs
git diff --exit-code -- package-lock.json vendor/orca/pnpm-lock.yaml vendor/infinite-canvas/pnpm-lock.yaml
```

**本次证据**　查到根锁 45.7.0，逐项读取 32 个上游补丁文件。离线解析 workspace 和锁头两段，第一段补丁数 0、第二段 32，键集差为空、路径去重后 32；等量改名样本被键集比较拒绝。未执行全量安装、原生重编、成品生命周期、许可证产物扫描及 macOS 计时。预算为验收目标。
