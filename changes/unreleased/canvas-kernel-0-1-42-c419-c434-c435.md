## 开发

- 同步画布内核 kernel-v0.1.42（xingmang-canvas #88～#90），0.2.27 发版前复查第 4 块剩下的画布三件（yoyo 12-15 回「全部按照推荐」「都分开做」），都不改字：
  - C4-19 工坊属性栏的序列名称、音频名称、字幕正文先存草稿，失焦或回车才交给时间轴：空格能打、能删空再写（删空了退回原名），改一次只占一步撤销；交回来没变的不入历史、不丢「最近导出」；关窗请求先让时间轴里的输入框失焦，刚敲的名字照样存下（`TimelineInspector.tsx` 的 `DraftTextField`、`timeline-store.ts`、`App.tsx`）。
  - C4-34 分镜模板面板不再压住时间轴工具栏右边那排按钮（缩放、分镜模板开关、全屏、保存原片）：共屏时放在时间轴上方，上方不足 240px 或全屏时从工具栏下方开始（`timeline-dock-types.ts` 的 `resolveDirectorPanelInset`、`TimelineDock.tsx`、`AiDirectorBar.tsx`）。
  - C4-35 图层合并确认的「变化像素」、调色直方图的「N 个采样像素」按中文格式写；新加 `locale-formatting.test.ts` 扫内核里不带语言的数字、日期格式。
