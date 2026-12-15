## 用户

- 修复关闭支付窗口后紧接着发起新订单时，上一笔订单的到账结果有时不显示的问题。

## 开发

- M3（接手 #2375）：关了支付窗口、主进程还在后台确认的上一笔，结果赶在下一笔订单创建的那几秒里到达时被吞掉：
  下一笔开成了，`paymentOpened` 先清掉 `followUp` 再回放缓下来的事件，上一笔的成功按「不是手上这一笔」扔掉；
  下一笔没开成，`finally` 直接把缓下来的事件丢了。改为 `acceptPaymentTerminal` 先认 `followUp` 那一笔，
  `paymentOpened` 回放完再清 `followUp`，下单失败时 `releaseBufferedTerminals` 把缓着的事件照常过一遍。
  主进程开新窗时本就 `stopFollowUp`，之后不会再有上一笔的结果。两条新浏览器用例在 main 上红、改后绿。
