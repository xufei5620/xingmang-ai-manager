## 用户

- 首页不再显示 OpenCode。已安装的 OpenCode 保留不动，星芒不再为其提供安装、更新、线路切换和密钥同步。

## 开发

- OpenCode 下架（yoyo 2026-12-06 先说「OpenCode用的人很少，这个去掉吧」，再在「只停同步 / 整个下架」里回「整个下架」）：
  首页卡片、配置弹窗、检查页那一行都没了；星芒不再检测、安装、更新、打开它，也不再替它换线路、跟着换密钥、跟着换账号。
  已经装着的 OpenCode 和它的配置（`opencode.json`、`auth.json`）不卸不删、一个字不改。
- 做法照 Gemini CLI 下线：`ExternalToolId` 里还留着 `opencode`（本机存的老数据还要认得），`external-client-contract.ts`
  新增 `retiredExternalToolIds` / `isActiveExternalToolId` / `ActiveExternalToolId`，`externalToolIds` 只剩 WorkBuddy、Claude Desktop。
  `external-clients:install` / `cancel-install` / `launch`、`config:configure-external-tool`、`diagnostics:check-external-connection`
  收到 `opencode` 一律「未知的外部客户端类型」，不交给服务。
- `external-client-runtime.ts` 每一轮检测只看还在管的两家：Windows 盘点脚本不再找 OpenCode 的卸载记录、不再为它核签名，
  `Get-Process` 少一个名字；Mac 上装着 OpenCode 也不再读它的 Info.plist、不再跑 spctl。换线路、换密钥、换账号跟着改的那几处
  都从检测结果出发（`external-client-route-service.ts`），检测结果里没有它就不会再碰它的配置。上次检测结果文件
  （`external-client-snapshot-cache.ts`）里老版本存下的 OpenCode 那一行读的时候丢掉，不因此整份作废。
  认 OpenCode 的写配置、Mac 安装、存储桶下载代码留着没删，只是走不到。
- 往存储桶同步 Mac 版 OpenCode 的 `sync-opencode-cos` 工作流、`scripts/sync-opencode-cos.cjs` 和它的测试删掉（同一版里 #2298
  刚把它改成读 `SHA256SUMS`）；同步告警不再认这条工作流，`xingmang/offline/opencode/latest.json` 移出可覆盖清单，桶里已有的文件不动。
- 界面：`registry/clients.ts` 拿掉 OpenCode，首页卡片次序、`OpenCodeIcon` 跟着去掉；渲染层展示客户端时本来就只认注册表里的，
  老数据里的 OpenCode 那一行不会出现。首页检测中那一行、切换账号窗口的说明、教程「Mac 上装桌面端」里点名 OpenCode 的字照
  yoyo 2026-12-06 回的「下架改字」改掉，更新说明那一句同时定的。
