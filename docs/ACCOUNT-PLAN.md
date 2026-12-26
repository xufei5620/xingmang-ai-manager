# 账号体系完善计划（2026-08-09 起，用户「按推荐走」）

> **停更（2026-12-22）**：2026-08 的计划，早已做完。充值现在是应用内下单、付款页在独立窗口里打开（`electron/payment-window.ts`），下面写的外链跳网页、`WALLET_URL` 已作废。端点事实看 [RECON-new-api.md](RECON-new-api.md)。代码注释还指着这份文件，所以先留在原处。

> 账号注册/登录/验证码/写Key已验证跑通（真机）。以下为后续波次。自主：Sonnet实现→Opus审查→本地commit→重编译，0 push。铁律：自动化测试绝不触生产 xm.solov.cc；加 IPC 通道 T1 三处一致；明文密钥不入日志（I13）。

## 用户已定决策
1. **登录持久化**：用 Electron `safeStorage`（Windows 底层 DPAPI）加密持久化 session token，免每次重启重登。⚠️ 注意：这是 app 自身 session token，**不是** CLI 的 relay API Key——AGENTS.md「不给 API Key 加密」那条针对的是必须明文写进 CLI 配置的 relay Key，session token 加密存储不受该条约束、且是正确做法。
2. **邀请**：new-api 底层是 aff_code（邀请链接把码带 URL 参数）。桌面适配=注册弹窗加**选填「邀请码」字段**（映射 aff_code）+ 个人中心展示**我的邀请链接+码**。深链（xingmang:// 拉起预填）后排。
3. **充值**：在线支付**外链**跳 xm.solov.cc 充值页（查证 new-api 标准充值页路由，加外链白名单 I12 全等）。
4. **个人中心**（登录后账号中心页，点账号区头像进）：个人资料 / 余额与用量明细 / 我的API Key管理(查看撤销含孤儿token) / 邀请返佣(链接+码+记录) / 充值(外链) / 修改密码 / 登出。

## 波次（都动账号文件，必须串行）

> **✅ 全部落地（2026-08-10 核实，防重复施工）**：W2=`39c9671`（safeStorage/DPAPI 持久化 + 自动续期，`electron/account-session-store.ts`）、W2.5=`3a4b1fa`、W3=`f9cf547`、W4a=`f4a6a9b`、W4b=`3bc2b1a`（个人中心含钱包外链 `WALLET_URL`）。真机验证项仍挂 HANDOFF ①栏第 6 项。

- **W2 登录持久化 + token 自动续期**：safeStorage 加密存 session；启动读回自动恢复登录态；401 静默 refresh（/api/user/auth/refresh）；登出清除持久化。
- **W2.5 新用户衔接**：任务卡「给它配上星芒 AI」文案改（不再「填授权码」）+ 点它=触发写Key弹窗（复用 offerCliProvisioning）；写Key弹窗关掉后有手动再触发入口；已登录用户跨重启不再看欢迎页（配合 W2 持久化）。
- **W3 找回密码**：登录页「忘记密码?」→ 邮件重置流程（任务#30）。
- **W4 个人中心**：上面的账号中心页；吸收修改密码(#31)、Key管理(#6)、用量(#7)、邀请、充值外链、登出。

## 真机验证需用户
- W2：重启应用确认仍登录、token 过期后自动续。
- W3：收重置邮件。
- W4：真实余额/用量/Key列表/充值跳转。
