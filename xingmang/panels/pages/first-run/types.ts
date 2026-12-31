import type { InstallDownloadIssue } from '../../../core/first-run-contract'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

export interface InstallTarget {
  id: string
  name: string
  logo: ProviderLogoName
}

/** 一步一步往前走，跟“AI 智能体”那一页是同样的四步。 */
export type InstallStage = 'runtime' | 'download' | 'install' | 'configure' | 'cancelling' | 'official-download'
export type InstallFailure =
  | 'network' | 'blocked' | 'disk' | 'authorization' | 'administrator' | 'damaged' | 'unknown'
  | 'file-busy' | 'file-access' | 'permission-check' | 'permission-timeout' | 'runtime-timeout'

/** 首页默认那一家现在装到哪了。percent 是这一步真的做了多少，报不出来就画来回走的进度条、只写正在做什么。 */
export type InstallView =
  /** interrupted：上次退出软件时还没装完。 */
  | { status: 'missing'; interrupted?: boolean }
  | { status: 'queued' }
  /** 点了安装或者要自动装，还在核对磁盘、要不要授权，没真的开始装。 */
  | { status: 'checking' }
  | { status: 'installing'; stage: InstallStage; percent: number | null }
  /** 还没弹系统的授权窗口，等客户点了再弹。 */
  | { status: 'needs-authorization' }
  /** 授权窗口已经弹出来了。 */
  | { status: 'authorizing' }
  | { status: 'restart' }
  /** 一时没连上，分不清装没装：只给重试，不说没安装。 */
  | { status: 'unreachable' }
  /** percent 是停下来的那一刻；小鸟按它决定出来几只。 */
  | {
      status: 'failed'
      failure: InstallFailure
      /** 工具已安装。需要客户先处理问题时只重新检测，不代替客户改配置。 */
      configuration?: 'retry' | 'recheck' | 'catalog'
      actionHint?: 'sign-in' | 'topup'
      /** 因余额不足停下以后，余额已经有了。原处点一次就继续，不用再去充值。 */
      credited?: boolean
      networkTimeout?: true
      downloadIssue?: InstallDownloadIssue
      percent: number | null
      disk?: InstallDiskSpace
      problemCode?: string
      /** 说不出类别、但知道下一步的，用主程序给的那一句。 */
      detail?: string
      /** 是「AI 智能体」那一页没装成的，重试回那一页点。 */
      onAgentsPage?: true
    }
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
  onSignIn?(): void
  onTopup?(providerId?: string): void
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
export type SendFailure =
  | 'balance' | 'model' | 'permission' | 'skill' | 'service' | 'network' | 'unconfirmed'
  | 'allowance' | 'subscription' | 'model-temporary' | 'configuration'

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
