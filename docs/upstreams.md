# 上游依赖基线、裁剪清单与 `XINGMANG-HOOK` 登记表

本文件由 `docs/1.0/02-directory-and-gates.md` 第 1 节与 `M0-12` 实施规范约束维护：所有进入 `vendor/` 的第三方源码必须登记精确上游提交 SHA、许可证归属、裁剪范围与全部 `XINGMANG-HOOK` 增改明细。

---

## 1. `vendor/infinite-canvas/`（M0-12a 已引入）

- **上游来源**：`basketikun/infinite-canvas`
- **固定版本 / Commit SHA**：`v1.1.0` @ `8f53e3604398534558bf799d9eeb67c7b6e80e0e`
- **许可证**：MIT License（完整保留于 `vendor/infinite-canvas/LICENSE`，与根仓库专有 `LICENSE` 物理分立）
- **独立工具链**：`pnpm@12.6.0`（独立 `pnpm-workspace.yaml` 与未改动上游 `pnpm-lock.yaml`）
- **裁剪统计**：上游 919 个跟踪文件 → 纳入版本控制 **817 个上游文件** + **3 个 `XINGMANG-HOOK` 构建脚本** = **820 个文件**，裁剪 **102 个外围/忽略文件**（含上游 `.gitignore:16` 忽略的 `apps/cli/agent-instructions.md`）。

### 1.1 裁剪排除清单（外围示例、文档、网页部署与大体积资产）

- `assets/`（上游演示图片与营销素材）
- `.github/`（上游 CI 工作流）
- `.agents/`（上游代理配置）
- `apps/cli/agent-instructions.md`（上游 `.gitignore:16` 忽略的构建期生成的代理说明文件）
- `Dockerfile`、`docker-compose.yml`、`docker-compose.local.yml`、`nginx.conf`、`render.yaml`、`vercel.json`、`.dockerignore`（容器与外部云部署配置）

> 注：保留全部 workspace 包源码、`package.json`、`pnpm-workspace.yaml` 与完整 `pnpm-lock.yaml`，以保证 `pnpm@12.6.0 install --frozen-lockfile` 零锁漂移通过。

### 1.2 `XINGMANG-HOOK` 变更清单

| 路径 | 上游基线状态 | 变更类型 | 负责人 | 说明与安全约束 |
| :--- | :--- | :---: | :---: | :--- |
| `vendor/infinite-canvas/package.json` | `@8f53e360` | 修改（+1/-0 行） | G | 在 `scripts` 末尾增加 `"build:xm": "node scripts/build-xm-ui.mjs"`，其余依赖与版本号零改动 |
| `vendor/infinite-canvas/scripts/build-xm-ui.mjs` | 新增 | 新增 | G | 独立构建 `apps/cli/ui` 纯渲染产物，参数固定输出至 `dist-xm-ui/`（构建前拒止 `--outDir` 等未知参数），先写临时目录并执行 JS TS-AST 与非 JS 产物（HTML 内联脚本、SVG、CSS、扩展/无后缀文本）安全扫描，通过后原子替换，任一步失败同步清除临时目录与 `dist-xm-ui/` |
| `vendor/infinite-canvas/scripts/xm-ui.vite.config.ts` | 新增 | 新增 | G | `build:xm` 专用 Vite 配置包装器：在零改动上游源码的前提下，通过 `enforce: 'pre'` 插件重定向动态脚本入口至安全桩模块，并将 `plugins/runtime.ts`（外源插件动态 `import()`）与 `react-router`（`loadRouteModule` 等路由动态 `import()`）替换为显式拒绝并在 `buildEnd` 严格断言替换计数 |
| `vendor/infinite-canvas/scripts/xm-model-script-stub.ts` | 新增 | 新增（~75 行） | G | 动态脚本隔离桩模块：保留 `buildModelApiUrl` 与 `normalizePluginImages` 纯函数，调用 `runScript` 直接拒止并彻底剔除 `new Function` 与运行时脚本执行链 |

---

## 2. `vendor/orca/`（M0-12b 已按方案 A 引入）

