## 用户

- 无限画布升级为一体化创作工坊：底部新增可收放的成片时间轴（极简成片条、共屏精剪、全屏多轨精剪），支持多镜头编排、字幕轨与配乐轨编辑，可用分镜模板生成动态分镜预演（不调用模型、不扣费）；剪辑随项目自动保存，可按帧修剪、切开和滑移镜头。
- 原视频剪辑页顶部新增「在创作工坊中打开」入口，可将已有视频工程一键无损带入创作工坊继续精剪，同时完整保留原视频工程与剪辑页，不影响原有习惯。
- 对话页与作品库中的视频和音频均可直接「添加到画布」，一键放进已有或新建画布项目中继续使用。

## 开发

- Lane 4C（桌面端持久化、老数据无损迁移与流式导出桥，I5/I7/I8/I15/G17/G20）：`electron/canvas-project-package.ts` 按契约 1 增补顶层 `sequences` 与 `activeSequenceId` 白名单及数值/路径/敏感键校验，并在 `electron/data-transfer-canvas.test.ts` 覆盖整机搬家双向往返；新建 `electron/video-studio-to-canvas-migration.ts` 实现 `video-studio` v1 工程无损转 `PersistedWorkflowV2`（强制保留 `requestId`/`unconfirmed`/`unrecorded`/`borrowed`/`trimStart`/`trimEnd`/`music.assetId`/`exported.assetId`，绝不删改原工程）并四方接通主窗 `canvas:open-video-project`；`electron/canvas-contract.ts`、`electron/canvas-preload.ts` 与 `electron/canvas-window.ts` 点亮 `timelineDock: true`、`localCompose: true`，上线 5 条极窄受控 `canvas-host:*` 本地流式读写/导出通道并接入 G17 `runningRestartWork()` 退出拦截与主窗 `ai-assets:changed` 实时广播。
- Lane 4D（主窗口统一创作入口、多模态入画布与流式合成接线，决策 5A）：`src/renderer-v2/features/create/{canvas-intake.tsx,CreateLibrary.tsx,CreatePage.tsx}` 与 `features/chat/{ChatVideo.tsx,ChatPage.tsx}` 打通视频/音频添加到画布与视频工程顶栏「在创作工坊中打开」（完整保留 `VideoStudioPage` 1 小版本平滑兜底）；`src/renderer-v2/features/video-studio/useVideoStudio.ts` 优先接入 Phase 3 零拷贝分片流读/原子流写合成管线并在取消/异常/卸载时自动 `abortVideoStudioExport`；同步更新 `src/renderer-v2/testing/{app-fixture.tsx,app-check.mjs}` 覆盖端到端回归。
- 2A 官方内核同步：`canvas-v2/` 与 `canvas-v2/KERNEL_SOURCE.json` 通过 `sync-canvas-kernel.mjs` 完整同步自上游 `xingmang-canvas` `kernel-v0.1.24`（`81170c5`，xingmang-canvas #70 接手 #69 后合进 main 自动打的标签，1,170 文件 SHA-256 对齐），涵盖契约 1 `sequences` Schema、OpenCut 双 Store（60fps 独立播放头 + 40 步 Undo/Redo + 联动方式与镜次切换 + 低配 L1 LRU）、三态 `TimelineDock` + `TimelineMonitor` + `TimelineInspector` + 分镜模板侧栏 `AiDirectorBar`（受 `timelineDock` 门控）、契约 2 流式导出适配器（0 `fetch(`）与 G22 `supportsMask` 模型真源对齐。
- 接手（云端，#2346）：#2343、#2344 合成一个 PR；内核里悬浮监视器降到画布顶栏下面一层、空序列不自动弹出，修好 #2344 上 Windows 打包检查 1024×768 下「导出工作流」被盖住；按 yoyo 2026-12-11 回的「分镜模板」「叫创作工坊」「中文专业词」改字；合进 #2349 后 `VideoStudioPage` 的「不在前面就不画」挪到所有 hook 之后，切换视频不再报 hook 个数变了。
