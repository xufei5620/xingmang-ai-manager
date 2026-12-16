## 开发

- 设置冲突（#2375 C3、G1，yoyo 12-15「全部按照推荐」里的「设置冲突提示」）：Claude Code 的设置里客户自己打开了云平台开关
  （CLAUDE_CODE_USE_BEDROCK / VERTEX / FOUNDRY 等，打开后它不走 ANTHROPIC_BASE_URL），或 Grok CLI 的 allowed_models
  没收星芒写的默认型号时，`inspectProviderConfig` 回 `configurationConflict`，合并保存（含改用当前账号）不再写、直接说那一句；
  重置和切回官方照旧。首页卡片和页头显示「设置冲突」，给「打开配置文件夹」；新手引导第 3 步不算连好。
  那句话在 `electron/configuration-conflict.ts`（渲染层可值导入），GPT 原句里的技术词不用。
