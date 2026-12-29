# new-api 对接技术侦察（xm.solov.cc）

> 侦察日期 2026-08-09；方式：QuantumNous/new-api（原 Calcium-Ion，组织已迁移）源码与官方文档只读检索 + 对生产实例单次 `GET /api/status`。无注册/登录/写操作。
> **最近一次核实**：2026-10-13 对上游 rc.42、rc.43、rc.44 tag 源码核过提示语言的变化（见 C 节第 10 条）；线上实例版本会跟上游漂移，以当次实测为准。下面两段是 8 月的快照。
>
> 实例版本 `v1.0.0-rc.22-solov1`（定制分支，上游同期已到 rc.24，近 3 周连发 4 版，迭代快）。
>
> **更新 2026-08-10（W4a 实测）**：生产实例已升级到 `v1.0.0-rc.24`（不再明显落后上游）。`usd_exchange_rate` 由 7.3 变为 1，但 `quota_per_unit` 仍为 500000（美元换算只依赖 `quota_per_unit`，此变化不影响）。以下端点已对 rc.24 源码逐行核实：`GET /api/user/self`（`buildSelfUserData`，故意不返 access_token/密码/PAT）、`GET /api/log/self`（分页 `p`/`page_size`，服务端 clamp≤100，响应 `{page,page_size,total,items}`）、充值页 SPA 路由 `/wallet`、邀请链接参数 `?aff=<code>`。下文 rc.22 时点的字段快照与陷阱叙述仍保留作侦察历史。

## A. 端点清单

