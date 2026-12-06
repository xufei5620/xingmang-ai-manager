## 开发

- #2307 让 `codex-desktop-locale.ts` 也读 Codex 桌面端 26.1201 旁边的 `webview.asar` 目录头，可读法沿用的
  `asarMemberNames` 走的是主进程的 `node:fs`：Electron 的 asar 层把路径落在 `*.asar` 上的一律当成大小 0 的文件夹，
  这一支在正式包里一直返回空，26.1201 照样报没有中文资源（#2307 的临时探测用的是普通 node，看不出来）。
  旧版 Codex 的中文在 `app.asar` 里，透过 asar 层按文件夹列那一支认得出，所以以前没暴露。现在 `asarMemberNames`
  改用 `foreign-asar.ts` 给的未改过的 fs（Electron 里是 `original-fs`）。`foreign-asar.test.ts` 新加一条在真的 Electron
  里跑整套中文检测的用例，在旧代码上是红的。接手 Claude·win 的 #2212 里还没被 #2213 做掉的那一处。
