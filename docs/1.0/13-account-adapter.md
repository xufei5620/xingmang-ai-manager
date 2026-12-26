# 账号登录与验证的主进程接入（M1-03b 第一份）

适用范围为 M1-03b 第一份，接口以 [AccountDomainService](../../xingmang/core/account-contract.ts) 为准。现有单测用模拟后端验证主进程适配层、安全守卫与脱敏边界；宿主桥接线与界面接入在后续步骤完成。

## 第一份范围

| 方法分组 | 本期状态 | 说明 |
| --- | --- | --- |
| `getCapabilities`、`getSession`、`login`、`submitTwoFactorCode`、`reauthenticate`、`getRememberedLogin`、`clearRememberedLogin`、`logout`、`subscribe` | 已实现 | 完整对接 `RealmAccountService` 与 `AccountCredentialStore`，按两套账号区分密码与两步验证等能力；M1-03b 第二/三份未接入的能力开关在本期统一收敛为 `false`。 |
| 注册、找回密码、已保存账号切换、账号资料与改密、登录设备管理（共 13 项） | 规范返回 `UNSUPPORTED` | 待 M1-03b 第二/三份逐项接入，绝不抛异常或返回示例数据；对应能力开关均返回 `false`。 |

## 宿主负责的调用

1. 从 [createAccountAdapter](../../electron/adapters/account.ts) 创建一个实例，注入 `realmAccounts`、`credentialsStore`、`supportsRememberLogin`、`startupRestoring` 与可选 `onCredentialCommitted`。
2. 账号状态变化以及**每次切换收尾（`RealmAccountServiceOptions.onTransitionSettled`）**时，主进程在通知下游前都必须调用 `adapter.onSessionChanged(reason?)`。尤其当开机恢复登录被站点拒绝时，`RealmAccountService` 仅触发 `onTransitionSettled` 而不触发 `onChanged`，若遗漏该调用，界面会一直停留在「正在恢复」。纯令牌续期保持静默，重复调用 `onSessionChanged()` 幂等且无副作用；非主动退出引发的登出按序广播 `session-expired` → `account-scope-reset` → `session-changed`。
3. 宿主退出或销毁前调用 `adapter.dispose()`，立即取消两步验证自动过期定时器、清除内存中暂存的两步验证上下文并注销监听。

## 安全边界（I3 / I5 / I13）

- `getRememberedLogin()` 仅返回 `{ identifier, hasStoredCredential }`，严禁返回明文密码；勾选自动填充时在主进程内部通过 `login({ useStoredCredential: true })` 直读安全存储并转发给后端。
- 勾选记住登录并触发两步验证时，待写凭据仅保存在适配器私有闭包内存字段内，完成两步验证后落盘；一旦超时、取消、重登、切号、退出或销毁立即清零，绝不进入事件、日志、快照或错误返回。
- 所有入参校验均采用字段白名单、拒绝控制字符及原样转发密码；任何异常均收敛为规范中文错误，不透传原始异常文本、账号站点域名或敏感字段。
