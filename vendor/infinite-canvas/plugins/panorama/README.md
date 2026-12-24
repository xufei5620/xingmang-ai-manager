# 360° 全景图插件

插件名称、说明与贡献都在 [src/plugin.ts](./src/plugin.ts) 登记，节点实现在 [src/nodes/viewer.tsx](./src/nodes/viewer.tsx)。构建生成 `dist/client.js`，通过 npm 包安装。

```bash
pnpm --dir plugins/panorama dev
```

在开发页面加载后启用，修改代码后刷新页面。发布前可运行 `pnpm --dir plugins/panorama build` 与 `pnpm pack` 构建本地插件包。
