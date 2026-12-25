## 开发

- 完成 1.0 新界面第 1 批登录全部 26 张画面（`xingmang/panels/pages/login/` 与 `fixtures/login.ts`）及 `Field` / `dialog.css` 3 处底座微调：支持 `FieldFeedback.highlightBox: false`、`info` 反馈紧跟邮箱建议与 `loading` 扫光/减动画静止；同步覆盖登录、密码错误、断网提示、注册拼写建议与验证码/信息填写/冷却重发/已注册与注册后未登录提示、找回密码与链接解析/过期/设新密码、两步验证、历史账号、退出后已保存密码、深色主题及验证码登录模式 5 张画面（默认关闭开关），并在 `preview/scenarios.ts`、`preview/PreviewApp.tsx`、单测与 E2E 中完成键盘全流程/IME/防连点及多视口验证（当前尚未接入主程序）。
