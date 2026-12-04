## 开发

- `electron/quit-blocking-tasks.ts`、`electron/install-keep-awake.ts`：Antigravity 命令行和桌面端的安装（队列 key
  `antigravity:install:cli` / `antigravity:install:desktop`）补进退出拦截和安装防睡。原来两边都不认这两个 key：装到一半点托盘「退出」
  不拦、直接中断，重启装更新前也不问；装的时候电脑照样按设置自动睡眠，下载停在半路。退出框里的名字用首页那两张卡的名字
  （「正在安装 Antigravity 命令行」「正在安装 Antigravity」），套的是原有那句，没有新句子。同一个判断还管着开机装更新、
  闲时自动装更新和「星芒占用空间」里的清理，这几处也会等 Antigravity 装完再动。打开 Antigravity 照旧不拦、不防睡。
- `electron/install-leftovers.ts`：受信缓存的残留清理名单加 `antigravity-cli-`（Mac 上装命令行时建的；0.2.25 在 Windows 上也建在这里）
  和 `antigravity-desktop-`（只有 0.2.25 的 Windows 桌面端安装器建过），装到一半被关掉留下的安装包会被清掉。
  用户临时目录那两个前缀已随 #2276 加上。
- 接手 #2263 剩下的一半（安装失败那一半已随 #2276 合入）。
