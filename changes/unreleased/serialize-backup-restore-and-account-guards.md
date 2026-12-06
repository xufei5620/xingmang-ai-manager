## 用户

- 恢复工具配置备份或切换账号来源回滚时，不再与后台线路自动切换、配置补齐相互覆盖；开机恢复登录与切换账号期间打开备份迁移或检查页也更稳妥。

## 开发

- 新增 `SystemService.restoreConfigBackup`（`electron/official-credential-service.ts`），将磁盘 `backupStore.restore`、配置归属登记（`adoptRestoredConfigLocked`）与官方账号标记及 Codex 技能对齐（`alignRestoredAccountSourceLocked`）收进单次非可重入 `serializeConfigWrite` 临界区原子执行，接入 `backups:restore` 与 `config:switch-account-source` 回滚分支，并在 `ConfigBackupStore.restore` 前后同步推进 `noteToolConfigWrite` 失效读缓存。
- 将 `electron/ipc-channel-policy.ts` 中的 `backups:list`、`backups:create`、`backups:inspect`、`backups:restore` 与 `diagnostics:run`、`diagnostics:check-connection`、`diagnostics:check-external-connection` 调整为 `account: 'scoped'`，保留未登录离线可用性，同时在开机账号恢复中等待恢复落定，并在换账号 `quiesce()` 时排空在途恢复。
