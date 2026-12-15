## 用户

- 登录时未勾选协议将弹出确认框，可直接「同意并登录」；验证码发送提示改到验证码输入框下方，找回密码时注明重置邮件发往的邮箱，出错提示显示在对应输入框下方。

## 开发

- 登录注册找回界面审查 A～H（yoyo 2026-12-13「登录八处全改」），全在 `features/auth/AuthFlow.tsx`、`auth.css`，F 另改 `features/account/AccountSecurity.tsx`：
  A 登录没勾协议不再报红字，跟注册共用一个 `Confirm`（`agreeFor` 分 login / register，测试号 `login-agree-prompt`、`login-agree-terms`、`login-agree-privacy`），「同意并登录」真把勾打上再登（`submitLogin(agreedNow)`）；
  B 账号或密码不对时去掉出口排里的 `auth-exit-register`，注册只留底部 `login-register`；
  C 「验证码已发送至 …」从 `auth-message` 挪成验证码格子下面的 `register-code-sent`（按 `codeSentTo` 显示，改了邮箱就收起）；
  D 「重新读取」并进 `auth-status-error` 红字同一行，删掉 `register-submit-hint`；
  E 找回第 2 步输入框上面加 `forgot-sent-lead`（带上邮箱），首发不再出 `auth-message`，重新发送才说「重置邮件已重新发送。」；
  F 步骤名、确认框标题和灰字、「设置并登录」改正式说法；
  G 找回第 1、2 步的红字改成 `recoveryErrors` 挂在对应输入框下（框变红），第 2 步发现邮箱无效时退回第 1 步；
  H 历史站那套找回说明改字，句末「联系客服」接 `onHelp`（`forgot-help`）。
  用例：`features/auth/browser-check.mjs` 新增登录弹框、找回第 2 步说明和红字归位两条，改了注册连不上、拼错邮箱、记住密码、历史找回几条；`AuthFlow.test.tsx`、`testing/app-check.mjs`、`e2e/v2-business.test.mjs` 跟着改字。
