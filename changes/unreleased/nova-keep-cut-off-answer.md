## 开发

- 首页对话里 AI 答到一半停下，已经显示出来的字现在一律留一份：客户点停止、换账号、退出登录、登录过期、出错中断，和原来的退出软件一样；写的过程中每 4 秒也存一次，断电或软件被强行关掉最多少几秒。答完整了就把这份删掉。照旧只存在同一个账号自己的目录里，不会因此自动再发一次。
- 星芒自己起的 Codex、Claude 按账号隔开（`electron/native-chat/codex/launch-config.ts`、`claude/settings-config.ts`）。客户自己打开的 Codex、Claude 不受影响。
