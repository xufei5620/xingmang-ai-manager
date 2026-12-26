# 账号的主进程接入（M1-03b）

适用范围为 M1-03b 第一份（登录）和第二、三份（注册、找回密码、改密码、改名、登录设备、切换账号），接口以 [AccountDomainService](../../xingmang/core/account-contract.ts) 为准。现有单测用模拟后端验证主进程适配层、安全守卫与脱敏边界；宿主桥接线与界面接入在后续步骤完成。

## 范围

| 方法分组 | 说明 |
| --- | --- |
| `getCapabilities`、`getSession`、`login`、`submitTwoFactorCode`、`reauthenticate`、`getRememberedLogin`、`clearRememberedLogin`、`logout`、`subscribe` | 第一份。对接 `RealmAccountService` 与 `AccountCredentialStore`，按两套账号区分能力。 |
| `sendRegistrationCode`、`register`、`sendPasswordResetCode`、`resetPassword` | 第二份。只有星芒账号有；历史账号返回 `REGISTRATION_DISABLED`、`PASSWORD_RESET_UNSUPPORTED`，由界面引导去官网。 |
| `changePassword`、`getProfile`、`updateDisplayName`、`listLoginDevices`、`revokeLoginDevice`、`revokeOtherLoginDevices`、`listSavedAccounts`、`switchSavedAccount`、`removeSavedAccount` | 第三份。历史账号没有登录设备列表。 |

验证码登录（`supportsVerificationCodeLogin`）始终关着，打开前要先问 Alex。头像不在账号契约里，见下面“头像”一节。

## 几条界面会用到的规矩

- **发注册验证码**：账号服务明确说邮箱已注册时返回 `ACCOUNT_ALREADY_EXISTS`，界面转到输密码，这不是报错。只回“受理”时说不准信有没有发出（新版服务对注册过的邮箱也这样回），界面留在填验证码这一步，并一直留着“已有账号，用密码登录”。
- **注册的用户名**：界面不显示用户名，`username` 可以传空串，由主进程从邮箱取；被占用时自动换，换四次还说有，就是这个邮箱已有账号。显示名称注册完再改，改名失败不算注册失败。
- **注册没等到回话**：主进程用刚填的邮箱和密码试登一次，登上就算注册成功，登不上照原来的失败说，不说“账号已创建”。
- **找回密码**：账号服务把原密码换成一串临时密码，主进程用它登录，再改成客户填的新密码。`resetInput` 可以是链接、整封邮件或单独的重置码，只认当前账号服务自己的链接；认出几个不同的，请客户重新复制。
- **新密码没设上**（`newPasswordApplyFailed`）：
  - `authenticated: true`：已经用临时密码登录，`pendingNewPasswordSetup` 为 `true`，界面让客户再填一次新密码，调 `changePassword({ useResetTemporaryCredential: true, newPassword })`。
  - `authenticated: false`：还没登上。让客户用同一个链接再提交一次 `resetPassword` 即可，主进程接着用手里那串临时密码，不会把链接用第二遍。
  - `activeCredentialKind: 'unknown'`：不知道新密码生效没有，照 `customerMessage` 说，不要替客户下结论。
- **复制临时密码**：`copyResetTemporaryPassword()` 由主进程直接写进敏感剪贴板，界面拿不到明文。开了两步验证的账号，账号服务可能不让只凭密码改密码，这时它是客户唯一能拿到可用密码的办法。
- **两步验证那一页点返回**：不管登没登录，都调 `cancelTwoFactorLogin()`。待验证的那次登录和暂存的密码一起清掉，登录着的账号照旧在线。别用 `logout()`：它不带「原密码已失效」那句，还会把当前账号退掉。
- **找回途中停下来**：重置链接用掉以后原密码已经作废。验证码超时、点了返回、本机存不下时，返回的那句话都会说明「原密码已失效，新密码还没有设置成功」，界面照着显示；`cancelTwoFactorLogin()` 这时另带 `customerMessage`。待验证的是别的账号时不说这句。原来的登录在等验证码时失效，不清掉这次找回，验证码接着输就行。
- **找回途中客户又退出、登录或换了账号**：以客户后做的为准，找回不再替客户登录，只回 `newPasswordApplyFailed`、`authenticated: false`。
- **改密码没等到回话**（`PASSWORD_CHANGE_UNCONFIRMED`）：不自动重试，也不再记着原密码。
- **历史账号改密码**：改完本机也会退出，按 `requiresRelogin` 处理；它的服务端拒绝时不说原因，只能请客户核对当前密码。
- **已保存账号的 `updatedAt`** 是空串：本机账号库没有存这个时间，界面不要显示。`sessionExpired` 只在这次运行里切换失败过才知道。

