## 用户

- 修复 Windows 上点「安装」装 Antigravity 命令行或 Antigravity 时提示没有管理员权限、无法装上的问题，现在不需要管理员权限也能直接装好。

## 开发

- `electron/antigravity-cli-installer.ts`、`electron/antigravity-desktop-windows.ts`：没传 `createTemporaryDirectory` 时，Windows 上的默认暂存目录改为当前用户临时目录里的 `mkdtemp`（`xingmang-antigravity-cli-` / `xingmang-antigravity-desktop-`）。原来无条件走 `createTrustedTemporaryDirectory`，要在 ProgramData 里建受保护目录并先确认管理员，而这两个安装器在 Windows 上又只许普通权限（same-user）运行，两条要求互斥，0.2.25 起 Windows 客户点安装百分之百报「当前进程没有管理员权限，无法创建受保护的安装目录」。macOS 的命令行安装照旧走受信缓存（0700、核属主）。下载后核哈希、核谷歌签名、运行前再核一次哈希都不变。
- `electron/install-leftovers.ts`：两个新前缀加进用户临时目录的残留清理名单，安装中途被关掉留下的安装包会被清掉。
- 接手 #2263 里修安装失败的那一半；同一个 PR 里的退出拦截、防睡眠另开处理。
