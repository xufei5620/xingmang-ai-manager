## 开发

- 1.0 隔离桥补到 70 条通道（文件改动预览、打开、定位），发送消息必须带发送编号 `clientRequestId`，计划确认可以回答；主进程不再手抄界面类型，由 `scripts/sync-ui-contracts.cjs` 从 `xingmang/core` 一次抄全，用例逐份核对。
