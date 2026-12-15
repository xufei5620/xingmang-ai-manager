## 开发

- 接手 #2314（Antigravity 12-06 开），只留恢复排队那一半：新增 `SystemService.restoreConfigBackup`（`electron/official-credential-service.ts`），把写回磁盘（`ConfigBackupStore.restore`）、登记来源（`adoptRestoredConfig`）、对齐官方记号和 Codex 技能（`alignRestoredAccountSource`）放进同一次 `serializeConfigWrite`。以前写回磁盘不排队、后两步各排各的，线路跟随、开机补设置、画图工具登记能插在中间改同一份配置。里面两步传 `alreadyLocked` 不再自己排队（这条队不可重入）。`backups:restore` 和 `config:switch-account-source` 失败回滚都改走它；`ConfigBackupStore.restore` 前后各调一次 `noteToolConfigWrite`，首页 3 秒读缓存当场作废（T10）。
- 原 PR 另一半没收：把 `backups:list/create/inspect/restore` 和 `diagnostics:run`、`diagnostics:check-connection`、`diagnostics:check-external-connection` 改成 `account: 'scoped'`。scoped 的通道换账号时要等它跑完，跑完发现账号换了就报「账号刚刚切换，请重试」：检查页的检测和连接自检在登录、换号那一下会卡住或报这句，已经写回磁盘的恢复也会被说成失败。
- 给客户看的那句并进 `fix-v2-request-guards-and-dialog-busy.md` 的「## 用户」（0.2.27 更新说明超 60 句，yoyo 2026-12-14 回「说明并句照办」）。
