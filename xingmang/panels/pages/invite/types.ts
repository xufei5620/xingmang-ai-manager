/** 二维码一格一格的样子，从左到右、从上到下，'1' 是深色。由主程序按邀请链接算好，界面不自己拼链接。 */
export interface QrModules {
  size: number
  modules: string
}

export interface InviteRecord {
  id: string
  /** 已经打过码的邮箱或用户名。 */
  account: string
  /** 例如“12 月 18 日 注册”，不知道哪天就不给。 */
  joinedLabel?: string
  earned: number
}

export interface InviteSummary {
  code: string | null
  qr: QrModules | null
  /** 服务端没给比例就是 null，不猜。 */
  rebatePercent: number | null
  invitedCount: number
  /** 金额都已经换成余额用的单位。 */
  availableReward: number
  totalReward: number
  /** 有的账号后台不给邀请记录，那时是 null，画返利规则。 */
  records: ReadonlyArray<InviteRecord> | null
  /** 只能一次全部转入的账号，金额不让改。 */
  transferAllOnly: boolean
}

export type InviteState =
  | { status: 'loading' }
  | { status: 'failed'; message?: string }
  | { status: 'ready'; summary: InviteSummary }

/** 全部转入单独说，不拿显示出来的两位小数当金额，免得差一点零头。 */
export type TransferRequest = { kind: 'all' } | { kind: 'amount'; amount: number }

/** done：弹窗关掉；rejected：没转成，写在输入框下面。结果说不准时由接数据的那一层提示并重新读取，也算 done，不留着让客户再点一次。 */
export type TransferOutcome = { status: 'done' } | { status: 'rejected'; message: string }
