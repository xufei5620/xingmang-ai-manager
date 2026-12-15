## 开发

- 手机遥控「手机端的对话」选了电脑上已有的那段以后，客户把 Codex 换了账号来源（当前账号 ⇄ 官方账号、DeepSeek，或连接名变了）：
  Codex 按编号接对话时用的是这段对话自己记着的连接（model_provider），不是电脑上现在用的。Codex 0.177.3 沙箱实测：
  切到别的连接名后 `thread/resume` 答回来的 `modelProvider` 还是旧的，旧连接表还在就接着走旧连接；表没了（切成官方账号）
  就报 `modelProviderNotConfigured`，手机每句都回「无法继续该对话，请稍后重试…」。现在接之前比 `config/read` 的
  `model_provider`（没写是 openai）和接上答回来的那个，不一样或报 `modelProviderNotConfigured` 就不接它：清掉选的那段，
  回到新对话，开好以后发现有的「当前为新对话，Codex 无法读取此前的对话内容。」，这句照常交给 Codex。
  `AppServerRequestError` 另带 Codex 报错 `data.type`（`kind`）。不加新字。接手 #2375（GPT）CX5 的遥控那半；
  记录页、首页按编号续接那半（GPT 加了新提示句）不收。
