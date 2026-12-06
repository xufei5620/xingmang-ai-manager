## 用户

- 切换账号、登录失效或退出当前设备登录时，自动清除本机画图技能配置里残留的上一个账号密钥，避免误扣旧账号余额。

## 开发

- 在 `electron/xingmang-ai-skill.ts`、`electron/ipc/handlers/account-keys.ts`、`electron/ipc/handlers/account.ts` 与 `electron/main.ts` 补齐切到历史账号、切到无可用生图/Codex 分组账号、撤除当前登录会话（含取消进行中的视频生成任务）及会话退出/切换时的 `clearXingmangAiSkillSecrets` 清理闭环。
- `syncXingmangAiSkill` 在异步请求及落盘写入前复核当前账号会话身份未变，且 `provisionSkillKey` 不再吞掉 `NewApiSessionChangedError` 与 `RealmAccountError` 会话变更错误。
