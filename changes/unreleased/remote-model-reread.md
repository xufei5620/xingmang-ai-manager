## 开发

- 「遥控」页离开时不卸载，「手机端使用的模型」那张单原来只在第一次进来时读一次电脑上的 Codex 模型。现在外壳传进
  `active`，藏着再显示时经 `useReloadWhenShown` 重读（`useLatestRequest` 守住先后，重读时不清空）。接手 #2375（GPT）B24，
  main 上新加的浏览器用例红、改后绿；GPT 同处带的 `ConversationRow` 换 key 不收。
- 给客户看的那句并进 `home-click-burst.md` 的「## 用户」（0.2.27 更新说明超 60 句，yoyo 2026-12-14 回「说明并句照办」）。
