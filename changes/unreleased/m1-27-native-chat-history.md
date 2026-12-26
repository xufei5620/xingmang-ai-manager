## 开发

- M1-27（旧对话读取）：新增 `electron/native-chat/history/`，三家首页对话的只读读法和统一入口 `createNativeChatHistoryReader`。
  Codex 走官方 app-server 的 `thread/read`、`thread/turns/list`，Claude 读自己的 JSONL，DeepSeek 按段解压后读自己的记录；
  读不到一律报 `CONVERSATION_READ_FAILED`，不返回空列表。还没接进 `service.ts`。
  真工具核对脚本在 `scripts/native-chat-real-check/history-real-check.mjs`。
