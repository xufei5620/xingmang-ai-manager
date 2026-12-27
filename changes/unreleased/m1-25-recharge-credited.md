## 用户

- 充值时写明支付多少、到账多少。

## 开发

- `TopupInfo` 加可选的 `creditUnknownFrom`：有赠送或打折的档位、没给倍数、支付方式不收人民币时，从那个金额起不写到账数，付款记录的 `creditedUsd` 也留空。
