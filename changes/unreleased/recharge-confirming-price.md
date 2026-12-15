## 开发

- 个人中心充值：按下「充值」先问价，这时按钮写「正在确认价格…」；价格没变、真开始开支付窗口了才写「正在打开支付窗口…」
  （`AccountRecharge.tsx` 多记一个 `topupOpening`，每次按下从问价算起）。以前问价时就写「正在打开支付窗口…」，价格有变动时弹的
  却是确认框。夹具 `topupQuoteHarness` 加 `holdNextPayment` / `releasePayment` 看开窗那一段。
  发版前复查第 4 块 C4-40，yoyo 12-14 回「这些都要放进0.2.27」。