- **上游来源**：`stablyai/orca`
- **固定版本 / Commit SHA**：`v1.4.316` @ `2c4d6387ff75d332e5c5189f6b1e575cd877dfef`
- **许可证**：MIT License（完整保留 `vendor/orca/LICENSE`，与根仓库专有 `LICENSE` 物理分立；已清除 LGPL-3.0 包 `heic-to@1.6.7` 及 `resources/licenses/heic-to/`）
- **独立工具链**：Node 24 + `pnpm@12.18.0`（32 个受审 `patchedDependencies` 键值与 SHA-256 摘要零变更）
- **方案 A 裁剪统计（实核结果）**：上游 `49,184` 个跟踪文件 → 纳入版本控制 **`43,353` 个上游文件** + **1 个 `XINGMANG-HOOK` 单测文件** = **`43,354` 个文件**（保留全部 `src/**` 内上游单测、4 个 `native/windows-*` 工作区、全部 32 项补丁与最小 `cloud/packages` 纯契约闭合集 `22` 个文件），剔除 **`5,831` 个上游文件**。

### 2.1 方案 A 裁剪排除清单（5,831 个文件）

- `mobile/`（4,534 文件）
- `docs/`（297 文件）、`tests/`（403 文件）、`examples/`（43 文件）、`Casks/`（2 文件）
- `.github/`（114 文件）、`.claude/`（1 文件）、`.husky/`（1 文件）
- `resources/onboarding/feature-wall/`（37 文件）与 `config/reliability-gates.jsonc`（1 文件）
- `resources/licenses/heic-to/`（3 文件，随 LGPL-3.0 `heic-to` 依赖移除同步清理）
- `src/renderer/src/i18n/locales/` 中 9 个非 `zh/en` 语种文件（`de`/`es`/`fr`/`ja`/`ko`/`pt`/`ru`/`tr`/`zh-Hant`）
- `cloud/` 除最小纯契约保活闭包外全部内容（剔除全部 `cloud/apps/`、`cloud-database/`、`postgres-schema/` 与 `cloud/` 测试，仅保留被 `src/` 与 `config/tsconfig.*.json` 引用的 22 个纯契约与测试夹具文件：`cloud/packages/connector-contract/src/{connect-login-seal,connect-messages,connector-endpoints,connector-limits,item-ask-messages,item-links,linear-issue-names,share-messages,slack-card-limits,slack-card-schema,slack-card,wake-messages,webhook-matcher,webhook-names,webhook-routes}.ts`、`cloud/packages/connector-contract/src/test-fixtures/*.json` 5 份、`cloud/packages/push-contract/src/push-host-proof-vector.json` 与 `cloud/packages/relay-contract/src/admission-budgets.ts`）

> 注（`2616-2` 口径登记）：经实核，`vendor/orca` 测试选择器仍包含至少 6 个在运行时读取已裁文件的上游单测——按依赖对象区分两类：**仅服务已裁上游组件的检查**（① 已裁上游工作流：[`config/scripts/ci/main-push-lint/ci-main-push-changed-lint.test.mjs`](../vendor/orca/config/scripts/ci/main-push-lint/ci-main-push-changed-lint.test.mjs) 读取已裁 `.github/workflows/main-push-lint.yml`；② 已裁移动端 `mobile/` 与 9 个非 `zh/en` 语种：[`src/main/bots/bot-failure-codes.test.ts`](../vendor/orca/src/main/bots/bot-failure-codes.test.ts)、[`src/shared/bots/bot-app-lines.test.ts`](../vendor/orca/src/shared/bots/bot-app-lines.test.ts)、[`src/shared/bots/bot-template-text.test.ts`](../vendor/orca/src/shared/bots/bot-template-text.test.ts)、[`src/main/rate-limits/providers/rate-limit-provider-error-catalog.test.ts`](../vendor/orca/src/main/rate-limits/providers/rate-limit-provider-error-catalog.test.ts)、[`src/renderer/src/app-shell/updates/updater-message-copy.test.ts`](../vendor/orca/src/renderer/src/app-shell/updates/updater-message-copy.test.ts)、[`src/renderer/src/lib/text-generation/text-generation-host-failure-copy.test.ts`](../vendor/orca/src/renderer/src/lib/text-generation/text-generation-host-failure-copy.test.ts)、[`src/renderer/src/lib/host-copy/host-copy-text.test.ts`](../vendor/orca/src/renderer/src/lib/host-copy/host-copy-text.test.ts) 等读取 `de.json`/`zh-Hant.json` 或 `mobile/src/i18n/locales/en.json`，以及 [`src/main/ipc/agent-attachments/agent-session-attachment-upload-stream.test.ts`](../vendor/orca/src/main/ipc/agent-attachments/agent-session-attachment-upload-stream.test.ts) 内 L165–222 依赖已裁 `ja` 语种包的断言）与**仍须保留的桌面端核心断言**（对应组件同文件中的英文/简体中文及桌面业务行为断言，**严禁整组跳过桌面测试**）。其中涉及 `tsconfig.tc.web.json` 编译期的 3 组静态语种引用测试已在下方按测试夹具/正式简体中文资源修复；上述纯运行时读取已裁文件的遗留项待 **Nova 裁定最终收口阶段**后按方案统一清理/拆留，最终验收以干净检出 `vendor/orca` 执行 `pnpm run test` 无缺文件报错且退出 `0` 为准。

