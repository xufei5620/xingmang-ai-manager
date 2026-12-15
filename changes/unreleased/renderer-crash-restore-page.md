## 开发

- 主窗口界面进程中断（`render-process-gone`）后自动重新加载，一分钟里第一次带 `recovered=<退出原因>` 回原页面：
  `renderer-crash-recovery.ts` 的 `reload(restore)` 只在一分钟里第一次自动重载时给出原因（经 `rendererRecoveryReason` 只留小写单词），
  第二次、询问框里点的、重新打开窗口补的照旧回首页，免得反复崩在同一页；`main.ts` 的 `resolveMainWindowUrl` 拼进地址并记一行
  `renderer/process.gone.restore-page`。界面 `features/app/renderer-recovery.ts` 读一次后从地址里去掉，按托盘省内存重开那套
  `restoredBoot` 走：回到 sessionStorage 记的那一页、开机提示和开机检查不再来一遍，角落挂「界面已自动恢复」
  （「复制给客服」带中断原因，同时记成帮助框的「最近一次出错」）。以前回首页、什么都不说，客户以为聊天记录没了
  （12-14 客户「对话框突然消失」，yoyo 12-15「崩溃回原页」赶进 0.2.27）。画布窗口、「界面无响应」里点「重新加载」不变。
