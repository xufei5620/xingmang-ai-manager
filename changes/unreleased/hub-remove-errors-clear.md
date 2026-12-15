## 开发

- 发版前复查第 4 块 C4-42（yoyo 12-15「全部按照推荐」）：插件页「从所有工具里移除」没卸掉的那一家，原因写在那一行下面，
  以前写上就一直不清，重装好了、在工具里删掉了还挂着。现在跟页头那条红字一样只说上一次：开始下一件事（`execute`
  包一层先清）、打开装或删的对话框（`clearNotices`）就清掉。字不变。`features/extensions/PluginsHub.tsx`，用例在
  `e2e/v2-business.test.mjs`。
