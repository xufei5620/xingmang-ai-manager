<p align="center">
  <img src="packages/workbench/public/logo.svg" width="96" alt="infinite-canvas logo">
</p>

<h1 align="center">无限画布 (infinite-canvas)</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f97316?style=flat-square" alt="License"></a>
</p>

无限画布工作台源码目录（基于 MIT 开源协议引入并裁剪清理，供星芒 AI 宿主构建隔离画布渲染产物）。

## 目录结构

- `packages/shared/`：纯数据契约、画布 Schema 与插件/模型基础类型。
- `packages/plugin-sdk/`：工作台插件 SDK 与受控 UI 组件。
- `packages/model-runtime/`：内置模型执行逻辑与脚本模板。
- `packages/workbench/`：工作台与画布核心界面源码。
- `packages/server/`：本地工作区服务端。
- `apps/cli/`：CLI 入口与纯前端打包配置（`ui/`）。
- `plugins/`：内置工作台插件源码。
- `scripts/`：纯渲染隔离构建脚本（`build-xm-ui.mjs`、`xm-ui.vite.config.ts`、`xm-model-script-stub.ts`）。

## 常用命令（在 `vendor/infinite-canvas/` 目录下）

```bash
pnpm install --frozen-lockfile
pnpm -r --if-present test
pnpm run build:xm
```

- `pnpm run build:xm`：在隔离 Vite 配置下仅构建纯 UI 渲染产物并原子发布至 `dist-xm-ui/`。
- 本地开发可查看 [CLI 说明](apps/cli/README.md)。

## 开源协议

本目录上游源码依据 [MIT License](LICENSE) 授权保留，保留对应第三方许可证文件（`LICENSE`、`packages/workbench/public/icons/LICENSE-lobe-icons.txt`、`plugins/director-desk/LICENSE`）。
