## 用户

- 扣费顺序为「只用订阅」的账号，订阅已用完或已到期时，首页和个人中心不再按余额推算「预计可用天数」。

## 开发

- S5（接手 #2375）：扣费顺序是「只用订阅」、订阅额度用完或过期以后，`resolveUsableSubscription` 读不到能扣的订阅，
  `buildBalanceRunway` 就退回按钱包余额算天数，首页、余额提醒、个人中心照余额说「预计可用 N 天」，可这类账号的工具请求
  根本不扣余额。`buildBalanceRunway` 加可选的 `subscriptionOnly`：没有能扣的订阅时不算天数、不报「余额低」；
  `useUsableSubscription` 按账号快照的 `billingPreference` 给出它，经 `App` 传到首页、`AccountMoneyProvider`
  （余额提醒）和个人中心那份摘要。没订阅时余额卡、余额本身照旧显示，只是不推算天数。
