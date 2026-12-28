## 开发

- 每日邮件断开后，清理被占用的文件可以重试，其他邮箱仍可使用。相关位置见 `electron/mail/mail-service.ts`、`mail-history.ts`、`mail-records.ts`、`xingmang/panels/host/pages/mail-controller.ts` 和 `MailReader.tsx`。
- 校时期间重开或切换账号也会复核保留期，校回后优先显示当天汇报。整理记录不可读时参考已收信的时间，跨日后待确认的旧信只在客户点「重新分析」后发送。
- 补充 `electron/mail/mail-facts.test.ts` 的回归断言。
