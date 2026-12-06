## 用户

- 历史账号修改密码后退出登录时，只显示「密码已修改，请用新密码重新登录」，不再同时弹出「当前登录已结束」提示。

## 开发

- 新增 `src/renderer-v2/features/app/voluntary-logout.ts` 并在 `useAccountSessionSync.ts` 与 `AccountSecurity.tsx` 协同识别改密引起的主动登出，保留改密重登提示与星芒站原地续签不登出的行为；若改密失败且期间会话已断开仍补弹告警提示。
- `AccountSecurity.tsx` 与 `src/renderer-v2/pages-account.tsx` 在改密登出及已登出态下跳过 `changed()` / `loadDetails()` 的资料与余额请求，避免向主进程发出触发 `SIGNED_OUT` 的无效调用。
