## 开发

- 补齐对话界面所需的契约与 3 个纯编号文件改动接口（`getFileChangeDiff`、`openFileChangeInSystemApp`、`revealFileChangeInFolder`），支持步骤活动、文件改动预览与 `diffAvailable` 标记、共享白名单安全打开降级、细粒度权限审批卡片（`showCommandReasons`、必选 `approval` 与 `complete`、`networkHost` 与 `previewDiffTruncated`）、计划退回终态事件、中止/中断附带 `fileChanges` 与 `hasProgress` 区分、旧对话分段读取与不含子智能体标注。
- 同步更新接口清单（117 项）、原生对话共享错误码与动作提示全集（新增 `continue` 与 `FILE_CHANGE_DIFF_UNAVAILABLE`，移除 `TOOL_EXITED`/`APP_RESTARTED` 可重试标记）、离线模拟服务与契约测试，不改动桌面主进程及运行入口。
