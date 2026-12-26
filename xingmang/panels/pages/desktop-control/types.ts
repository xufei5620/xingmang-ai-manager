import type { IconName } from '../../ui/Icon'

/** 被操作的软件。名字和图标由主进程从系统里认出来，不用 AI 报的名字。 */
export interface OperatedApp {
  id: string
  name: string
  /** 有图标文件的垫白底；没有的用一个线条图标加底色。 */
  iconUrl?: string
  icon?: IconName
  background?: string
}

/** 做到第几项。AI 没报总数就整个不给，操作条只写正在做的那一步。 */
export interface OperationProgress {
  /** 例如“已录入”。 */
  verb: string
  done: number
  total: number
  unit: string
}

/** 每次都要客户点头的三种动作，不受“始终允许”影响。 */
export type ConfirmationKind = 'submit' | 'pay' | 'delete'

export type DesktopOperation =
  | { status: 'running'; progress?: OperationProgress; step?: string }
  | { status: 'paused'; progress?: OperationProgress; step?: string }
  | { status: 'confirming'; progress?: OperationProgress; kind: ConfirmationKind; question: string; consequence?: string }

export type BlockedAppKind = 'payment' | 'password' | 'system'

export interface MissingRow {
  id: string
  /** 在原来那份资料里的位置，例如“第 17 行”。 */
  position: string
  description: string
  /** 缺的是哪一项，例如“商品编号”。 */
  field: string
  filled?: boolean
}
