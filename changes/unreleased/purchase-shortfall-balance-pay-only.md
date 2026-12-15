## 开发

- 买套餐框里「当前余额不足，可先充值至少 $x 后再用余额支付 / 去充值差额」只在这个套餐能用余额买（`allowBalancePay`）、
  账号也支持余额买订阅（`supportsSubscriptionBalancePurchase`）时才摆（`AccountRecharge.tsx`）。#2270 加这句时只比了余额和标价：
  历史账号的套餐全是 `allowBalancePay: false`，余额低于标价时照样叫客户先充值再用余额付，充完回来框里没有余额那一项，
  只能再在线付一次。新加浏览器用例 `a plan that cannot be paid from the balance never offers to top up the shortfall first`
  （夹具加 `planShortfall`），改之前红。0.2.27 发版前复查第 2 块。
