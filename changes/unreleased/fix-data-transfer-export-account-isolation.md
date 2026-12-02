## 用户

- 修复「迁移到新电脑」带作品导出期间选择文件夹时若发生站点或账号切换可能串号导出的问题，并将导出/导入对话框绑定到当前窗口。

## 开发

- `electron/ipc/handlers/data-transfer.ts`、`electron/ipc.ts`、`electron/main.ts`：
  - 将 `chat-history:export-text`、`data-transfer:export`、`data-transfer:import` 的原生文件/目录对话框绑定到触发窗口（`BrowserWindow.fromWebContents(event.sender)`），弹窗期间以模态锁住主窗口。
  - 新增 `worksTransferForSite` 选项并在选目录前锁定当前站点的具体 `AccountWorksTransfer` 实例、记录 `{ userId, siteId, revision }` 快照；选目录后将实际作品导出放进 `accountWork.run()` 并二次校验身份未变更（避免弹窗期间挂住 `quiesce()`，同时彻底阻断跨站点/跨账号串号导出）。
