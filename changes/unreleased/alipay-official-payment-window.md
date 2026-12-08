## 用户

- 历史账号充值时，用支付宝付款的窗口打开后一直空白、付不了钱的问题修好了。

## 开发

- `payment-window.ts`：支付宝官方「电脑网站支付」的付款地址落在 `https://openapi.alipay.com`，网关一打开就 302 到支付宝自己的收银台（`unitradeprod.alipay.com` 等），原来导航只放行付款地址那一个 origin，这一跳被 `will-redirect` 拦下、窗口停在白页。新增 `resolvePaymentHostSuffixes`：只有起点是官方网关时，`validatePaymentUrl` / `validatePaymentForm` 额外给出 `allowedHostSuffixes = ['.alipay.com']`，`isAllowedPaymentNavigationUrl` 只对默认端口的 HTTPS 子域按带前导点的后缀放行；别的付款地址照旧只认 origin 全等。窗口的 preload、sandbox、随机分区、权限与下载全拒不变。用例补了网关起步放行、非网关起步照拦、长得像的域名与带端口、随机域名属性测试，变异 5 处均红。
