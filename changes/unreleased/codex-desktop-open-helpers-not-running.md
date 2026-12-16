## 开发

- Windows 从星芒「打开」Codex 桌面端前判断它开没开着，只认包里 `app` 下 Codex 自己的程序，不再把 `app\resources`
  下留在后台的小工具（沙盒服务、电脑控制的 `node_repl`、命令行 `codex.exe`、`rg`，有的还是上一版包留下的）算成
  「已经开着」。以前碰到这些就只叫窗口、不带中文补丁也不走代取，新起的 Codex 是英文（2026-12-17 无影云电脑上 0.2.27 测试包，Codex 26.1212.5555.0）。等窗口出来那一步同样只等 Codex 自己。
  `codex-desktop-service.ts` 的 `isCodexDesktopAppExecutable` / `parseCodexDesktopSessionProcessIds`。0.2.26 起就是
  这样判断的，不是 0.2.27 新出的。
