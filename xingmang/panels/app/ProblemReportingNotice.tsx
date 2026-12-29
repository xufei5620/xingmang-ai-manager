import { createContext, useContext, useState, type ReactNode } from 'react'
import { Button } from '../ui/controls'
import { Icon } from '../ui/Icon'
import { problemReportingExplanation } from './problem-reporting-copy'
import './problem-reporting-notice.css'

interface Notice {
  markShown(): void
}

interface NoticeState {
  offer(notice: Notice | null): void
  acknowledge?: () => void
}

const NoticeContext = createContext<NoticeState>({ offer() {} })

/** 登录页和首页共用一次告知。换页不算客户看过，记不下来也只在下次打开时再提醒。 */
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

export function ProblemReportingNotice() {
  return <NoticeContext.Consumer>{({ acknowledge }) => acknowledge && (
    <NoticeCard onRead={acknowledge} />
  )}</NoticeContext.Consumer>
}

function NoticeCard({ onRead }: { onRead(): void }) {
  return (
    <section className="xm-problem-notice" aria-label="问题报告说明">
      <Icon name="shield-check" size={20} />
      <p role="status">{problemReportingExplanation}可以在「设置 › 数据隐私」里关掉。</p>
      <Button small onClick={onRead}>知道了</Button>
    </section>
  )
}
