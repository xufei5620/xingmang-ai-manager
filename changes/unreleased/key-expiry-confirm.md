## 用户

- 撤销某个工具正在使用、且已过有效期的密钥后，不再悄悄换成不设有效期的新密钥：首页提示「前往确认」，在「个人中心」的密钥页点「确认更换」后才更换，新密钥沿用原有额度上限、不设有效期。
- 修复密钥页「写入工具」进行中撤销该密钥时，仍把已撤销的密钥写进工具的问题，现在会提示「该密钥已撤销，请重新选择密钥。」。

## 开发

- KEY-04（接手 #2375（GPT），yoyo 12-14 回「要确认」「到期确认改」）：撤销时记下的额度设置（`keyReplacements`）遇到已过有效期，
  以前第一次停下就删掉记录，之后不论「重新更换」、首页「重新同步」还是开机自动同步，都签一把不限额、不设有效期的。现在记录留着，
  只有 `account:configure-managed-clis` 带 `confirmExpiredReplacement: true`（只认 `intent: 'explicit'`、单个工具、merge）时走
  `confirmedExpiryProvisioning`：照抄原有额度上限，`expiredTime` 为 -1。`inheritedKeyExpiredMessage` 换成批准的那句；渲染层
  `AccountBootstrapResult.expiryConfirmations` 记下还在等确认的工具，首页横幅给「前往确认」（不给「重新同步」），密钥页给
  「确认更换」（`onRewriteKey` 第二个参数），撤销确认框在已过有效期时换成「撤销后需要您确认」那句。没有新增通道。
- KEY-03：撤销成功后在主进程内存里记下（站点、账号、密钥编号），`account:configure-cli-with-key` 在取明文、查型号、备份之后和写配置
  那一刻都再核一遍，`account:list-key-models`、取明文（复制、显示）同样拦下，报 `revokedAccountKeyMessage`；分组没了换新后删掉的
  旧那把也记。GPT 同处的整套账号线路快照（`captureAccountRoute`）、`invalidateAccountKeyCaches` 改动、额度用完的 `replacementId` 不收。
