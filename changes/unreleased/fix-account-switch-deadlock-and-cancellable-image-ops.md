## 用户

- 修复从主窗口打开画布项目、点击图片「重新下载」或正在「本机变清晰」期间切换账号/登出时可能卡死 30 秒超时的问题；失效图片链接点击「重新下载」不再空等 37 秒重试。

## 开发

- `electron/canvas-window.ts` 与 `electron/main.ts`：新增 `cancelPendingClose()` 并在账号切换 `quiesce()` 时立即取消挂起的画布关闭确认；将 `canvas-host:finish-close` 与 `canvas-host:cancel-close-tasks` 从 `accountWork` 门禁中豁免（仍经 `assertTrustedCanvasSender` 校验），消除 `canvas:open-project` 与 `quiesce()` 之间的 30 秒死锁。
- `electron/ai-asset-store.ts`、`electron/ai-image-service.ts`、`electron/canvas-project-asset-manager.ts`、`electron/bootstrap/ai-services.ts`：`storeRemoteUrl` 支持 `retry?: boolean` 与 `signal?: AbortSignal`；手动 `retryDownload` 禁用 37 秒自动重试并接入 `cancelUser` / `cancelAll` / `shutdown` / `whenIdle`。
- `electron/image-upscale-service.ts` 与 `electron/main.ts`：为 `ImageUpscaleService` 补充 `cancelAll()` 与 `whenIdle()`，在切账号 `quiesce()` 及应用退出时立即终止运行中的后台放大线程与排队任务。
