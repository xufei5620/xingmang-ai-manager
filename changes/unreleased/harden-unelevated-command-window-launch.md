## 用户

- 加固 Windows 管理员模式下打开普通命令窗口卸载命令行工具时的临时目录与启动安全检查。

## 开发

- `electron/windows-elevation.ts`、`electron/cli-uninstall-service.ts`：加固管理员模式（`trusted-only`）委托普通用户命令窗口卸载工具时的跨提权边界防护（I8、I2/T4、I14）。`launchUnelevatedCommandWindow` 写入 `xingmang-uninstall-<uuid>.cmd` 前后及异常清理前通过 `assertNoReparseComponents` 与 `findReparseComponent` 拒绝所有符号链接和目录联接，核验 `explorer.exe` 真实路径未被重定向，固定 `cwd` 为 `SystemRoot` 并以 `trustedCommandEnvironment` 净化传入及继承的环境变量；`cli-uninstall-service` 委托调用侧同步显式传入经 `trustedCommandEnvironment` 净化的环境。
- `electron/windows-elevation.test.ts`、`electron/cli-uninstall-service.test.ts`：补充跨提权边界为什么安全的英文注释说明，并新增临时目录联接/符号链接拦截、`explorer.exe` 路径重定向拦截、异常分支防联接误删以及环境变量净化的单元测试。
