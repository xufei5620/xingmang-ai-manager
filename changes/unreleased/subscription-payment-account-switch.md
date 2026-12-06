## 开发

- 订阅下单（`account:create-subscription-payment`，`electron/ipc/handlers/account-billing.ts`）补上
  充值那条早有的换账号核对：点订阅时记下 `getSessionRevision()`，服务器回来时账号已经换了就报
  「账号刚刚切换，请重试」，不弹付款页，免得客户替上一个账号付钱。外部审查核实清单五-新3。
