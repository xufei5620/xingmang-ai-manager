import type { ReactNode } from 'react'
import { Icon } from './Icon'

export type MarkStatus = 'waiting' | 'running' | 'failed'

const markLabels: Readonly<Record<MarkStatus, string>> = { waiting: '待确认', running: '进行中', failed: '未完成' }

/** 列表一行右边的小记号：等客户处理、正在做、没做完。 */
export function StatusMark({ status, label = markLabels[status] }: { status: MarkStatus; label?: string }) {
  if (status === 'waiting') return <i className="xm-waiting-dot" role="img" title={label} aria-label={label} />
  return (
    <span className={status === 'running' ? 'xm-running-mark' : 'xm-failed-mark'} role="img" title={label} aria-label={label}>
      <Icon name={status === 'running' ? 'loader-circle' : 'triangle-alert'} size={14} />
    </span>
  )
}

/** 收起来的一段里有好几件事时，先亮要客户处理的，再亮出错的，最后才是正在做的。 */
export function mostUrgent(statuses: ReadonlyArray<MarkStatus | undefined>): MarkStatus | undefined {
  return (['waiting', 'failed', 'running'] as const).find((status) => statuses.includes(status))
}

/** “待确认”“待回答”这类金色小标签。 */
export function PendingTag({ children }: { children: ReactNode }) {
  return <span className="xm-pending-tag">{children}</span>
}

/** 左侧栏入口上的件数。 */
export function CountBadge({ count }: { count: number }) {
  const label = `${count} 项待处理`
  return <i className="xm-count" title={label} aria-label={label}>{count > 99 ? '99+' : count}</i>
}
