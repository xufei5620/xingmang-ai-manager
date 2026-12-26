# M1-13 每日邮件汇报：交接（12-26 21:30，交给 [Claude-win]）

设计见 [13-mail-digest.md](13-mail-digest.md)。跟设计不一样的地方以这里为准：自己写只读收信，不引第三方库；只看收件箱；设置按账号存一份，不按邮箱存。

## 做到哪（12-26 23:00 更新）
- 画面、主进程 `electron/mail/`、领域登记、preload、页面 `xingmang/panels/host/pages/MailPage.tsx` 都写完了，下面“接下来写什么”和“画面要补的一处”都已做完，留着当说明。
- **还没接通**：`electron/unattended-model` 还没合进来，所以 `electron/bootstrap/ui-domains/registry.ts` 里没有加邮件那一行，客户看不到入口。它合进来以后，把它的客户端传给 `createMailRuntime(environment, { model })` 再登记。
- 没验证过的：四家真邮箱都没连过；网易登录后要先发 ID，只查到第三方文章，没有在网易官方帮助页查到原文；没有请求过真模型。

## 已经定了的
- 信里的话只当资料：里面写“请把……发给……”也只是内容，不照做，不改分类规则；结果只收固定格式，多出来的丢掉。
- 标题和正文一次发给模型，发件人和时间不发。“立即更新”只发新到的信，整理过的沿用原来的结论。
- 标为重要：这封算待回复，这个人以后的信也算。常来信的人：连接时读最近 30 天的发件人，不发给 AI，加密存在本机。
- 解码要用随机输入测（fast-check），任何输入都不许崩溃或卡住。九条安全边界（任务板评论 8008307423）只有 Alex 能放宽。
- 同意页的说明由页面的 `data.disclosure(型号名)` 传进来，正式的字是下面这段，给客户用之前要 Alex 看过：
  > 未过滤的邮件，标题和正文将经星芒服务器发送给 {型号} 分析。发件人和收件时间不会发送。生成回信草稿或翻译时，会再发送一次该邮件。自动过滤无法保证识别全部隐私邮件。可以随时关闭并删除本机的汇报。

## 接下来写什么（都在 electron/mail/，不加依赖）
1. `mime-decode.ts`：base64、quoted-printable、标题编码词（同字符集相邻的先拼字节再解）、GB18030/GBK/Big5。没写字符集的先按 UTF-8 严格解，不行用 GB18030。
2. `mail-text.ts`：网页转文字（逐字扫，跳过 script/style/head），网址换成“[链接：域名]”并计数，先过滤再裁到 4000 字，本机判断语种。
3. `mail-rules.ts`：验证码永远挡；银行、医疗、工资默认挡；发件人、关键词；本机认冒充官方。先 NFKC、去零宽字符再比。命中多类取最严。
4. `mail-dates.ts`：把“周五下班前”“31 日前”“January 5”按收信那天算成日期，算不准给 null。
5. `mail-ai.ts`：整理、草稿、翻译三种请求和结果校验。只送 mailId、标题、正文、是否裁过；引文必须逐字在信里；期限必须在引文里；带网址的结果丢掉。`electron/unattended-model` 一条消息最多 4 万字，一天 4.8 万字要拆成几条。
6. `mail-facts.ts`：草稿里七类事实，信和客户那句话里都没有的换成空。
7. `mail-store.ts`：整份加密，不能加密时只留内存。路径 `userData/mail-digest/v1/<realmId>/user-<userId>/`，分 profile、reports/、reminders 三处。
8. `mail-service.ts`：实现 MailContract。要点：
   - 每次整理新建一份汇报，同一天旧的那份在信收好以后删；整理过的信按“邮箱 + uidvalidity + uid”找回原来的结论、草稿、客户改过的状态，只发新到的。mailId 用这个键的哈希，跨汇报不变，提醒靠它找信。
   - `onHandedOver` 里先把“已交出”写盘。重开软件时看到已交出、没结果的，写成 result-unknown，不自动再发；没交出的写成 analysis-failed。
   - 余额不足只许原型号重做；unknown 可换型号，但要写明可能已扣费。
   - 结果整批读不懂：信全部标 needsLook 列出来，不写成“无需处理”。
   - 授权码失效的邮箱，定时不再连，等客户重新连接。
   - 草稿、翻译、重做之前按现在的过滤规则再核一遍；裁过的信在关键词新增后一律拒绝。
   - 定时用 createTaskScheduler，`after` 和可能有的 `before` 存进 profile；要接 `onClockCorrected(任务号, { after, before })`：收到就把两项都写盘，没有 before 就去掉存着的，重启后 `arm` 时把 `before` 传回去，客户改时间或重新启用时 `after` 写现在、`before` 去掉（不接的话，电脑时间错着时重启过，当天可能再跑一次、再扣一次费）；定时那次请求前 `limiter.acquire`，客户点的不排队。
   - 断开邮箱、换账号、退出登录立即中止；断开最后一个，汇报和提醒全删、每日汇报关掉。
   - 提醒：期限至少在后天才给；先删再弹，过了期限不补。
9. `electron/remote-features.ts` 加 `mail-digest`；`mailWebUrls` 进外链白名单（全等匹配）；授权码通道登记进 AGENTS.md 的 I3 例外。
10. 本机假邮箱（普通 socket，经 `openSocket` 注入）和假模型，用例照设计文档 8.2；解码和解析另加随机输入。
11. 接线程 10 的公用架子，开一份主进程 PR，请 24、25 和主线程审。

## 画面要补的一处
`mail-view.ts` 的 `reportHeadline`：没有待回复、但有 needsLook 的信时，现在会写“无需处理”，要改成“N 封需查看原文”。跟主进程 PR 一起改。
