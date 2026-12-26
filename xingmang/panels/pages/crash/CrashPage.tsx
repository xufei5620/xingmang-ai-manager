import { useEffect, useRef, useState } from 'react'
import { SignedOutShell } from '../../app/SignedOutShell'
import type { DesktopPlatform } from '../../app/types'
import type { WindowActions } from '../../app/WindowControls'
import symbolDark from '../../assets/brand/symbol-dark.svg'
import symbolStandard from '../../assets/brand/symbol-standard.svg'
import wordmarkNavy from '../../assets/brand/wordmark-navy.svg'
import wordmarkWhite from '../../assets/brand/wordmark-white.svg'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { describeCrash, needsClassicConfirmation, startCrashProgress, type CrashActionId, type CrashProgress, type CrashSituation } from './crash-state'
import './crash.css'

export interface CrashPageProps extends Omit<CrashSituation, 'hasSupportQr'> {
  platform: DesktopPlatform
  theme: 'light' | 'dark'
  windowActions: WindowActions
  maximized?: boolean
  supportQrUrl?: string
  /** 换到正常界面以后这一页就没了；没换成要抛错。 */
  onReload(): Promise<void>
  /** 返回存进的文件夹名；客户在保存框里点了取消返回 undefined，没存成抛错。 */
  onExportReport(): Promise<string | undefined>
  onOpenReportFolder(): Promise<void>
  /** 只在这一页上问一次，主进程不再问第二遍。 */
  onReturnToClassic(): Promise<void>
}

const problems: Partial<Record<CrashActionId, string>> = {
  reload: '重新加载失败，请退出后重新打开星芒 AI',
  export: '诊断报告导出失败，请重试',
  'open-folder': '文件夹打开失败，请手动打开',
  classic: '切换失败，请重试',
  'confirm-classic': '切换失败，请重试',
}

async function leave(work: () => Promise<void>): Promise<undefined> {
  await work()
  return undefined
}

/**
 * 整个界面都画不出来时占住整个窗口。只有一页画不出来用 PageError，左侧栏还在。
 * 不读账号、余额和设置，也不引用别的页面：依赖的东西越多，越可能跟着一起坏。
 */
export function CrashPage(props: CrashPageProps) {
  const { theme, supportQrUrl } = props
  const situation: CrashSituation = {
    failedAgain: props.failedAgain,
    canReturnToClassic: props.canReturnToClassic,
    runningTasks: props.runningTasks,
    hasSupportQr: Boolean(supportQrUrl),
  }
  const [progress, setProgress] = useState<CrashProgress>(() => startCrashProgress(situation))
  const [busy, setBusy] = useState<CrashActionId>()
  const title = useRef<HTMLHeadingElement>(null)
  const acted = useRef(false)
  const view = describeCrash(situation, progress)
  const dark = theme === 'dark'

  // 点完以后那个按钮多半换掉了，焦点跟着丢了；落到标题上，键盘和读屏接着往下走。
  useEffect(() => {
    if (acted.current && !busy && document.activeElement === document.body) title.current?.focus()
  }, [progress, busy])

  async function attempt(id: CrashActionId, work: () => Promise<Partial<CrashProgress> | undefined>) {
    if (busy) return
    setBusy(id)
    try {
      const next = await work()
      // 已经在换页面或重新启动了，按钮不再放开，免得又点一次。
      if (!next) return
      setProgress((current) => ({ ...current, problem: undefined, ...next }))
    } catch {
      setProgress((current) => ({ ...current, problem: problems[id] }))
    }
    setBusy(undefined)
  }

  async function exportReport(): Promise<Partial<CrashProgress>> {
    const reportFolder = await props.onExportReport()
    return reportFolder ? { reportFolder } : {}
  }

  function act(id: CrashActionId) {
    acted.current = true
    handlers[id]()
  }

  const handlers: Record<CrashActionId, () => void> = {
    reload: () => void attempt('reload', () => leave(props.onReload)),
    support: () => setProgress((current) => ({ ...current, stage: 'support', problem: undefined })),
    export: () => void attempt('export', exportReport),
    'open-folder': () => void attempt('open-folder', async () => {
      await props.onOpenReportFolder()
      return {}
    }),
    classic: () => needsClassicConfirmation(situation)
      ? setProgress((current) => ({ ...current, stage: 'confirm-classic', problem: undefined }))
      : void attempt('classic', () => leave(props.onReturnToClassic)),
    cancel: () => setProgress(({ reportFolder }) => ({ ...startCrashProgress(situation), reportFolder })),
    'confirm-classic': () => void attempt('confirm-classic', () => leave(props.onReturnToClassic)),
  }

  return (
    <SignedOutShell platform={props.platform} theme={theme} windowActions={props.windowActions} maximized={props.maximized}>
      <div className="xm-crash-brand">
        <img src={dark ? symbolDark : symbolStandard} height={42} alt="" />
        <img src={dark ? wordmarkWhite : wordmarkNavy} height={32} alt="星芒 AI" />
      </div>
      <div className="xm-crash">
        <div className="xm-crash-picture">
          {view.showSupportQr && supportQrUrl ? <img className="qr" src={supportQrUrl} alt="客服二维码" /> : <img src={emptyBird} alt="" />}
        </div>
        <div role="alert">
          <h1 ref={title} tabIndex={-1}>{view.title}</h1>
          {view.detail && <p>{view.detail}</p>}
        </div>
        <div className="xm-crash-actions">
          {view.actions.map(({ id, label, icon, variant }) => (
            <Button key={id} variant={variant} disabled={Boolean(busy)} onClick={() => act(id)}>
              {id === 'reload' && busy === 'reload'
                ? <><Icon name="loader-circle" size={16} className="turning" />正在重新加载</>
                : <>{icon && <Icon name={icon} size={16} />}{label}</>}
            </Button>
          ))}
        </div>
      </div>
    </SignedOutShell>
  )
}
