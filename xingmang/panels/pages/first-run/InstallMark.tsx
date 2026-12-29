import { Icon } from '../../ui/Icon'
import { appendToName, installAccountAction, joinName } from './install-copy'
import type { InstallView } from './types'
import './first-run.css'

const radius = 6.6
const circumference = 2 * Math.PI * radius

/** 侧栏“AI 智能体”右边的小标记：离开首页以后也看得到装到哪了。只在装的时候和装不上时有。 */
export function InstallMark({ name, view }: { name: string; view: InstallView }) {
  if (view.status === 'failed') {
    const problem = view.actionHint ? installAccountAction(view.actionHint, view.credited).title
      : view.configuration === 'catalog' ? '模型列表未就绪' : view.configuration ? '配置未完成' : '安装未完成'
    const title = appendToName(name, problem)
    return <span className="first-run-mark failed" role="img" title={title} aria-label={title}><Icon name="triangle-alert" size={11} /></span>
  }
  if (view.status !== 'installing') return null
  const stage = joinName(view.stage === 'configure' ? '正在配置' : '正在安装', name)
  const title = view.percent === null ? stage : `${stage} ${view.percent}%`
  // 不知道装了多少时画四分之一圈转着走。
  const filled = circumference * (view.percent ?? 25) / 100
  return (
    <span className="first-run-mark" role="img" title={title} aria-label={title}>
      <svg width="18" height="18" viewBox="0 0 18 18" className={view.percent === null ? 'indeterminate' : undefined}>
        <circle cx="9" cy="9" r={radius} fill="none" stroke="var(--ring-track)" strokeWidth="2.4" />
        <circle cx="9" cy="9" r={radius} fill="none" stroke="#3a78d0" strokeWidth="2.4" strokeLinecap="round" strokeDasharray={`${filled} ${circumference}`} transform="rotate(-90 9 9)" />
      </svg>
    </span>
  )
}