| 分类 | 端点 | 鉴权 | 关键字段 |
|---|---|---|---|
| 注册 | `POST /api/user/register` | 公开+Turnstile(按开关) | username, password, email, verification_code, aff_code |
| 登录 | `POST /api/user/login` | 公开+Turnstile | 响应体 `access_token`/`access_expires_at`/`user`；同时 Set-Cookie 下发 HttpOnly refresh token |
| 2FA | `POST /api/user/login/2fa` | CriticalRateLimit | flow_token 补登录 |
| 续期 | `POST /api/user/auth/refresh` | 凭 refresh cookie | 换新 access_token |
| 登出 | `POST /api/user/auth/logout` | Bearer access_token 或 refresh cookie（不经 UserAuth；受 SessionCookieOriginGuard，与续期同） | 注销这一个登录会话并清 cookie；access_token 过期时按 cookie 注销（rc.24 `controller/auth_session.go` 核实） |
| 用户信息 | `GET/PUT/DELETE /api/user/self` | UserAuth | quota(整数余额)/used_quota/group/role/aff_* |
| 系统访问令牌(PAT) | `GET /api/user/token` | UserAuth | 供第三方免会话调管理接口 |
| CLI Key-创建 | `POST /api/token/` | UserAuth | name, remain_quota, expired_time(-1 永久), unlimited_quota, group, model_limits*, allow_ips；**响应只有 success，不返回 id/key** |
| CLI Key-列表 | `GET /api/token/` | UserAuth | 含掩码 key，需按 name 反查新记录 id |
| CLI Key-取明文 | `POST /api/token/:id/key` | UserAuth+限流 | 返回 `key`（前缀 `sk-`） |
| CLI Key-启用 | `PUT /api/token/?status_only=true` | UserAuth | body `{id, status: 1}`，网页「令牌管理」的「启用」就是这一条；带 `status_only` 时 `UpdateToken` 只把状态写回去，别的字段不动（不带时整条覆盖、反而不改状态）。只在状态还是 3（已过期）且确实过了到期时间、或 4（额度用完）且确实没额度时拒绝；网页停用（2）、到期时间或额度其实也没了的照样打开，一用又被 `ValidateUserToken` 标回去，所以客户端发之前先 `GET /api/token/:id` 自己拦（`new-api-client.ts` 的 `enableKey`）。2026-11-20 对 rc.44、rc.51 tag 的 `controller/token.go` 核过，线上没实测 |
| 分组模型 | `GET /api/user/models?group=` | UserAuth | `data` 是该分组开着的模型名数组（`GetGroupsEnabledModels`）；分组不可用回空数组；不带 `group` 回全部可用分组的并集。不走 CriticalRateLimit |
| 价目 | `GET /api/pricing` | `HeaderNavModuleAuth("pricing")`：开着时按 TryUserAuth（带登录头就认这个账号），关着时带登录头的请求走 RootAuth，普通账号回 **403**（不是 401，不会被当成登录失效） | `data` 是 `[]Pricing`，已按账号可用分组过滤：`model_name`、`quota_type`（1 按次、0 按 token）、`model_price`（按次的美元价，未乘分组倍率）、`billing_mode`/`billing_expr`（只有 `tiered_expr` 时才有）、`billing_plugin_variants`；顶层 `group_ratio` 是这个账号能用的分组的倍率，已套上用户分组对分组的倍率。画布「预计约 $x」用它（`canvas-price-snapshot.ts`）。2026-11-10 对上游 main 的 `controller/pricing.go`、`middleware/header_nav.go`、`model/pricing.go` 核过，rc.40 的路由和 `group_ratio` 也一样；线上没实测（云端连不上 xm 站） |
| 用量明细 | `GET /api/log/self` | UserAuth | 分页 `p`/`page_size`（服务端 clamp≤100），可按 `type`（2 消费、6 退款）、`model_name`、`start_timestamp`/`end_timestamp`、`request_id` 筛；每条带 `request_id`、`quota`、`model_name`、`created_at`。中转每个回答都带响应头 `X-Oneapi-Request-Id`（`middleware/request-id.go`），这次请求的消费记录就记在同一个 `request_id` 下；异步任务（视频）的退款和补扣是另起的随机号，对不上原请求。画布跑完对实扣用它（`canvas-run-charges.ts`）：只拿明细不拿合计（`recordsOnly`），按型号和时间窗查、按请求号对。2026-11-10 对上游 main 的 `middleware/request-id.go`、`model/log.go`、`controller/log.go` 核过；线上没实测（云端连不上 xm 站） |
| 兑换码 | `POST /api/user/topup` | UserAuth | `key`→Redeem，成功返回加值后 quota；受站点「支付合规确认」开关整体拦截 |
| 充值信息 | `GET /api/user/topup/info` `/topup/self` | UserAuth | 站内定价/记录 |
| 兑换码管理 | `/api/redemption/*` | **AdminAuth** | 客户端不可查询，只能消费 |
| 状态 | `GET /api/status` | 公开 | 见 B |
| 公告/关于 | `GET /api/notice` `/api/about` `/api/user-agreement` `/api/privacy-policy` | 公开 | 富文本 |
| 三方登录 | `GET /api/oauth/:provider` | 公开 | 真跳转（github/discord/linuxdo/telegram/oidc/自定义） |

统一规则：管理类 `/api/*` 需 `Authorization: Bearer {access_token 或 PAT}` **并附** `New-Api-User: {user_id}`，缺一即 401。

### 用量明细的扣费来源（#2578）

以下依据两个项目的开源代码，**没有对两个线上定制实例实测**。每条记录只认本次扣费的明确字段。缺失、类型不对或取值未知时保留未知，不根据 `billing_preference`、当前订阅、分组或余额变化推断。

