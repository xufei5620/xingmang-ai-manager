## 用户

- 修复 Mac 版准备在后台自动安装新版本前，若刚好唤醒电脑、打开窗口或开始使用软件，仍可能被自动关闭重启的问题。

## 开发

- `electron/update-install-prompt.ts`：`considerIdleInstall` 在异步 `refreshServiceStatus`（最长等待 3 秒）返回后、真正写入 `backgroundInstall` 并触发静默安装前，完整二次复核 `idleVersion` 的全部空闲安装前提（电脑空闲或锁屏、窗口隐藏、无安装队列/CLI 工具/网络加速/视频生成/界面活跃任务、自动更新与免密码后台安装仍开启且未被其他路径抢先尝试）；若等待期间状态已变化则重置 `idleTried` 并重新排入轮询，避免当面关掉重开并在新进程里自隐藏（#1380）。
- `electron/update-install-prompt.test.ts`：补齐服务状态刷新等待期间打开窗口、唤醒电脑、安装队列/CLI 工具/网络加速/视频/界面变忙以及远程关闭免密码安装或关闭自动更新时的中止与恢复重试单测。
