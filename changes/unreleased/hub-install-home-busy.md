## 开发

- 发版前复查第 4 块 C4-43（yoyo 12-15「全部按照推荐」）：插件页安装框里没装那个工具时的「前往首页安装」，装到一半也能点，
  点了直接把正在装的框关掉，绕过「忙时不让关」。现在它跟别的选项一起灰着（`HubToolPicker` 的 `disabled` 也管它），
  安装框给它的回调也先看有没有事在做。字不变。`features/extensions/PluginsHubDialogs.tsx`，用例在
  `features/extensions/PluginsHub.test.tsx`、`e2e/v2-business.test.mjs`。
