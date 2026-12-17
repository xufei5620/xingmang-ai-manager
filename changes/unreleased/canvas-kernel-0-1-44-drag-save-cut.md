## 用户

- 画布中拖动节点更加流畅，节点较多时不再卡顿；保存完成前状态栏显示「待保存」，保存成功后才显示「已自动保存」。
- 按住 Ctrl 拖动剪断连线时，如切换窗口或操作被中断，本次剪线即取消，不会误剪连线。
- 项目中心的新建、重命名、复制、归档对话框关闭后，键盘焦点回到原按钮。
- 模板目录中含剧本解析的模板，预计请求次数按最多两次文字请求计算，与运行前检查一致。

## 开发

- 同步画布内核 kernel-v0.1.44（xingmang-canvas #93，接手 Codex 的 #92）：工具栏「运行」、节点「运行到这里／从这里运行」、确认框二次核对、待上传素材判断统一走 `runtime/prepare-editor-run.ts`；`dramaParseMaximumRequestCount` 挪到 `library/drama-parse.ts`，模板估算按 2 次文字请求算；拖动中不逐帧序列化（`persistence/use-canvas-save-motion.ts`、`createCanvasSaveRevision`），松手或 800 毫秒落一次本地草稿检查点，宿主确认前状态写「待保存」；剪线只认开始的那个指针，失焦、取消、指针被收回即结束（`editor/cut-stroke.ts`）；项目弹窗 Tab 不出框、关后焦点回到打开它的按钮；删掉没人引用的 `runtime/candidates.ts`。不改宿主契约、工程格式和宿主通道，不加界面字。
