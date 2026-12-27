import type { ProviderLogoName } from '../../ui/ProviderLogo'

export interface InstallTarget {
  id: string
  name: string
  logo: ProviderLogoName
}

/** 一步一步往前走，界面写成“准备运行环境、下载、安装、配置 API Key”。 */
export type InstallStage = 'runtime' | 'download' | 'install' | 'configure'
export type InstallFailure = 'network' | 'blocked' | 'disk' | 'authorization' | 'administrator' | 'damaged' | 'unknown'

/** 首页默认那一家现在装到哪了。percent 只在工具真的报了进度时有，没有就画来回走的进度条。 */
export type InstallView =
  | { status: 'missing' }
  | { status: 'queued' }
  | { status: 'installing'; stage: InstallStage; percent: number | null }
  /** 还没弹系统的授权窗口，等客户点了再弹。 */
  | { status: 'needs-authorization' }
  /** 授权窗口已经弹出来了。 */
  | { status: 'authorizing' }
  | { status: 'restart' }
  /** 一时没连上，分不清装没装：只给重试，不说没安装。 */
  | { status: 'unreachable' }
  /** percent 是停下来的那一刻；小鸟按它决定出来几只。 */
  | { status: 'failed'; failure: InstallFailure; percent: number | null; disk?: InstallDiskSpace; /** 说不出类别、但知道下一步的，用主程序给的那一句。 */ detail?: string }
  | { status: 'ready' }

export interface InstallDiskSpace {
  volume: string | null
  /** 已经排好版的大小，例如 1.2 GB。 */
  required: string
  available: string
}

export interface InstallActions {
  /** 开始安装、继续安装、重试、重新授权都是它。 */
  onInstall(): void | Promise<void>
  /** 软件不能替客户重启电脑时不给，按钮就不显示。 */
  onRestart?(): void | Promise<void>
  /** 没有检测页时不给，按钮就不显示。 */
  onCheckNetwork?(): void
  /** 没有帮助页时不给，按钮就不显示。 */
  onShowSteps?(): void
}

export interface PendingAttachment {
  id: string
  name: string
  image?: boolean
}

/** `model`、`permission` 是还差一样没选，选好才能发。`unconfirmed` 是交出去以后没等到回音：可能已经发了、也扣了钱，不给改，只能去核对。 */
export type SendFailure = 'balance' | 'model' | 'permission' | 'skill' | 'service' | 'network' | 'unconfirmed'

export interface PendingMessageView {
  text: string
  attachments: ReadonlyArray<PendingAttachment>
  /** 跟着这一条一起交出去的技能。 */
  skillNames?: ReadonlyArray<string>
  /** 用示例数据时的一句，例如“示例数据，3 个文件”。 */
  sampleLabel?: string
  failure?: SendFailure
}

/** 只有读到了余额才给。`empty` 是没有余额、也没有可用订阅；`recharged` 是原来没有、现在有了。 */
export interface PendingBalance {
  /** 已经排好版的余额，例如 0.00。 */
  amount: string
  state: 'empty' | 'recharged'
}
