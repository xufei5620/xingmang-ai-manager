## 用户

- 已下载的版本不够新时，可以直接重新检查。

## 开发

- #2611：自动更新在收到候选更新后先复核最新最低版本要求，避免目录暂时滞后时提前下载不够新的安装包，并提供单轮有上限的补查机会；保留关闭自动更新、用户取消、降低或撤回最低版本及回退流程。
- 2610-2：`applyServiceStatus` 补充覆盖 `available` 与 `cancelled` 阶段并保留 Linux 系统安装器检查入口；在下载落地后低于最新最低版本（`acceptDownloadedUpdate`）以及在途 `check` / `refreshDownloaded` 期间最低版本升高时触发有上限的单轮防循环补查。
- 2610-3：`applyServiceStatus` 后台补查失败改由 `reportBackgroundError` 上报并保留已下载安装包；`scheduledCheck` 撞上在途手动 `check` 时等待结果并保留自动放量判定；`download` 在量盘之前对同版本在途请求去重共享。
- #2617：新增 `UpdateSnapshot.installHandoffLocked` 精确标识交接锁定态；统一 `VersionCard`、`Shell`、侧栏、底栏与首页更新气泡在包低于 `requiredVersion` 时的展示与操作，下载中保持「正在下载」与进度，查完仍未就绪提示可继续使用，并统一失败隐藏与按钮文案规则。
