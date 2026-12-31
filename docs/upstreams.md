# 上游依赖基线、裁剪清单与 `XINGMANG-HOOK` 登记表

本文件由 `docs/1.0/02-directory-and-gates.md` 第 1 节与 `M0-12` 实施规范约束维护：所有进入 `vendor/` 的第三方源码必须登记精确上游提交 SHA、许可证归属、裁剪范围与全部 `XINGMANG-HOOK` 增改明细。

---

## 1. `vendor/infinite-canvas/`（M0-12a 已引入）

- **上游来源**：`basketikun/infinite-canvas`
- **固定版本 / Commit SHA**：`v1.1.0` @ `8f53e3604398534558bf799d9eeb67c7b6e80e0e`
- **许可证**：MIT License（完整保留于 `vendor/infinite-canvas/LICENSE`，与根仓库专有 `LICENSE` 物理分立）
- **独立工具链**：`pnpm@12.18.0`（独立 `pnpm-workspace.yaml`；经 `IC-01..IC-08` 清理去掉 `npm-package-arg`/`aws4fetch`/`ipaddr.js` 后，以 `npx --yes pnpm@12.18.0 install --lockfile-only --ignore-scripts` 重生成 `pnpm-lock.yaml` 并验证 `--frozen-lockfile` 零漂移通过；按 2562-7 升级直接与传递依赖锁并将独立锁文件纳入 `npm run audit:vendor` 门禁）
- **裁剪统计**：上游 919 个跟踪文件 → 纳入版本控制 **663 个上游留存文件** + **3 个 `XINGMANG-HOOK` 构建脚本** = **666 个文件**，累计裁剪 **256 个上游文件**（其中 `M0-12a` 引入期排除 102 个外围/忽略文件；「新画布清理」按 `07-orca-debrand-checklist.md` §3.3 与 `2597-6` 再删除 154 个文件并清理修订 69 个文件）。

### 1.1 裁剪排除清单（外围文件 + `IC-01` ~ `IC-08` / `2597-6` 清理剔除）

- `assets/`（上游演示图片与营销素材）
- `.github/`（上游 CI 工作流）
- `.agents/`（上游代理配置）
- `apps/cli/agent-instructions.md`（上游 `.gitignore:16` 忽略的构建期生成的代理说明文件）
- `Dockerfile`、`docker-compose.yml`、`docker-compose.local.yml`、`nginx.conf`、`render.yaml`、`vercel.json`、`.dockerignore`（容器与外部云部署配置）
- `apps/web/`（19 个文件，含第三方统计脚本）、`apps/desktop/`（4 个文件）、`apps/proxy/`（3 个文件，`@basketikun/canvas-proxy`）、`apps/docs/`（68 个文档站文件，含赞助商页面与外部开发文档；保留三份许可证文件 `vendor/infinite-canvas/LICENSE`、`packages/workbench/public/icons/LICENSE-lobe-icons.txt`、`plugins/director-desk/LICENSE`）
- `plugins/webdav-sync/`（WebDAV 云同步插件，9 个文件）、`packages/workbench/public/sponsors/`（12 枚赞助商图标）
- 上游根目录 `CHANGELOG.md`、`SECURITY.md` 与 `packages/` 内的远端提示词来源、远程插件市场与 SW 模块代理（`plugin-market.tsx`、`config-plugins.tsx`、`plugin-files-sw.js`）、S3 对象存储直传（`object-storage*`）、自建渠道/本机代理设置及 URL 导入导出（`channel-sponsors.ts`、`config-channels.tsx`、`channel-editor-panel.tsx`、`model-select-modal.tsx`、`model-call-select-modal.tsx`、`model-script-editor.tsx`、`channel-segments.tsx`、`config-local-proxy.tsx`、`config-external-agent.tsx`、`local-proxy.ts`、`network/browser.ts`、`config-file.ts`、`public/config.js`、`use-version-check.ts`、`version-release-modal.*`、`github-link.tsx`、`lib/release.ts` 等，合计 37 个包内文件 + 2 个根文档，总计本轮删除 154 个文件）