- **星芒账号**（QuantumNous/new-api rc.24、rc.40、rc.44、main `69b6fd00`）。`GET /api/log/self` 的 `other.billing_source` 取字符串 `wallet`（余额）或 `subscription`（订阅）。[appendBillingInfo](https://github.com/QuantumNous/new-api/blob/69b6fd00/service/log_info_generate.go#L205-L232) 仅在扣订阅且有套餐名时写入 `other.subscription_plan_title`。普通文字、图片、音频调用会写来源。异步视频任务、任务补扣与退款、Midjourney 和违规扣费日志缺少该字段。[用户日志查询](https://github.com/QuantumNous/new-api/blob/69b6fd00/controller/log.go#L18-L37) 不支持按来源筛选。
- **历史账号**（Wei-Shaw/sub2api `270eac69`、main `998890b2`）。`GET /api/v1/usage` 的 [`billing_type`](https://github.com/Wei-Shaw/sub2api/blob/998890b2/backend/internal/service/usage_log.go#L10-L11) 取数字 `0`（余额）或 `1`（订阅），[查询也支持按它筛选](https://github.com/Wei-Shaw/sub2api/blob/998890b2/backend/internal/handler/usage_handler.go#L177-L184)。[用量记录](https://github.com/Wei-Shaw/sub2api/blob/998890b2/backend/internal/handler/dto/types.go#L601-L689) 没有套餐名。仅在扣订阅时，优先用 [`subscription.group.name`](https://github.com/Wei-Shaw/sub2api/blob/998890b2/backend/internal/handler/dto/types.go#L769-L792)，取不到再用 `group.name`。同一分组可能对应多个套餐，不能按分组反查套餐列表。

主进程统一输出 `details.billingType`（`balance`、`subscription` 或 `null`）。仅订阅可带 `details.subscriptionPlanTitle`，只接受字符串，去首尾空白后最多保留 128 个字符，空名省略。`other`、`subscription` 和 `group` 原始对象均不通过 IPC 传给界面。

## B. xm.solov.cc 实测开关（2026-08-09 单次探测；rc.22 时点快照，版本号与汇率已被文首更新块覆盖）

- `system_name=星芒AI`，`setup=true`，`version=v1.0.0-rc.22-solov1`
- 注册：`register_enabled=password_register_enabled=email_verification=true`（邮箱验证码必需）
- OAuth 全关：github/discord/linuxdo/telegram/wechat/oidc/passkey 均 false
- `turnstile_check=false`（当前无人机验证）
- 余额：`quota_display_type=USD`，`quota_per_unit=500000`（50 万 quota = 1 美元），`usd_exchange_rate=7.3`
- `checkin_enabled=self_use_mode_enabled=demo_site_enabled=false`
- `announcements/api_info/faq` 开关 true 但内容为空数组；`uptime_kuma_enabled=true`；`docs_link` 指向飞书文档

## C. 设计约束与坑

1. **创建 CLI key 是三连调**：`POST /api/token/` 不回 id/key → `GET /api/token/` 按唯一 name 反查新记录 id → `POST /api/token/:id/key` 取明文。name 建议带时间戳/uuid 防误取。
2. 漏带 `New-Api-User` 头一律 401，易误判为凭证失效。
3. **登录已非纯 cookie 模型**（rc.22 引入 stateless tokens）：access_token 在响应体、短期有效；refresh 走 HttpOnly cookie。Electron 主进程裸 HTTP 无浏览器 cookie jar，需自行接管 Set-Cookie；旧版 one-api「全程 session cookie」的资料会误导。
4. 余额是整数 quota，必须用当次 `/api/status` 的 `quota_per_unit` 换算，不能硬编码。
5. 实例版本会漂移（已从 rc.22 升到 rc.24，见文首更新块）：新字段/开关以当次实测为准，不能假设与任何文档或历史快照一致。
6. 兑换码错误/已用/过期统一同一失败文案，且受「支付合规确认」开关整体拦截。
7. **单把 Key 的额度是「剩余」不是「每月上限」**：`remain_quota` 就是这把 Key 还能用掉多少，用完不会自己重置（另一个后端的 `quota` 是总额，适配层写回时会把已用量加上去，对调用方同样呈现为剩余）。个人中心的「每个工具的额度上限」按这个语义做，换算与更新入参统一收口在 `electron/account-key-quota.ts`。
8. PAT 权限与登录态等同、无独立 scope——不建议长期常驻存储；后台轮询优先短期 access_token + refresh 静默续期（**已拍板并按此方案落地**：`39c9671`，`electron/account-session-store.ts` 存 session token 而非 PAT）。
9. **登录会话有上限**（rc.24 `service/auth_session.go`、`service/auth_token.go`、`common/constants.go` 核实）：每个账号最多 50 个未过期会话（TTL 30 天），满了登录回 409 `AUTH_SESSION_LIMIT`；24 小时内最多新建 100 个，超了回 429 `AUTH_SESSION_ISSUANCE_LIMIT`；登录路由另有按 IP 的 CriticalRateLimit，回空 body 的 429。网页登录同样受 50 个上限约束，所以客户端退出必须调登出端点（`new-api-client.ts` 的 `endServerSession`），否则会话只能等 30 天过期。
10. **rc.43 起控制台提示一律回英文**（2026-10-13 对 QuantumNous/new-api rc.42、rc.43、rc.44 tag 源码核实）：rc.42 以前，失败提示要么写死中文，要么按请求语言翻译（Electron 的 `net.fetch` 会按系统语言带 `Accept-Language: zh-CN`，沙箱里实测过），所以中文 Windows 一直拿到中文；rc.43 起 `message` 永远是英文原句，另带 `message_key`（英文模板，也是网页控制台语言包的键）和 `message_params`，翻译挪进网页前端的 `web/src/i18n/locales/zh.json`。星芒在主进程按 `message_key` 换回上游自己的中文（`electron/new-api-messages.ts`），只换 rc.40 时就回中文的句子（rc.40 本来就回英文的安全操作报错不换），认不出的照旧是英文原句；安全验证中间件 `securityProofError` 回的几句不带 `message_key`，按原句另收；按原话判断失败种类的地方（登录被拒、两步验证）仍看英文。用量明细的「说明」（`content`）同一版起也改存英文，中文版放在 `other.content_parts`，星芒还没有接。
11. **订阅订单查到账走的仍是充值订单表**（2026-10-18 对 QuantumNous/new-api rc.24、rc.40、rc.44、rc.45 tag 和 main 源码核实）：在线买订阅时，订单先只写进 `subscription_orders`（`model/subscription.go` 的 `SubscriptionOrder`），没有给用户查它的接口（`/api/subscription/*` 只有 plans、self、self/preference 和各家 pay）；付款回调走 `CompleteSubscriptionOrder`，同一个事务里由 `upsertSubscriptionTopUpTx` 往 `top_ups` 补一行同单号、`amount` 记 0、`money` 记实付、`status=success` 的记录。所以 `GET /api/user/topup/self?keyword=<单号>`（`SearchUserTopUps`，单号精确匹配，`_` 会转义）付成以后能查到成功，付成之前和过期的订阅单都查不到。订阅单号前缀：易支付 `SUBUSR`、Stripe 和 Creem `sub_ref_`、Waffo Pancake `WAFFO_PANCAKE_SUB-`（充值单是 `USR`、`ref_`、`WAFFO_PANCAKE-`），上游自己分辨 Waffo Pancake 订阅回调也看前缀。Stripe 的订阅下单只回 `pay_link`，不回 `order_id`，客户端拿不到单号，没法按单号确认。
12. **取密钥明文吃的是登录那份限流**（2026-10-26 对 QuantumNous/new-api rc.44 tag 源码核实，生产有没有改环境变量没核）：`POST /api/token/:id/key` 挂 `CriticalRateLimit`，按出口 IP 计、默认 20 次 / 1200 秒（`CRITICAL_RATE_LIMIT`、`CRITICAL_RATE_LIMIT_DURATION`），和登录、两步验证、注册、续登录 `/api/user/auth/refresh`、退出、`/api/verify`、`PUT /api/user/self`、各家下单共用同一个计数（`router/api-router.go`、`middleware/rate-limit.go` 标记都是 `CT`）。建密钥 `POST /api/token/` 不限。所以客户端签一把密钥（建→列→取明文）就花掉一次登录额度；只为列模型时用 `GET /api/user/models?group=`（`controller/user.go` 的 `GetUserModels`），它只受全局 `/api` 限流。它跟拿密钥问 `/v1/models` 的差别：`/v1/models` 还会滤掉没配价格的模型（`helper.HasModelBillingConfig`，自用模式或用户设置了接受未定价时不滤），分组模型这条不滤。
13. **删掉分组不会停用分组里的密钥**（2026-11-19 对 QuantumNous/new-api rc.51 tag 源码核实，服务端也确认了）：密钥拿去调用时，`middleware/auth.go` 的 `TokenAuth` 先看密钥的分组在不在 `service.GetUserUsableGroups(用户分组)` 里，不在回 403 `auth.token_group_forbidden`（中文「无权访问 {{.Group}} 分组」，英文 "No permission to access group {{.Group}}"）；在的话再看分组倍率表里还有没有它，没有回 403 `auth.token_group_deprecated`（「分组 {{.Group}} 已被弃用」）。可分组删了，那把密钥在 `GET /api/token/` 里照样是启用（`status` 1），列表按 `id` 倒序（`model/token.go`）。8 月旧版内置聊天在 Claude-ANTI 等分组签的 `xingmang-chat-*` 密钥就是这样一直挂在下拉里、一检测就 403（服务端 11-19 停用了 33 把）。所以客户端列密钥、替客户挑密钥，都要按 `GET /api/user/self/groups`（`GetUserGroups`：分组倍率表与账号可用分组的交集，`auto` 可用时也在；账号自己的用户分组总算可用）筛一遍，分组为空的密钥跟着用户分组走、照列（`key-selection.ts` 的 `keysInUsableGroups`）；读不到分组时照旧，不要因此清空下拉。
14. **Stripe 充值下单只回 `pay_link`，但订单先落表**（2026-12-29 对 QuantumNous/new-api rc.24、rc.40、rc.45 tag 和 main 的 `controller/topup_stripe.go` 源码核实，生产是哪版没核）：`POST /api/user/stripe/pay`（体 `{amount, payment_method: "stripe"}`）里 `topUp.Insert()` 成功以后才返回链接，所以拿到链接后完整读一次 `GET /api/user/topup/self`，自己那笔一定在。单号在各 tag 上是 `ref_` 加 SHA-1（40 位十六进制），链接里看不出来，只能按「下单前后正好多一笔」认；main 已改成 `stripe_` 加付款会话编号（链接里的 `cs_…`）SHA-256 的前 16 字节十六进制，能照着算出来核对。实现在 `new-api-client.ts` 的 `findNewStripeTopup`。**报价接口别拿来当应付写给客户**：`POST /api/user/stripe/amount` 各版都有，只回一个数、不带币种；三个 tag 上它按「数量 × `StripeUnitPrice` × 充值分组倍率 × 档位折扣」算，付款页却按后台 `StripePriceId` 那个价乘数量收，倍率、折扣和单价都不进去，两边可能不一样；main 才改成报价、付款页同一份。到账是「数量 × 充值分组倍率」，倍率客户端也读不到。

## D. 建议鉴权流

登录 `POST /api/user/login`（Turnstile 按运行时 `/api/status` 决定）→ access_token 存内存/系统安全存储，请求带双头；401 时凭 refresh cookie 静默续期。需要 CLI key 时走三连调，取到明文**立即写入目标 CLI 配置文件**。原计划星芒自身不二次落盘明文；后来 `managed-cli-key-store.ts` 用 `safeStorage` 加密缓存了托管 CLI Key（PR #81），目的是复用、不是保护：列表接口只回掩码 Key，不缓存的话每次登录或切账号都要重签或走 reveal。这是 AGENTS.md 第 7 节登记过的例外。登录方式/验证码开关一律运行时读 `/api/status`；若 OAuth 将来开启，走系统浏览器 + 既有 `xingmang://` 回调协议，不做常驻内嵌 webview。

## 注册方式可用性对照（对齐产品需求）

| 需求 | 现状 | 开通条件 |
|---|---|---|
| 邮箱+密码 | ✅ 已启用（唯一可用） | — |
| 纯用户名+密码 | ⚙️ 后台关 email_verification 即可 | 防滥用能力下降 |
| 微信 | ❌ | 微信开放平台应用申请（有审核周期）+ 后台配置 |
| GitHub | ❌ | 后台配 OAuth App |
| 手机号 | ❌ rc.22 无此能力 | 二开或等上游 |
