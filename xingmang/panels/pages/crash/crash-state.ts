import type { IconName } from '../../ui/Icon'

export type CrashActionId = 'reload' | 'support' | 'export' | 'open-folder' | 'classic' | 'cancel' | 'confirm-classic'

export interface CrashAction {
  id: CrashActionId
  label: string
  icon?: IconName
  variant?: 'primary' | 'quiet'
}

export interface CrashSituation {
  /** 重新加载以后又失败了。第几次由主进程记，界面重新加载以后自己记不住。 */
  failedAgain: boolean
  /** 只有试用包能切回经典界面。 */
  canReturnToClassic: boolean
  /** 还有几个任务在进行。问不到就不写，不能猜成没有。 */
  runningTasks?: number
  /** 拿不到二维码时，联系客服这一步不出现。 */
  hasSupportQr: boolean
}

export interface CrashProgress {
  stage: 'start' | 'support' | 'confirm-classic'
  /** 报告存进了哪个文件夹，客户在保存框里选的。 */
  reportFolder?: string
  /** 刚才那一步没办成，写在原来那一句的位置。 */
  problem?: string
}

export interface CrashView {
  title: string
  detail?: string
  showSupportQr: boolean
  actions: ReadonlyArray<CrashAction>
}

export function startCrashProgress({ failedAgain, canReturnToClassic, hasSupportQr }: CrashSituation): CrashProgress {
  // 平时的“联系客服”弹窗要靠界面才能打开，这时候打不开，所以第二次失败直接把二维码放出来。
  return { stage: failedAgain && !canReturnToClassic && hasSupportQr ? 'support' : 'start' }
}

/** 不知道有没有任务时也要问，免得停掉了客户不知道。 */
export function needsClassicConfirmation({ runningTasks }: CrashSituation): boolean {
  return runningTasks !== 0
}

export function describeCrash(situation: CrashSituation, progress: CrashProgress): CrashView {
  const { failedAgain, canReturnToClassic, runningTasks, hasSupportQr } = situation
  const title = failedAgain ? '界面仍无法加载' : '界面加载失败'
  const reload: CrashAction = { id: 'reload', label: '重新加载', icon: 'refresh-cw' }
  const classic: CrashAction = { id: 'classic', label: '切回经典界面' }
  const support: ReadonlyArray<CrashAction> = hasSupportQr
    ? [{ id: 'support', label: '联系客服', variant: 'quiet' }]
    : [{ id: 'export', label: '导出诊断报告', variant: 'quiet' }]

  if (progress.stage === 'confirm-classic') {
    return {
      title: '切回经典界面',
      detail: progress.problem ?? `需要重新启动，${runningTasks === undefined ? '' : `${runningTasks} 个`}正在进行的任务将停止`,
      showSupportQr: false,
      actions: [{ id: 'cancel', label: '取消' }, { id: 'confirm-classic', label: '切回并重新启动', variant: 'primary' }],
    }
  }
  const saved = progress.reportFolder && `诊断报告已保存到“${progress.reportFolder}”文件夹`
  if (progress.stage === 'support') {
    return {
      title,
      detail: progress.problem ?? (saved ? `${saved}，扫码后发送给客服` : '微信扫码联系客服，并附上诊断报告'),
      showSupportQr: true,
      actions: [
        saved
          ? { id: 'open-folder', label: '打开文件夹', icon: 'folder-open', variant: 'primary' }
          : { id: 'export', label: '导出诊断报告', icon: 'download', variant: 'primary' },
        reload,
        ...(canReturnToClassic ? [classic] : []),
      ],
    }
  }
  const usual = failedAgain
    ? canReturnToClassic ? '可切回经典界面继续使用' : undefined
    : runningTasks ? '正在进行的任务不受影响' : undefined
  return {
    title,
    detail: progress.problem ?? saved ?? usual,
    showSupportQr: false,
    actions: failedAgain && canReturnToClassic
      ? [{ ...classic, variant: 'primary' }, reload, ...support]
      : [{ ...reload, variant: 'primary' }, ...(canReturnToClassic ? [classic] : []), ...support],
  }
}
