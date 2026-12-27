## 开发

- 作品网页和群聊的网页预览多一段只拿走接口的 preload（`electron/isolated-window-preload.ts`），单独进程的小框也管得到；它什么都不给网页，也不跟主进程说话，`AGENTS.md` 的 I15 跟着改。
