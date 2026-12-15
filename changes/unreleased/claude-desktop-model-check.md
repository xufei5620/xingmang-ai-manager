## 开发

- 0.2.27 发版前复查 L1、L2（yoyo 2026-12-15「全部按照推荐」）：开机替 Claude Desktop 核一次型号菜单，只读型号列表、不发对话、不扣费
  （`external-client-route-service.ts` 的 `checkClaudeDesktopModels`，`main.ts` 开机接在原来那一步的位置）。只核星芒替当前账号写的、正在用的那一份：
  菜单里账号已经没有的型号在 Claude Desktop 没开着时拿掉（`claude-desktop-config.ts` 的 `removeModels`，排配置写入队列、写前再核一遍；
  默认那个被拿掉时下一个顶上，一个不剩时不动、改成提示保存）；保存时会挑进菜单的型号里有菜单和上次保存记录都没有的，
  首页那张卡提示「可用模型已更新，模型列表尚未同步」并给「立即同步」（打开配置窗口，客户保存一次就是原来那套试过再写）。
  每次保存把账号当时给的 Claude 型号记进 `claude-desktop-models/<配置编号>.json`，客户保存过以后不再为同一批型号反复提示。
- 核完有变化时主进程发新的界面事件 `external-clients:changed`（只通知、不带数据，`ipc-contract.ts`、`preload.ts` 同步加），界面静默重读一次外部客户端。
- L2：开机补型号那套不再有调用方的代码一并清掉：`claude-desktop-model-topup.ts` 改名 `claude-desktop-model-check.ts`（只留上次保存记录的读写和核对计划），
  删 `topUpClaudeDesktopModels`、`claudeDesktopTopUpCandidates`、`claudeDesktopTopUpMaximumModels`、`addModels`；`main.ts` 里的
  `claudeDesktopModelTopUpStartupDelayMs` 改叫 `claudeDesktopStartupWorkDelayMs`。
