## 开发

- Windows 上「只在 Electron 里隔离加速配置」那条冒烟漏抄了 `remove-tree` 模块，补上；`npm run test:browser` 从 `windows-test (node)` 分到单独的 `node-browser`，1.0 页面的浏览器用例多了以后两样挤在一台上会跑满 10 分钟。
