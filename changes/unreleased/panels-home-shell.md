## 开发

- 1.0 新界面的样板：`xingmang/panels/` 有了窗口外框、左侧栏、首页和首页上的菜单、弹窗，只用示例数据，还没接进主程序，现在的界面和安装包都不受影响。
  `npm run panels:preview` 打开看，`npm run panels:compare` 跟界面稿逐点比对。
- 新门禁 `scripts/verify-panels-boundary.test.cjs`：新界面只许引入 React、自己和 `xingmang/core` 的类型，不许直接联网、碰宿主桥、读写浏览器存储或出现密钥。
