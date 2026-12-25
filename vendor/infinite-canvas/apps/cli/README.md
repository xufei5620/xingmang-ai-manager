# Infinite Canvas CLI

CLI 提供工作台本地服务端与构建入口，通过 `workbench` 复用画布能力。项目、素材、生成记录、聊天、脚本和插件数据写入工作区目录。

## 从源码启动（在仓库根目录）

需要 Node.js 22 或更高版本与 `pnpm@12.18.0`：

```bash
pnpm install --frozen-lockfile
pnpm dev --data-dir ~/Canvas --open
```

默认工作区目录是 `~/.infinite-canvas/workspace`，默认端口是 `17371`；需要时可使用 `--port`。页面由 Vite 热更新，服务由 `tsx watch` 自动重启，页面、热更新和本地请求共用同一端口。

按 `Ctrl+C` 停止时，服务会完成已接受的写入并释放目录锁。插件导致启动异常时，退出当前服务后在原命令加 `--skip-plugins`。工作区素材可在「设置 → 本地存储」清理未被引用的文件。

## 构建

```bash
pnpm build:cli
pnpm run build:xm
```

`pnpm build:cli` 先构建 `ui/dist`，再将服务与 `shared` 打包到 `dist/index.js` 并将界面复制到 `dist/ui`。`pnpm run build:xm` 构建宿主隔离纯 UI 产物至 `dist-xm-ui/`。

## 本地插件管理

```bash
infinite-canvas plugin list --data-dir ~/Canvas
infinite-canvas plugin enable <插件ID> --data-dir ~/Canvas
infinite-canvas plugin disable <插件ID> --data-dir ~/Canvas
infinite-canvas plugin remove <插件ID> --data-dir ~/Canvas
```

插件包需包含预构建入口 `dist/client.js`（或根目录 `client.js`），插件 ID 取包名去掉作用域与 `canvas-plugin-` 前缀后的部分；安装不执行生命周期脚本。