> 注：保留全部有效 workspace 包源码、`pnpm-workspace.yaml` 与完整 `pnpm-lock.yaml`，保证 `pnpm@12.18.0 install --frozen-lockfile` 零锁漂移通过；`REQUIRED_IC_IMPORTERS`（`'.'`、`'apps/cli'`、`'packages/model-runtime'`、`'packages/shared'`、`'packages/workbench'`）保持不变。

### 1.2 `XINGMANG-HOOK` 变更清单

| 路径 | 上游基线状态 | 变更类型 | 负责人 | 说明与安全约束 |
| :--- | :--- | :---: | :---: | :--- |
| `vendor/infinite-canvas/package.json` | `@8f53e360` | 修改 | G | 在 `scripts` 增加 `"build:xm": "node scripts/build-xm-ui.mjs"`，保留 `"packageManager": "pnpm@12.18.0"`（2562-7 由 12.6.0 升级）；移除已删 `apps/{docs,web,desktop}` 对应脚本并改 `@infinite-canvas/cli` filter |
| `vendor/infinite-canvas/scripts/build-xm-ui.mjs` | 新增 | 新增 | G | 独立构建 `apps/cli/ui` 纯渲染产物，参数固定输出至 `dist-xm-ui/`（构建前拒止 `--outDir` 等未知参数），先写临时目录并执行 JS TS-AST 与非 JS 产物（HTML 内联脚本、SVG、CSS、扩展/无后缀文本）安全扫描，通过后原子替换，任一步失败同步清除临时目录与 `dist-xm-ui/` |
| `vendor/infinite-canvas/scripts/xm-ui.vite.config.ts` | 新增 | 新增 | G | `build:xm` 专用 Vite 配置包装器：通过 `enforce: 'pre'` 插件重定向动态脚本入口至安全桩模块，将 `plugins/runtime.ts`（外源插件动态 `import()`）与 `react-router`（`loadRouteModule` 等路由动态 `import()`）替换为显式拒绝，并经 `xmStripUpstreamSdkDefaultUrls()` 将打包进 `@ai-sdk/openai` 的未用 fallback 默认串替换为 `""`（均在 `buildEnd` 严格断言替换计数） |
| `vendor/infinite-canvas/scripts/xm-model-script-stub.ts` | 新增 | 新增（~75 行） | G | 动态脚本隔离桩模块：保留 `buildModelApiUrl` 与 `normalizePluginImages` 纯函数，调用 `runScript` 直接拒止并彻底剔除 `new Function` 与运行时脚本执行链 |
| `vendor/infinite-canvas/`（`IC-01..IC-08` 与 `2597-6` 清理集：69 处修订） | `@8f53e360` | 修改 | G | 移除 `apps/cli` 与 `packages/server` 未用 `npm-package-arg` 依赖及 `plugins/install`/`registry`/`network/sync` 路由、`packages/model-runtime` 未用 `aws4fetch`/`ipaddr.js`、第三方赞助商/远端提示词/对象存储/本机代理/渠道弹窗入口、Node 26 `localStorage` 守卫（`use-config-store.ts`），以及 `README.md`、`AGENTS.md`、`apps/cli/README.md`、`plugins/*/README.md`、`agent-plugins/infinite-canvas/` 中上游外链与推广文案 |
| `vendor/infinite-canvas/`（`PR #2623` `2623-1..6` 加固） | `@8f53e360` | 新增+修改 | G | `2623-1`：新增 `startup/xingmang.ts` 与 `scripts/xm-ui-main.tsx` 并由 `xm-ui.vite.config.ts` (`xmUseXingmangEntry`) 在 `build:xm` 中切换入口，未接入宿主前显式拒止且零 `fetch`，`build-xm-ui.mjs` 与 `verify-build-xm-ui.test.cjs` 禁止 `/api/{channels,network,plugins}` 与 `services/*/http`；`2623-2`：`use-config-store.ts` 在 `partialize`/`merge` 实行非敏感偏好白名单（保持 `version: 3` 且不写 `migrate`）；`2623-3`：`model-http.ts` 与前端选择器/视频设置/创作与画布入口/生成守卫对依赖 `toPublicUrl` 外链上传的 6 个视频脚本与参考模式在提交前明确停用并去除了 S3 误导文案；`2623-4`：清除插件文档、`plugin-contributions.tsx`、`use-create-agent.ts`、`ai-prompt.ts` 内失效指引；`2623-5`：`prompts.ts` 设 `PROMPTS_ENABLED = false`，隐藏全端空提示词入口及 Agent `search_prompts`/`prompts_search` 工具并在直达界面/工具保留显式不可用降级；`2623-6`：`plugins.test.ts` 恢复并发上传挂起期间停用/卸载门禁回归测试，并补齐上游第 58 行缺失 `plugin.json` / `dist/client.js` 的测试夹具笔误 |
| `vendor/infinite-canvas/pnpm-workspace.yaml`、`pnpm-lock.yaml`、`apps/cli/package.json`、`packages/server/package.json` | `@8f53e360` | 修改 | G | `#2766`：2026-12-30 审计报了 `minimatch` 的新公告，下限抬到 11.0.25（锁到 11.0.30）；锁文件里另外只动了它带的 `@isaacs/nonrecursive-glob-match`。`#2775`：2026-12-31 审计报了 `ws` 的新公告，两处 `package.json` 的下限抬到 8.23.2，锁到 8.23.4 |

