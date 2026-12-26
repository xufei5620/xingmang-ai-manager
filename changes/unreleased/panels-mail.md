## 开发

- 1.0 每日邮件汇报（M1-13）：画面在 `xingmang/panels/pages/mail/`，接主程序的页面在 `xingmang/panels/host/pages/MailPage.tsx`，
  主进程在 `electron/mail/`（只读收信、解码、本机过滤、整理、回信草稿、翻译、提醒、加密保存），远程开关 `mail-digest`。
  通道、preload、页面和主进程组装都写好了，模型入口跟 Bot、自动任务共用一份；主进程还没登记这个服务，客户现在看不到入口。
