## 开发

- 画布运行进度（节点阶段、进度百分比、排队）为省写盘攒在内存里，最多等 2 秒才写（`CanvasRunStore` 的延迟写，定时器 unref 不挡退出），退出时还没到点的那一段会丢。`CanvasRunStore.flushDeferredWrites` 早就有但没人调：现在运行服务多一个 `flush()`，`createRealmBusinesses` 多一个 `flushCanvasRuns()`（各站点一起刷，一个站点写不成不拦别的），`main.ts` 的 `prepareToQuit` 跟聊天记录、剪贴板那几样一起等它。接手 Antigravity #2531 的 P1-20；不加通道、不改界面。