---

## 2. `vendor/orca/`（M0-12b 已按方案 A 引入）

- **上游来源**：`stablyai/orca`
- **固定版本 / Commit SHA**：`v1.4.316` @ `2c4d6387ff75d332e5c5189f6b1e575cd877dfef`
- **许可证**：MIT License（完整保留 `vendor/orca/LICENSE`，与根仓库专有 `LICENSE` 物理分立；已清除 LGPL-3.0 包 `heic-to@1.6.7` 及 `resources/licenses/heic-to/`）
- **独立工具链**：Node 24 + `pnpm@12.18.0`（32 个受审 `patchedDependencies` 键值与 SHA-256 摘要零变更）
- **方案 A 裁剪统计（实核结果）**：上游 `49,184` 个跟踪文件 → 纳入版本控制 **`43,350` 个上游文件** + **2 个 `XINGMANG-HOOK` 单测文件** = **`43,352` 个文件**（保留全部受支持桌面 `src/**` 上游单测、4 个 `native/windows-*` 工作区、全部 32 项补丁与最小 `cloud/packages` 纯契约闭合集 `22` 个文件；于 M0-12c 再行剔除 3 个仅面向已裁 `tests/` 目录的脚本/测试并拆出 1 个 IME 回归单测文件），累计剔除 **`5,834` 个上游文件**。

### 2.1 方案 A 裁剪排除清单（5,834 个文件）

- `mobile/`（4,534 文件）
- `docs/`（297 文件）、`tests/`（403 文件）、`examples/`（43 文件）、`Casks/`（2 文件）
- `.github/`（114 文件）、`.claude/`（1 文件）、`.husky/`（1 文件）
- `resources/onboarding/feature-wall/`（37 文件）与 `config/reliability-gates.jsonc`（1 文件）
- `resources/licenses/heic-to/`（3 文件，随 LGPL-3.0 `heic-to` 依赖移除同步清理）
- `src/renderer/src/i18n/locales/` 中 9 个非 `zh/en` 语种文件（`de`/`es`/`fr`/`ja`/`ko`/`pt`/`ru`/`tr`/`zh-Hant`）
- `cloud/` 除最小纯契约保活闭包外全部内容（剔除全部 `cloud/apps/`、`cloud-database/`、`postgres-schema/` 与 `cloud/` 测试，仅保留被 `src/` 与 `config/tsconfig.*.json` 引用的 22 个纯契约与测试夹具文件：`cloud/packages/connector-contract/src/{connect-login-seal,connect-messages,connector-endpoints,connector-limits,item-ask-messages,item-links,linear-issue-names,share-messages,slack-card-limits,slack-card-schema,slack-card,wake-messages,webhook-matcher,webhook-names,webhook-routes}.ts`、`cloud/packages/connector-contract/src/test-fixtures/*.json` 5 份、`cloud/packages/push-contract/src/push-host-proof-vector.json` 与 `cloud/packages/relay-contract/src/admission-budgets.ts`）
- M0-12c 补剔 3 个仅验证已裁 `tests/` 的脚本/测试文件（`config/scripts/worktree-storage/reclaim-release-test-caches.mjs`、`reclaim-release-test-caches.test.mjs`、`config/scripts/workflow/source-routing/pr-e2e-source-routing.test.mjs`）

