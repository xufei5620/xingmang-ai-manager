## 开发

- 修复按住页面控件期间新落位的 Toast 提示条拦截松开点击导致按钮不触发的问题（`feedback.tsx` 新增 `bindToastPointerPassthrough` 与 `components.css` 穿透态规则），补充单测、浏览器回归用例及 `#2664` CI 重跑台账记录。
