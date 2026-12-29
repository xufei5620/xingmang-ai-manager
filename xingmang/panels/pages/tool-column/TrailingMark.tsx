import { Icon } from '../../ui/Icon'
import { StatusMark } from '../../ui/marks'
import type { TalkMarks } from './types'

/** 一行只有一个记号：等客户处理、没做完、正在做，都没有时才说在原版里开着、有新回答。 */
export function TrailingMark({ marks: { status, openInNativeApp, unread }, toolName, label }: { marks: TalkMarks; toolName: string; label?: string }) {
  if (status) return <StatusMark status={status} label={label} />
  if (openInNativeApp) return <span className="tool-native-mark" role="img" aria-label={`正在 ${toolName} 中打开`}><Icon name="app-window" size={15} /></span>
  return unread ? <i className="tool-unread" role="img" title={label} aria-label={label ?? '有新回答'} /> : null
}
