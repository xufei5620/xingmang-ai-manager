import { createContext, useContext, useState, type ReactNode } from 'react'
import { useFading } from '../ui/use-fading'
import { problemReportingBrief } from './problem-reporting-copy'
import './problem-reporting-notice.css'

interface Notice {
  markShown(): void
}

interface NoticeState {
  offer(notice: Notice | null): void
  acknowledge?: () => void
}

const NoticeContext = createContext<NoticeState>({ offer() {} })

/** 整整显示这么久才算说过。没说过之前主进程一条也不上报。 */
const shownMilliseconds = 10_000

/** 登录页和首页共用一次告知。没显示够就换了页、关了窗口，不算客户看过；记不下来也只在下次打开时再提醒。 */
export function ProblemReportingProvider({ children }: { children: ReactNode }) {
  const [notice, offer] = useState<Notice | null>(null)
  const [dismissed, setDismissed] = useState(false)
  function acknowledge() {
    setDismissed(true)
    notice?.markShown()
  }
  return (
    <NoticeContext.Provider value={{ offer, acknowledge: notice && !dismissed ? acknowledge : undefined }}>
      {children}
    </NoticeContext.Provider>
  )
}

export function useOfferProblemNotice() {
  return useContext(NoticeContext).offer
}

export function ProblemReportingNotice({ onOpenPrivacy }: { onOpenPrivacy?(): void }) {
  return <NoticeContext.Consumer>{({ acknowledge }) => acknowledge && (
    <NoticeLine onShown={acknowledge} onOpenPrivacy={onOpenPrivacy} />
  )}</NoticeContext.Consumer>
}

/** 跟提示条在同一个位置、同一个样子，出现一次自己淡掉。原文和开关一直在「数据隐私」里。 */
function NoticeLine({ onShown, onOpenPrivacy }: { onShown(): void; onOpenPrivacy?(): void }) {
  const fading = useFading(shownMilliseconds, onShown)
  return (
    <div className="xm-toast xm-problem-notice" role="region" aria-label="自动发送错误报告说明" {...fading}>
      <span role="status">{problemReportingBrief}{!onOpenPrivacy && '，可在设置中关闭'}</span>
      {onOpenPrivacy && <button type="button" onClick={() => { onShown(); onOpenPrivacy() }}>查看</button>}
    </div>
  )
}
