## 开发

- 输入框出错时的红边框一直没显示出来：`components.css` 里普通框那条 `.xm-field input:not([type="checkbox"])` 比出错那条 `.xm-field .has-error` 更具体，红边被盖住，框下有红字、框还是灰的（注册框最明显，设置、密钥等页的输入框一样）。出错那条写到同样具体，悬停不变回灰色、聚焦时金色换成红色，跟 v4 原型 `.inwrap.bad` 一致。`ui/browser-check.mjs` 补了计算样式断言（平时、悬停、聚焦三种都是 `--bad`），旧样式上会红。出自登录注册找回界面审查第 1 条。
