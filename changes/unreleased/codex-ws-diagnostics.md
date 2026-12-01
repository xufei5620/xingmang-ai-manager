## 开发

- 一键检测导出的报告里，「Codex 连接设置」那一项多一行「Codex 长连接」（details.responsesWebsocket）：
  读当前 model_provider 那张星芒连接表上的 supports_websockets，连同当前型号算不算 GPT 一起说
  （开 / 关 / 未设置，GPT 型号关着或没写时注明「每轮都会重新上传整段对话」）。只读不改、不影响检查结果，
  不是星芒自己那张连接表时不出这一行。新函数 `codexRelayWebsocketsSetting` / `inspectCodexRelayWebsockets`
  在 `electron/config-files.ts`，写法照 `inspectCodexDaemonAutoStart`。
- 起因：服务端 12-01 统计，xm 的 Codex 请求约 21% 还在走普通请求（每轮全量上传），其中多数是直连线路上的
  会话，客服需要一眼分清是开关卡在关 / 没写，还是线路或会话退回了普通请求。