> 注（`2616-2` 口径登记 — 已在 M0-12c 闭环）：M0-12b 遗留的已裁组件/非 `zh/en` 语种单测（如仅验证 `.github/workflows/main-push-lint.yml`、`tests/`、`mobile/src/i18n/locales/en.json` 或已裁 `zh-Hant`/`de`/`ja`/`ko`/`fr` 语种包的用例）已按下表（§2.3）全部拆删或迁移到随附简体中文 `zh.json` / 测试内联 `i18n` 资源包，桌面端测试整组零跳过；`.github/workflows/quality.yml` 已接入 `vendor-canvas-build` 与 8 分片干净检出 `vendor-orca-test`（Node 24 + `pnpm@12.18.0 run test --shard=...`）并纳入 `quality-gate` 强门禁。

### 2.2 `vendor/orca/` `XINGMANG-HOOK` 变更清单（M0-12b）

| 路径 | 上游基线状态 | 变更类型 | 负责人 | 说明与安全约束 |
| :--- | :--- | :---: | :---: | :--- |
| `vendor/orca/package.json` | `@2c4d6387` | 修改（-1 行） | G | 仅移除 `"heic-to": "1.6.7"`（LGPL-3.0），`packageManager` 完整 `pnpm@12.18.0+<sha512>` 与其余依赖零变动 |
| `vendor/orca/pnpm-lock.yaml` | `@2c4d6387` | 重生成（-8 行） | G | 在隔离环境调用 `npx pnpm@12.18.0 install --lockfile-only --ignore-scripts` 重生成；diff 仅删除 `heic-to@1.6.7` 三段记录，按第二份 YAML 文档 `packages` 键统计由 `1,349 → 1,348`（其余 `1,348` 个包及全部 32 项补丁零漂移） |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/conversion/agent-image-convert.worker.ts` | `@2c4d6387` | 修改（+51/-30 行） | G | 移除 `heic-to/csp` 导入，保留 ISO-BMFF 完整性与 `DECODE_MAX_PIXELS` 校验，改用原生 `createImageBitmap`；因原生解码 `drawImage` 已完成单次 P3→sRGB 转换，同步移除原 `heic-to` 时代的 `displayP3` 二次 `putImageData` 分支，系统不支持时抛出 `Refused('heic-unsupported')` 并导出可测函数 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/conversion/agent-image-convert.worker.test.ts` | 新增 | 新增 | G | 按 `01 §4` 与 `2562-2..5` 补齐有效 HEIC/HEIF、Display P3 单次转色、截断/超限拒止、无解码器 `heic-unsupported`、普通 PNG 透传、放弃草稿止损清理（`2562-5`）与双失败提示合并（`2562-4`）测试 |
| `vendor/orca/src/renderer/src/i18n/locales/en.json`、`zh.json` | `@2c4d6387` | 修改（各 +1 行） | G | 补全 `components.native-chat.composer.imageConversionHeicUnsupported` 中英文提示词条（不回退原始 HEIC 上传） |
| `vendor/orca/src/renderer/src/components/settings/source-control/source-control-settings-search.test.tsx` | `@2c4d6387` | 修改 | G | 移除已裁 `zh-Hant.json` 导入，改用正式 `zh.json` 覆盖中英文搜索行为 |
| `vendor/orca/src/renderer/src/components/status-bar/usage/format-compact-extra-usage.test.ts`、`usage-countdown-localization.test.tsx` | `@2c4d6387` | 修改 | G | 移除 7 处已裁 `de`/`es`/`fr`/`pt`/`ru` 静态导入，改用测试内嵌最小复数/倒计时夹具保留原全部断言（不将非 `zh/en` 语种带回产品） |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/native-chat-image-conversion.ts` | `@2c4d6387` | 修改 | G | `2562-3`：跳过全部本地失败 HEIC/HEIF（含超时/读取异常/Worker 崩溃）绝不回退原件；`2562-5`：转换/写盘前及 `attach` 前拦截已放弃草稿，清理全部未跳出占位并回收 `temp` 复制件；`2562-4`：保留转换失败提示与附加失败提示合并展示（含异步微任务提示），清提示 `null` 时保留转换失败提示并向 `attach` 暴露 `hasFailureNotice` |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/native-chat-session-attachment-drop.ts` | `@2c4d6387` | 修改 | G | `2562-5`：在 `upload` 前、`prepare` 前后、逐文件回调及远端批上传中绑定 `requestId` 订阅草稿关闭/禁用事件，放弃草稿后触发 `abortNativeChatSessionAttachmentUpload(requestId)` 中断主进程排队且清零占位；`2562-4`：先统计成功/失败再分发，向后续插入传递 `preserveNotice`，无失败且未过期时经 `stripPreserveNotice` 剥除 `preserveNotice` 并保留 `canClearNotice` 以免破坏前置提示保护回调 |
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

