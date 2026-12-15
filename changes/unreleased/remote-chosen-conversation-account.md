## 开发

- 手机遥控「手机端的对话」选了电脑上已有的那段以后切换或退出账号：`resetCodexSession('account-changed')` 只丢了内存里的
  对话编号，设置里选的那段还在，手机下一句照旧 `thread/resume` 接回原账号的对话，跟本版已写的「不再沿用原账号的对话」对不上。
  现在选的那段记下选它时登着的账号（`CodexRemoteChosenConversation.account`，`站点:用户编号`，没登录是 `站点:guest`，
  由 main.ts 的 `currentAccount` 给；开机恢复登录、登录卡住重试时按要恢复的那个账号算），换了账号 `resolveChosenConversation`
  不认它：回到新对话，原来开着对话的先说现有的「当前为新对话，Codex 无法读取此前的对话内容。」，电脑页显示新对话；换回原账号又接得上。
  0.2.27 以前选的没记账号，头一次在登着的账号下接上时补记。不加新字。接手 #2375（GPT）R1；GPT 那套「重启、换号都要重选、
  确认前不收任务」带一批新字，不收。
