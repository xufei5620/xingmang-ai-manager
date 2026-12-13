## 用户

- 被 CC Switch 改过设置的工具，首页会提示并可一键恢复为当前账号（Claude Desktop 同样适用）。

## 开发

- 被 CC Switch 改过设置的提示和恢复（yoyo 2026-12-13「CC四件全做」，方案 doc「CC Switch 改掉设置后星芒怎么提示和恢复」，CC Switch 4.0.54 源码核对）：
  接管页头：首页页头那句除了「配置已被修改」「配置文件已损坏」，再说「〈名称〉已被 CC Switch 接管」和别家地址的「〈名称〉未使用当前账号」（`Home.tsx` 的 `headerIssueText`），Claude Desktop 被接管也进这一句；
  回到星芒窗口时悄悄重读一次命令行工具的设置（`useToolbox.ts` 的 `shouldRereadConfigOnFocus`，最短间隔 10 秒，检测中、开机先摆的上次结果不读，读失败不出红条），客户在 CC Switch 里切完回来卡片和页头就跟着变。
  恢复按钮改：「已被接管」卡上的按钮改叫「一键恢复」并带悬停说明，做的事不变；教程「已被接管」那条改字。
  先退再恢复：转发方式（`ccSwitchLeftover` 为 proxy）点「一键恢复」先弹「请先退出 CC Switch」框，点「继续恢复」才动手（CC Switch 退出时会把它选的那家写回去）；普通方式恢复完的框改成「已恢复为当前账号」，转发方式和刚照框退出过的不再弹（`features/tools/cc-switch-restore.tsx`，`switchToolAccount` 加可选的 `afterCcSwitchExit`）。
  桌面端接管：Claude Desktop 正在用 CC Switch 固定编号 `00000000-0000-4000-8000-000000157210` 那份、又不是当前账号的，`inspectGateway` 标 `ccSwitchProfile`（`ExternalClientConnectionStatus` 新的可选字段，不进开机快照）；首页写「已被接管」、给「一键恢复」，「…」里有「打开」「保留当前配置」（只记在本机界面，Claude Desktop 换走那份后自动作废）。
  一键恢复走原来的 `external-clients:switch-source`，`useGatewayLogin` 认出这种情况只把 `_meta.json` 的 `appliedId` 指回星芒那份（星芒那份还登记着、地址是本站线路、密钥归当前账号才做，CC Switch 那份原样留着），否则照旧回 reconnect 打开连接框。没有新增 IPC 通道。
