## 开发

- 同步画布内核 kernel-v0.1.39（xingmang-canvas #78～#87，#83 只动那边的桌面构建副本），0.2.27 发版前复查第 4 块画布那几件（yoyo 12-14 回「第四块字全按推荐」「前面节点书面」「这些都要放进0.2.27」）：
  - C4-01 工坊「保存原片」时长核对放到半帧，生成的视频不再被拦成「时间槽与原片时长不同」（`timeline/local-export-adapter.ts`）。
  - C4-02「分镜模板」第 2～4 镜接上一镜画面的连线排在本镜画面之前；只收一张图的视频模型不连上一镜；时长低于模型最短时按模型最短整数秒（`timeline/director-storyboard.ts`）。
  - C4-23 时间轴帧率写「每秒 N 帧」，不再显示 fps（`TimelineDock.tsx`、`TimelineInspector.tsx`）。
  - C4-21 分镜模板配乐轨写明「配乐占位：…（未选音频）」（`CanvasTimelineDockHost.tsx`）。
  - C4-11 工坊不能合成时按钮一律叫「保存原片」，存不了置灰并写明原因（`TimelineDock.tsx`、`workshop-readiness`）。
  - C4-22 运行前检查几句改书面说法、不写「上游」：「已修改的 N 个节点及其前面所需的节点」「选中的 N 个节点及其前面所需的节点」「前面连接的节点已跳过，此节点随之跳过」「生成节点缺少提示词，请填写提示词或连接文字节点」「此节点的视频生成方式与当前来源不一致，请重新检查」「正在计算预计费用」（`run-preflight.ts`、`run-quote.ts`）。
  - C4-09 关画布确认框：「停止本地任务不会取消已提交的视频，服务端仍会生成并扣费。已提交的视频会自动取回，存入本项目素材库。」（`CanvasCloseDialog.tsx`；「自动取回」由桌面 #2415 兑现，已合）。
  - C4-33 一句话创意不足四句时，补位描述只进画面提示词，不当字幕（`director-storyboard.ts`）。
  - C4-28 宿主推 `run-download-held` 时，停止的节点也放「重新下载」（`App.tsx` 的 `offerHeldImageDownload`、`runtime/download-recovery.ts`）；桌面主进程那半在 #2421。