## 头像

头像是单独的领域 `avatars`，接口是 [AvatarDomainService](../../xingmang/core/avatar-contract.ts)，建服务在 [ui-domains/avatars.ts](../../electron/bootstrap/ui-domains/avatars.ts)，存取在 [account-avatar.ts](../../electron/adapters/account-avatar.ts)。

- 只存在本机的 `avatars/` 文件夹，每个账号一个文件，文件名是站点和账号的散列；不上传，退出和移除账号时不删。
- 界面用画布把照片裁成 256 × 256 的 PNG 再交过来（这样 WebP 和手机照片的方向都不用主进程管），主进程先看文件头里的尺寸，再解开重新压一遍，存的是重新压过的那份，拍照地点之类的信息不会留下。
- 预设的六只鸟只记编号。改回名字首字也记一条，旧头像不会再盖回来。
- 旧界面的头像在它自己的 `localStorage` 里，键以 `xingmang-v2-avatar:` 开头。第一次打开 1.0 时把这些键和值原样交给 `importLegacyAvatars`，一次最多 64 条；坏的、别的站点的、1.0 里已经设过的都跳过，重复交没有副作用。

## 宿主负责的调用

1. 从 [createAccountAdapter](../../electron/adapters/account.ts) 创建一个实例，注入 `realmAccounts`、`credentialsStore`、`supportsRememberLogin`、`startupRestoring` 与可选 `onCredentialCommitted`。
2. 账号状态变化以及**每次切换收尾（`RealmAccountServiceOptions.onTransitionSettled`）**时，主进程在通知下游前都必须调用 `adapter.onSessionChanged(reason?)`。尤其当开机恢复登录被站点拒绝时，`RealmAccountService` 仅触发 `onTransitionSettled` 而不触发 `onChanged`，若遗漏该调用，界面会一直停留在「正在恢复」。纯令牌续期保持静默，重复调用 `onSessionChanged()` 幂等且无副作用；非主动退出引发的登出按序广播 `session-expired` → `account-scope-reset` → `session-changed`。
3. 注入 `writeSensitiveClipboard`（现有 `sensitiveClipboard.write`），「复制临时密码」才可用。
4. 换账号、退出本机、下线本机设备时，宿主按 `account-scope-reset` 事件收拾付款窗口、正在生成的图片视频和 AI 工具技能里的密钥，做法照 `electron/ipc/handlers/account.ts` 里现有的那几处。适配层不碰这些。
5. 宿主退出或销毁前调用 `adapter.dispose()`，立即取消两步验证自动过期定时器、清除内存中暂存的两步验证上下文和临时密码并注销监听。

## 安全边界（I3 / I5 / I13）

- `getRememberedLogin()` 仅返回 `{ identifier, hasStoredCredential }`，严禁返回明文密码；勾选自动填充时在主进程内部通过 `login({ useStoredCredential: true })` 直读安全存储并转发给后端。
- 勾选记住登录并触发两步验证时，待写凭据仅保存在适配器私有闭包内存字段内，完成两步验证后落盘；一旦超时、取消、重登、切号、退出或销毁立即清零，绝不进入事件、日志、快照或错误返回。
- 所有入参校验均采用字段白名单、拒绝控制字符及原样转发密码；任何异常均收敛为规范中文错误，不透传原始异常文本、账号站点域名或敏感字段。
- 找回途中的临时密码和客户的新密码只在主进程内存里：设好新密码、换账号、退出、销毁时清掉，不落盘。唯一的例外是客户勾了记住密码、而账号眼下只认临时密码，这时按记住密码的加密存储记下它，否则下次打开就登不上了。
- 账号服务的英文或中文原话只在主进程里用来分类，返回给界面的一律是自己写的句子。
