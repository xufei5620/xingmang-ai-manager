## 用户

- 星芒开机时不再自动给 Claude Desktop 发消息试用账号新上的型号，避免没有操作也产生扣费；新型号在重新保存一次 Claude Desktop 配置后进入型号菜单。

## 开发

- `main.ts` 开机不再叫 `topUpClaudeDesktopModels`（yoyo 2026-12-14「只停开机那条」）；`claude-desktop-model-topup.ts` 和服务里的入口留着，眼下没有调用方。
  Cowork 工作区预放照旧开机后做（不发模型请求）；连接自检照旧给 Claude 发一条测试消息。`main.test.ts` 新加一条读开机接线源码的用例，main 上红、改后绿。
  接手 #2375（GPT）extension-checks-transfer 里「Claude Desktop 取消开机自动发消息」这一条，同组改自检默认不发、手动保存时单次选择测试候选那几件不收。
