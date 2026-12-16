## 开发

- Electron 45.4.1 升到 45.7.0（Chromium 156.0.8078.129、Node 24.23.0，V8 仍是 15.6）。0.2.27 原定停在 45.4.1、留到 0.2.28 开头先升（CHANGELOG 0.2.27
  那节有一句记录），yoyo 2026-12-16 定这一版也升。挑 45.7.0 是因为 `docs/RELEASING.md` 的规矩是不能落后同一大版本最新版两周：
  45.7.0（12-09 出）是 45 现在的最新版；只挑已经出满两周的 45.6.0（12-02 出），45.6.1（12-03 出）12-17 一满两周就又落后。
  electron 自己的依赖没变，锁文件只改 electron 一条。
- 45.5 ~ 45.7 里跟我们有关的上游改动（从 electron 仓库 v45.4.1..v45.7.0 的提交标题里挑的）：两大批 Chromium、V8、ANGLE、Skia 等
  安全回补（electron/electron#56151 109 处、#56260 84 处）和 Chromium 156.0.8078.109 / .114 / .129 三次跟进；Windows 上星芒自己是被
  「新进程组」方式起来时，它起的终端和子进程不再继承「忽略 Ctrl+C」（#56198，推测：从星芒打开的命令行工具里按 Ctrl+C 打断不了，
  可能就有这一种，没在真机核过）；V8 代码缓存的源码哈希改走 BoringSSL（#56248，主窗口和画布的两个自有协议都开着 `codeCache`，大脚本读写缓存更快，
  推测开机略快）；zstd 回补（#56134）。
- 升之前照惯例读了 Linux zip 的中央目录：45.7.0 的 x64、arm64 都是 0644/0755。`scripts/linux-payload-modes.cjs` 的收紧照留，只改注释里的版本说明。
- 沙箱里用 45.7.0 跑了上次升级时的三个探针，结果和 45.4.1 一样：侧栏账号卡真鼠标点得进（把 #1574 的 `no-drag` 撤掉的对照组整张点不进，
  这条规则仍然需要）；窗口没焦点时页面 `navigator.clipboard.writeText` 被拒、主进程 `clipboard.writeText` 照常；代理指向没在听的端口时
  `session.fetch`、`net.request` 报的都是只有 `message` 的普通 `Error('net::ERR_PROXY_CONNECTION_FAILED')`。
