## 用户

- 使用支付宝付款时，个别情况下付款页面打不开的问题已修复。

## 开发

- 付款窗口（`payment-window.ts`）：付款链接是支付宝官方网关 `https://openapi.alipay.com`（Sub2API 换成支付宝官方、
  电脑端走 `alipay.trade.page.pay` 时）的那个窗口，另外放行 https、不带账号密码、默认端口的 `alipay.com` 及其子域
  （`isAlipayOfficialPageUrl`）。以前只放网关这一个 origin，网关跳去支付宝收银台那一下被 `will-redirect` 拦下，
  客户看到「支付页面打开失败」。别的付款链接照旧只认确切 origin，`alipays://` 照旧拦，窗口的 sandbox、无 preload、
  权限和下载全拒都不变。