### 2.3 `vendor/orca/` 变更清单（M0-12c：CI 闭环与 `2562-4` / `2616-2` 收口）

| 路径 | 基线状态 | 变更行数（相对 `#2616`） | 负责人 | 说明 |
| :--- | :--- | :---: | :---: | :--- |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/uploads/native-chat-resolved-path-ownership.ts` | `#2616` | 修改（+2/-2 行） | G | `2562-4`：`stripPreserveNotice` 仅剥除 `preserveNotice`，保留 `canClearNotice` |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/use-native-chat-external-attachments.test.tsx` | `#2616` | 修改（+8/-1 行） | G | `2562-4`：断言保留 `canClearNotice`，修复 Test #3 后台 staging 未等待完导致 `2562-5` mock 状态污染的竞态 |
| `vendor/orca/src/renderer/src/components/native-chat/attachments/intake/use-native-chat-external-attachments-ime.test.tsx` | 新增 | 新增（+208/-0 行） | G | `2562-4`：独立的 4 场景 IME 组字结算前拒止/超限提示保护与纯成功清零回归测试（满足 `oxlint` 800 行上限） |
| `vendor/orca/config/scripts/worktree-storage/reclaim-release-test-caches.mjs` | `@2c4d6387` | 删除（-427 行） | G | `2616-2`：删除导入已裁 `tests/e2e/.../release-checkout-publication.ts` 的清理脚本 |
| `vendor/orca/config/scripts/worktree-storage/reclaim-release-test-caches.test.mjs` | `@2c4d6387` | 删除（-166 行） | G | `2616-2`：随对应脚本同步删除 |
| `vendor/orca/config/scripts/workflow/source-routing/pr-e2e-source-routing.test.mjs` | `@2c4d6387` | 删除（-182 行） | G | `2616-2`：仅校验已裁 `tests/e2e/` 路径路由的上游测试 |
| `vendor/orca/config/scripts/worktree-storage/reclaim-worktree-space.mjs` | `@2c4d6387` | 修改（+4/-12 行） | G | `2616-2`：移除对 `reclaim-release-test-caches.mjs` 的调度，保持外层参数签名兼容并用 `_` 前缀消除未使用变量告警 |
| `vendor/orca/config/scripts/ci/main-push-lint/ci-main-push-changed-lint.test.mjs` | `@2c4d6387` | 修改（+0/-31 行） | G | `2616-2`：移除末尾 2 条读取已裁 `.github/workflows/main-push-lint.yml` 的用例与无用 `readFileSync` 导入，保留全部 9 条逻辑校验 |
| `vendor/orca/src/main/bots/bot-failure-codes.test.ts` | `@2c4d6387` | 修改（+1/-4 行） | G | `2616-2`：移除已裁 `mobile/src/i18n/locales/en.json` 循环项，保留桌面英文词条校验 |
| `vendor/orca/src/shared/bots/bot-template-text.test.ts` | `@2c4d6387` | 修改（+1/-1 行） | G | `2616-2`：移除已裁 `mobile/src/i18n/locales/en.json` 参数化项 |
| `vendor/orca/src/main/native-chat/agent-session-wire/observations/structured-agent-session-usage-limit-switch.test.ts` | `@2c4d6387` | 修改（+1/-1 行） | G | `2616-2`：从非渲染层目录扫描清单移除已裁 `'mobile'` 目录，保留全部桌面非渲染目录守卫断言 |
| `vendor/orca/src/shared/bots/bot-app-lines.test.ts` | `@2c4d6387` | 修改（+9/-12 行） | G | `2616-2`：移除 `mobile/.../en.json`，将 `de.json` 断言迁至正式 `zh.json` |
| `vendor/orca/src/renderer/src/lib/host-copy/host-copy-text.test.ts` | `@2c4d6387` | 修改（+1/-16 行） | G | `2616-2`：移除 `mobile/.../en.json` 断言与对应无用导入，保留桌面与其余本地化用例 |
| `vendor/orca/src/main/rate-limits/providers/rate-limit-provider-error-catalog.test.ts` | `@2c4d6387` | 修改（+16/-16 行） | G | `2616-2`：移除 `mobile` 目录循环项并将 `zh-Hant.json` 迁至 `zh.json` |
| `vendor/orca/src/renderer/src/app-shell/updates/updater-message-copy.test.ts` | `@2c4d6387` | 修改（+6/-6 行） | G | `2616-2`：`zh-Hant.json` 迁至 `zh.json` |
| `vendor/orca/src/renderer/src/lib/text-generation/text-generation-host-failure-copy.test.ts` | `@2c4d6387` | 修改（+8/-8 行） | G | `2616-2`：`zh-Hant.json` 迁至 `zh.json` 并按实际简体中文译文校验 |
| `vendor/orca/src/main/cli/command-paths/windows-user-path-registry.test.ts` | `@2c4d6387` | 修改（+5/-5 行） | G | `2616-2`：`setMainUiLanguage('zh-Hant')` 切到 `'zh'` |
| `vendor/orca/src/main/ipc/agent-attachments/agent-session-attachment-upload-stream.test.ts` | `#2616` | 修改（+9/-11 行） | G | `2616-2`：将 `ja` 本地化报错用例切到随附 `zh` 资源包 |
| `vendor/orca/src/renderer/src/components/standalone-terminal/open-standalone-terminal.test.ts` | `@2c4d6387` | 修改（+5/-5 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/lib/cli/cli-user-facing-detail.test.ts` | `@2c4d6387` | 修改（+6/-6 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/lib/host-copy/host-copy-fixed-sentences.test.ts` | `@2c4d6387` | 修改（+6/-6 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/lib/host-copy/host-copy-git-codes.test.ts` | `@2c4d6387` | 修改（+10/-10 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/automations/runs/automation-run-agent-codes.test.ts` | `@2c4d6387` | 修改（+17/-17 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/automations/runs/automation-run-error-copy.test.ts` | `@2c4d6387` | 修改（+7/-7 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/github-item-dialog/load-item-details/use-github-work-item-details-pending.test.tsx` | `@2c4d6387` | 修改（+3/-3 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/settings/voice/VoiceSpeechModelRow.test.tsx` | `@2c4d6387` | 修改（+3/-3 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/terminal-pane/errors/ssh-reconnect-error-code.test.tsx` | `@2c4d6387` | 修改（+9/-9 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/native-chat/messages/diagnostics/NativeChatProviderDetails.host-copy.test.tsx` | `@2c4d6387` | 修改（+3/-3 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/settings/browser/passwords/browser-password-import-toast.test.ts` | `@2c4d6387` | 修改（+8/-8 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/settings/repository/mcp/mcp-inspection-error-copy.test.ts` | `@2c4d6387` | 修改（+11/-11 行） | G | `2616-2`：`zh-Hant` 切到 `zh` |
| `vendor/orca/src/renderer/src/components/editor/combined-diff/browse-files/combined-diff-file-tree.locale.test.tsx` | `@2c4d6387` | 修改（+13/-13 行） | G | `2616-2`：将运行期 `fr` 语种切换校验迁至随附 `zh` 资源包，保留行稳定性与原位 `addResource` 刷新断言 |
| `vendor/orca/src/renderer/src/components/settings/section-layout/SearchableSetting.search.test.tsx` | `@2c4d6387` | 修改（+155/-46 行） | G | `2616-2`：`zh-Hant` 切到 `zh` 随附包并补充 `byTargetSectionId` 独立命中与跨节同音词隔离测试条目（含同节无关对照防 `SettingsSection` 短路），保留 A→B→A 切换断言 |
| `vendor/orca/src/renderer/src/components/cmd-j/palette-results.test.ts` | `@2c4d6387` | 修改（+26/-1 行） | G | `2616-2`：保留真实 `zh` 校验，并为 `ja`/`ko` 注入测试内联 `i18n` 资源包及 `finally` 清理，保持单字符首字匹配覆盖 |
| `vendor/orca/src/renderer/src/components/settings/accounts/accounts-search.test.ts` | `@2c4d6387` | 修改（+12/-20 行） | G | `2616-2`：`de`/`ja` 迁至 `zh` 精确子关键词并保留全部英文与协议别名断言 |
| `vendor/orca/src/renderer/src/components/settings/browser/browser-search.test.ts` | `@2c4d6387` | 修改（+13/-35 行） | G | `2616-2`：`de`/`ja`/`ko` 迁至 `zh` 精确关键词并保留流式、协议及平台快捷键断言 |
| `vendor/orca/src/renderer/src/components/settings/editor/general-editor-search.test.ts` | `@2c4d6387` | 修改（+20/-54 行） | G | `2616-2`：`de`/`ja`/`ko` 迁至 `zh` 并保留图标主题门控与技术别名断言 |
| `vendor/orca/src/renderer/src/components/settings/general/general-settings-search-keywords.test.ts` | `@2c4d6387` | 修改（+40/-65 行） | G | `2616-2`：`de`/`ja`/`ko` 迁至 `zh` 并保留全部设置条件门控与端到端导航搜索断言 |
| `vendor/orca/src/renderer/src/lib/pane-manager/terminal-rendering/pane-webgl-reattach.performance.test.ts` | `@2c4d6387` | 修改（+10/-0 行） | G | `#2646` 弱引用重建队列偶发被 GC 回收修复：在 `skips a pane that closed or lost its renderer before its frame` 末尾补充对 `first.raw.webglAddon` 强引用断言，并对齐同文件其余用例在最终帧断言仍应存活面板的 `webglAddon`（未改等待时间、未删减既有断言） |
| `vendor/orca/src/main/runtime/agent-conversations/agent-conversation-send-wait.test.ts` | `@2c4d6387` | 修改（+11/-8 行） | G | `#2737`、`#2760` 两次红在 `vendor-orca-test (6)`：等结论的几条第一次读记录只给 500 毫秒，忙的机器读不完就答「没读到」。等结论的改成照同文件另两条给 60 秒（有结论马上回，不会多等）；要它超时的仍是 500 毫秒，断言没动 |
| `vendor/orca/package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`config/patches/tar@8.0.2.patch` → `tar@8.2.2.patch`、`config/patches/ws@8.23.2.patch` → `ws@8.23.4.patch` | `@2c4d6387` | 修改 | G | `#2764`：`tar` 8.1.5 及更早的版本 2026-12-29 新出六条公告，锁到 8.1.12；补丁内容没变，只有 `package.json` 入口那几行对着新版重排。锁文件由 `pnpm@12.18.0 install --lockfile-only --ignore-scripts` 重生成，只动了 `tar`。`#2766`：2026-12-30 审计又报 `tar`、`minimatch` 的新公告，`tar` 锁到 8.2.2（补丁内容没改，只改文件名），`minimatch` 的下限抬到 11.0.25（锁到 11.0.28），锁文件里另外只动了它带的 `brace-expansion`、`@isaacs/nonrecursive-glob-match`。`#2775`：2026-12-31 审计报了 `js-yaml`、`glob`、`ws` 的新公告，`js-yaml` 锁到 4.3.3，`i18next-cli` 带的 `glob` 下限抬到 15.0.14（锁到 15.0.17），`ws` 锁到 8.23.4（补丁内容没改，只改文件名） |
| `vendor/orca/src/main/daemon/providers/lifecycle/daemon-guard-ordering.test.ts` | `@2c4d6387` | 修改（只换数字） | G | `#2743`、`#2764` 两次红在 `vendor-orca-test (3)`：用例写死的进程号 9301 到 9395 会跟跑用例的进程自己撞号，产品代码从不把自己算成已退出，于是报「没停下来」。换成 9009301 起，Linux、macOS 都发不到这么大的号；断言没变 |

> 后续工作入口（`dist-orca/` 打包导出、`electron/adapters/orca.ts` 实装连接及 `M0-07` 全量去品牌）按拆分规划在后续 PR 落地。
