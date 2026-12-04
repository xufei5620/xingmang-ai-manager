## 开发

- Linux 首发 G1：安装包的应用图标从单张 1024px 的 `app-icon.png` 换成 `build/linux/icons/` 下 16/32/48/64/128/256/512px
  七张（`scripts/generate-app-icons.mjs` 和 `app-icon.png` / `app-icon.icns` 一起出，那两份字节不变），装到
  `/usr/share/icons/hicolor/<尺寸>/apps/`。Ubuntu 的 hicolor 主题最大只认到 512，原来那张进了 `1024x1024`，应用菜单和 Dock 找不到。
- `scripts/verify-linux-deb.cjs` 新增两道：包里至少要有 48x48 和 256x256 的应用图标；每张图标 PNG 头里的实际尺寸要和所在目录一致。
  `linux-build-config.test.cjs` 直接问 electron-builder 的 `convertIcon` 会交给 fpm 哪几张，钉住七个尺寸。
