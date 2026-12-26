## 开发

- M1-12 AI 群聊的主进程部分（`electron/group-chat/`，还没有入口）：同一段话发给几家 AI，每家在项目的一份副本里做，
  每轮做完存成不再变的一版，采用时先备份、记账再写入，断电能退回，撤销跳过客户又改过的文件。
  跟对话服务之间只有 `port.ts` 一层，接口在 `xingmang/core/group-chat-contract.ts`。
