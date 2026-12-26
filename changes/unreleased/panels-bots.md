## 开发

- 1.0 新界面接上 Bot：文件整理、每日资讯、自己建。页面在 `xingmang/panels/pages/bots/`，主进程在 `electron/bots/`，接口在 `xingmang/core/companion-contract.ts`，设计在 `docs/1.0/15-companions.md`。
- AI 不带工具、不碰文件：读哪些文件、哪些网站由客户勾选，搬动文件要客户确认，能还原。客户没点、没设定时就不请求模型。
- Windows 上带隐藏、系统属性的文件不列出来：`electron/windows-hidden-files.ts` 问系统，`electron/bots/` 自己不启动程序。
- 没人看着的几个领域共用一个模型入口和 60 秒计数器：`electron/bootstrap/ui-domains/unattended.ts`。
