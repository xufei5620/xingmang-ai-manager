## 开发

- Codex 桌面端认中文资源不再每次在主进程上同步重读压缩包目录头（0.2.27 发版前复查 D6）：`codex-desktop-locale.ts` 按文件大小加修改时间缓存
  app.asar、webview.asar 里名字带 zh-cn 的成员（26.1201 的 webview.asar 目录头约 3.9 MB，造的 6.4 MB 实测卡 52 毫秒），Codex 更新换了文件才重读；
  读的时候出 IO 错、没读满的不缓存。目录头超过 8 MB 上限照旧按没有中文算，同一份文件记一次日志 `codex-desktop.locale.asar-header-too-large`（只记文件名和大小）。
