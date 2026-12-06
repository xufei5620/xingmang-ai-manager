## 开发

- Codex 桌面端 26.1201（Windows 26.1201.5006.0、Mac 26.1201.41126）把网页界面从 `app.asar` 挪进了旁边单独的
  `webview.asar`（Codex 自己也是旁边有这个文件就只从它里面读界面），中文词条在 `webview/assets/locales/zh-CN.keys.<哈希>.js`。
  `codex-desktop-locale.ts` 原来只在 `app.asar` 里找中文词条，新版上一直报没有中文资源：#2268 的默认中文补丁不打、
  首次打开不替客户写中文、配置框里报「当前安装版本缺少完整中文资源」、「启用中文界面」报错。现在 `app.asar` 旁边有
  `webview.asar` 时也读它的目录头（同一个文件夹只读一次），只认 Codex 会读的 `webview/` 底下那份。
  GitHub 干净 Windows、Mac 机器上真装官方 26.1201 核过（临时探测工作流，已删）。