### 2.2 `vendor/orca/` `XINGMANG-HOOK` 变更清单（M0-12b）

| 路径 | 上游基线状态 | 变更类型 | 负责人 | 说明与安全约束 |
| :--- | :--- | :---: | :---: | :--- |
| `vendor/orca/package.json` | `@2c4d6387` | 修改（-1 行） | G | 仅移除 `"heic-to": "1.6.7"`（LGPL-3.0），`packageManager` 完整 `pnpm@12.18.0+<sha512>` 与其余依赖零变动 |
| `vendor/orca/pnpm-lock.yaml` | `@2c4d6387` | 重生成（-8 行） | G | 在隔离环境调用 `npx pnpm@12.18.0 install --lockfile-only --ignore-scripts` 重生成；diff 仅删除 `heic-to@1.6.7` 三段记录，按第二份 YAML 文档 `packages` 键统计由 `1,349 → 1,348`（其余 `1,348` 个包及全部 32 项补丁零漂移） |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/conversion/agent-image-convert.worker.ts` | `@2c4d6387` | 修改（+33/-22 行） | G | 移除 `heic-to/csp` 导入，保留 ISO-BMFF 完整性与 `DECODE_MAX_PIXELS` 校验，改用原生 `createImageBitmap`；因原生解码 `drawImage` 已完成单次 P3→sRGB 转换，同步移除原 `heic-to` 时代的 `displayP3` 二次 `putImageData` 分支，系统不支持时抛出 `Refused('heic-unsupported')` 并导出可测函数 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/conversion/agent-image-convert.worker.test.ts` | 新增 | 新增 | G | 按 `01 §4` 与 `2562-2..5` 补齐有效 HEIC/HEIF、Display P3 单次转色、截断/超限拒止、无解码器 `heic-unsupported`、普通 PNG 透传、放弃草稿止损清理（`2562-5`）与双失败提示合并（`2562-4`）测试 |
| `vendor/orca/src/renderer/src/i18n/locales/en.json`、`zh.json` | `@2c4d6387` | 修改（各 +1 行） | G | 补全 `components.native-chat.composer.imageConversionHeicUnsupported` 中英文提示词条（不回退原始 HEIC 上传） |
| `vendor/orca/src/renderer/src/components/settings/source-control/source-control-settings-search.test.tsx` | `@2c4d6387` | 修改 | G | 移除已裁 `zh-Hant.json` 导入，改用正式 `zh.json` 覆盖中英文搜索行为 |
| `vendor/orca/src/renderer/src/components/status-bar/usage/format-compact-extra-usage.test.ts`、`usage-countdown-localization.test.tsx` | `@2c4d6387` | 修改 | G | 移除 7 处已裁 `de`/`es`/`fr`/`pt`/`ru` 静态导入，改用测试内嵌最小复数/倒计时夹具保留原全部断言（不将非 `zh/en` 语种带回产品） |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/native-chat-image-conversion.ts` | `@2c4d6387` | 修改 | G | `2562-3`：跳过全部本地失败 HEIC/HEIF（含超时/读取异常/Worker 崩溃）绝不回退原件；`2562-5`：转换/写盘前及 `attach` 前拦截已放弃草稿，清理全部未跳出占位并回收 `temp` 复制件；`2562-4`：保留转换失败提示与附加失败提示合并展示（含异步微任务提示），清提示 `null` 时保留转换失败提示并向 `attach` 暴露 `hasFailureNotice` |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/native-chat-session-attachment-drop.ts` | `@2c4d6387` | 修改 | G | `2562-5`：在 `upload` 前、`prepare` 前后、逐文件回调及远端批上传中绑定 `requestId` 订阅草稿关闭/禁用事件，放弃草稿后触发 `abortNativeChatSessionAttachmentUpload(requestId)` 中断主进程排队且清零占位；`2562-4`：先统计成功/失败再分发，向后续插入传递 `preserveNotice`，无失败且未过期时剥除 `preserveNotice`/`canClearNotice` 以免污染调用参数 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/native-chat-local-attachment-drop.ts` | `@2c4d6387` | 修改 | G | `2562-4`/`2562-5`：向 Bot 评论/群组并行分流传递 `draftScopeKey`、`onAbandon` 与 `branchFailed` 协同回调，防止先失败分支被后到的成功图片插入或局部失败分支的 `setNotice(null)` 覆盖；仅在 `!draftScopeKey && unreadable.length > 0` 时保留普通错误提示，使 `draftScopeKey` 下的 inline 拒绝列表清理旧批提示 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/use-native-chat-resolved-path-attachments.ts` | `@2c4d6387` | 修改（+3/-1 行） | G | `2562-4`：在 `applyResolvedPaths` 清空提示前实时调用 `shouldKeepResolvedBatchNotice(current)`，同时在异步完成乱序、IME 组字结束 `flushPendingAttachments()` 及旧批结算晚于新批报错时保护错误提示不被误清 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/uploads/native-chat-resolved-path-ownership.ts` | `@2c4d6387` | 修改（+86/-1 行） | G | 为 `NativeChatAttachmentFocusOptions` 增加可选 `preserveNotice` 与 `canClearNotice` 回调，新增 `beginNoticeBatch`（按递增批次序号防旧批覆盖/清空新批提示）、`shouldKeepResolvedBatchNotice`、`withPreserveNotice`、`stripPreserveNotice` 与 `addAbandonListener` 辅助函数 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/use-native-chat-external-attachments.ts` | `@2c4d6387` | 修改 | G | `2562-3`/`2562-5`：向 `attachConvertingImages` 传入 `onSkipped`，在 `dispatch` 入口二次拦截已放弃草稿并传递 `draftScopeKey`、`onAbandon` 与 `preserveNotice`；`2562-4`：按批次签发 `beginNoticeBatch` 并经 `reject` 统一发拒止提示，防止旧批覆盖或清空新批错误 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/use-native-chat-external-attachments.test.tsx` | `@2c4d6387` | 修改 | G | `2562-4`/`2562-5`：补充远程编辑草稿放弃中断 `saveConvertedImage`、窗口开着 4 文件并发 3 中断排队上传（含双草稿隔离）、Bot 评论双顺序与群聊 IME 组字保留双失败，以及跨批 `slow.png`/`old.heic+slow2.png` 延迟结算保留新错与 `draftScopeKey` 拒绝列表清旧提示回归测试 |
| `vendor/orca/src/main/ipc/agent-attachments/agent-session-attachment-upload-stream.test.ts` | `@2c4d6387` | 修改（+53/-0 行） | G | `2562-5`：新增真主进程 `createSenderScopedRequestCancellations` + `uploadExternalPathsToAgentSessionAttachments` 并发 3 占满后取消第 4 个传输（同窗口并发另一批次不受影响）回归用例 |
| `vendor/orca/config/tsconfig.tc.web.json` | `@2c4d6387` | 修改（+1/-1 行） | G | 移除方案 A 已裁目录的孤立引用 `../mobile/src/worktree/agent-lineage/worktree-agent-child-rows.ts` |
| `vendor/orca/config/tsconfig.vitest-transform.json` | `@2c4d6387` | 修改（+1/-8 行） | G | 移除已裁的 `../cloud/apps/*` 与 `../cloud/packages/*/tsconfig.json` 工程引用 |
| `vendor/orca/src/renderer/src/i18n/i18n.ts` | `@2c4d6387` | 修改（+3/-20 行） | G | 仅保留 `zh.json?url` 导入，类型收窄为 `Partial<Record<Exclude<SupportedUiLocale, 'en'>, string>>`（其余语种按设计回退英文） |
| `vendor/orca/src/main/i18n/main-i18n.ts` | `@2c4d6387` | 修改（+4/-13 行） | G | 仅保留 `zh.json` 懒加载入口，类型改为 `Partial<Record<...>>` |
| `vendor/orca/src/renderer/src/i18n/supported-languages.ts` | `@2c4d6387` | 修改（+2/-22 行） | G | `UI_LANGUAGE_CHOICES` 仅保留 `system`、`en`、`zh` 三项（对齐 `M0-07` N-09） |
| `vendor/orca/.gitignore` | `@2c4d6387` | 修改（+4/-0 行） | G | 补齐 `!src/types/undici-agent-subpath.d.ts` 与 `!src/main/runtime/rpc/methods/orchestration/worker/release/` 两条例外以保留上游已跟踪源码；同步将根 `.gitignore` 的 `artifacts/`、`output/` 锚定为 `/artifacts/`、`/output/`，防止误忽略 `vendor/orca/src/**` |

> 后续工作入口（`xm-workbench.ts` / `dist-orca/` 导出、`electron/adapters/orca.ts` 实装连接及 `M0-07` 全量去品牌）按拆分规划在 `M0-12c` 及后续 PR 落地。
