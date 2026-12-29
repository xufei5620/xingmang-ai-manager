## 用户

- 选了 Google 账号、但 Antigravity 仍在使用外部配置时，不再显示为已切换，并说明怎么处理

## 开发

- X-331 复核 Antigravity 设置处理（`electron/antigravity-service.ts`、`electron/antigravity-config-file.ts`），补齐两套安装包的回归用例。
- 预览页的浏览器用例开页面前调大资源记录上限（`e2e/panels-overlays.test.mjs`），机器忙时也找得到页面自己的 React。
