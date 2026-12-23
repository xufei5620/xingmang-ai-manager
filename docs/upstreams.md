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

## 2. `vendor/orca/`（预留占位 · M0-12b 按方案 A 引入）

- **上游来源**：`stablyai/orca`
- **计划固定版本 / Commit SHA**：`v1.4.316` @ `2c4d6387ff75d332e5c5189f6b1e575cd877dfef`
- **许可证**：MIT License（完整保留 `vendor/orca/LICENSE`）
- **独立工具链**：Node 24 + `pnpm@12.18.0`（32 个 `patchedDependencies`）
- **主控已批复裁剪口径（`#2562` 方案 A）**：保留 `src/**` 内全部上游单测以支持 `pnpm run test`；剔除 `mobile/`、`cloud/`、`docs/`、`tests/`、`examples/`、`Casks/`、`.github/`、`.claude/`、`.husky/`、`resources/onboarding/feature-wall/`、非 `zh/en` locale 与 `config/reliability-gates.jsonc`。具体导入清单与 `XINGMANG-HOOK` 台账将在 `M0-12b` / `M0-12c` PR 同步回填。
