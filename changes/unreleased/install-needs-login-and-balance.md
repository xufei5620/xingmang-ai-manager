## 用户

- 安装和更新工具前需先登录账号；当前账号余额为 $0 时，需先充值再安装或更新。打开、卸载已安装的工具不受影响。

## 开发

- 没登录、余额为 $0 时不让装（yoyo 2026-12-13 点「不让装」，字回「装前登录字」）。主进程 `install-account-gate.ts` 按当前账号判断：没登录、余额为 $0 且没有能用的订阅（历史账号订阅额度算有余额，同首页 `homeWalletEmpty`）时，`cli:install`、`cli:uninstall` 带 reinstall、`desktop:install-codex`、`external-clients:install`、`antigravity:install` 在交给服务之前抛 `InstallAccountGateError`（日志 `install.account-gate.refused`）；余额一时读不到、开机还在恢复登录时不拦。没加 IPC 通道，`ipc.ts` 只多一个 `installAccountCheck` 选项。
- 存储桶：`desktop-package-bucket.ts` 的 `fetchDesktopBucketResource` 只在当前账号确认有余额时下安装包（`.json` 清单照旧读），否则抛 `DesktopBucketAccessDeniedError`（是 `DesktopBucketUnavailableError` 的子类，各处照旧改走官方）。Claude Desktop 工作区（1.3 GB）和 Mac Claude Code 程序包没确认有余额时不预放（跳过原因 `account-not-eligible`，不算失败、不进 30 分钟冷却）；开机那次预放先等登录恢复完。
- 界面：新手引导「准备工具」和首页工具卡的「安装」「更新」换成「登录后安装」「充值后安装」「登录后更新」「充值后更新」，点了弹登录框或打开充值；引导里点「登录后安装」登好以后回到这一步（`guide-progress.ts` 的登录交接，十分钟内有效）。删掉安装过程中「当前账号余额为 $0，安装完成后前往「个人中心」充值即可开始使用。」那句。按钮没拦住、主进程拦下的那一次不报失败、不发系统通知，只说一句再去登录或充值。
