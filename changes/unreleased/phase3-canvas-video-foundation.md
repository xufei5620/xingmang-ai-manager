## 用户

- 视频剪辑在生成分镜、出片、画图或合成期间，可自由切换编辑或新建其他视频项目，不再整页卡住等待；原项目继续在后台运行，完成后自动更新结果。
- 作品库在画布或创作页新增、修改、删除或导入作品后会即时自动刷新，无需等待或手动重新打开。
- 图片局部重绘会在发出前按所选模型的实际能力核对，不支持局部涂抹重绘的模型会提前明确提示，避免产生不必要的费用。

## 开发

- 底座 A（Worker CSP 盲区修复，I15）：`electron/canvas-protocol.ts` 补齐 `worker-src 'self'`、16 项 MIME 映射与 `createCanvasProtocolHandler`（兼容打包 `app.asar` 经 `original-fs` 复核归档本体单链接普通文件，磁盘路径走 `assertNoReparseComponents` + `readBoundedFile`），`electron/canvas-window.ts` 切换为 `protocol.handle` 对 HTML、ES Module、Web Worker 与错误响应统一强制注入安全响应头，`electron/main.ts` 保留 `webRequest.onHeadersReceived` 文档层纵深防御兜底。
- 底座 B（流式合成与受控分片流读/原子流写，I5/I8/G20）：`electron/ai-audio-asset-store.ts` 新增 `readOwnedRange`；`electron/ai-video-asset-store.ts` 新增 `beginComposedWrite` 独占临时文件分片写入与流式盒结构核验；`src/renderer-v2/features/video-studio/{encoding,compose,compose-protocol,compose-worker,compose-client}.ts` 新增基于 `mediabunny` `CustomSource`/`StreamTarget` 与零拷贝 `Transferable ArrayBuffer` 的流式合成内核（0 处 `fetch(`，900 MB 虚拟源压测峰值缓冲 < 20 MB）。
- 底座 C（零 Node 图片模型真源、G22 蒙版拦截与视频并发去锁）：新建零 Node 依赖 `electron/ai-image-model-catalog.ts` 收口模型能力与 `Nano Banana` 别名并登记入 `scripts/verify-renderer-boundary.test.cjs`；`electron/ai-chat-protocol.ts`、`electron/canvas-image-mask.ts`、`electron/ai-image-service.ts` 统一按独立 `supportsMask` 位在付费请求前拦截不支持蒙版的模型；`src/renderer-v2/features/video-studio/useVideoStudioLibrary.ts`、`VideoStudioPage.tsx` 与 `CreatePage.tsx` 将全局单锁拆为按项目 ID 隔离的后台保活状态机，并发处理时各项目互不阻塞且独立守卫退出与换号。
- 底座 D（跨窗多模态入画布、实时推送与四方 IPC 总装，I7/I13/I15/T1）：新建 `electron/canvas-project-media-intake.ts` 支持主窗口单向 `canvas:add-project-media` 将图片/视频/音频加入画布项目（不暴露给 `canvas-host:*`）；新建 `electron/ai-asset-change-notifier.ts` 并接入 `ai-media-asset-service.ts`、`canvas-project-asset-manager.ts`、`bootstrap/ai-services.ts` 与相关处理器，变更后立即失效 5 秒快照并广播脱敏 `ai-assets:changed`，`src/renderer-v2/features/create/useCreateLibrary.ts` 防抖 120 ms 静默刷新；`electron/canvas-contract.ts` 与 `electron/canvas-preload.ts` 预置双仓 2A 开关 `timelineDock: false`、`localCompose: false`；`electron/ipc-contract.ts`、`electron/preload.ts`、`electron/ipc-channel-policy.ts`、`electron/ipc.ts` 与 `electron/ipc/handlers/{ai-library,ai-video}.ts` 四方对齐 `canvas:add-project-media`、`ai-assets:changed` 及底座 B 6 条流式媒体通道。
