## 用户

- 修复 Windows 普通权限下一键安装 Antigravity 命令行和桌面端会因权限不足失败的问题，并在安装期间补齐防自动睡眠、退出拦截与临时目录清理。

## 开发

- `electron/antigravity-cli-installer.ts` 与 `electron/antigravity-desktop-windows.ts`：Windows 仅在 `same-user` 模式下运行，默认临时目录改为在当前用户 `os.tmpdir()` 下 `mkdtemp`（`xingmang-antigravity-cli-` / `xingmang-antigravity-desktop-`），不再无条件落到需要管理员权限的 `ProgramData` 受保护缓存；macOS 仍沿用 `createTrustedTemporaryDirectory`（`0o700` 与属主校验）。
- `electron/antigravity-service.ts` 与 `electron/system-service.ts`：透传并接入 `createInstallTemporaryDirectory`。
- `electron/quit-blocking-tasks.ts`、`electron/install-keep-awake.ts`、`electron/install-leftovers.ts`：补齐 `antigravity:install:cli` / `antigravity:install:desktop` 的退出确认与安装防睡，并将 Antigravity 临时目录前缀加入残留清理清单。
