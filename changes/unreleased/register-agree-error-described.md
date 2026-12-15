## 开发

- 发版前复查第 4 块 C4-36（yoyo 12-15「全部按照推荐」）：注册时没勾协议就点「注册并登录」，勾选框下面那行
  「请阅读并勾选同意《用户协议》和《隐私政策》」现在挂在勾选框上（`aria-invalid` + `aria-describedby`），读屏软件
  Tab 回勾选框时连同红字一起念，跟别的输入框说错的办法一样；勾上后两样都撤掉。看得见的字和样子不变。
  `features/auth/AuthFlow.tsx`，用例在 `features/auth/browser-check.mjs`。
