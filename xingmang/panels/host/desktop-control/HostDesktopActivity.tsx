import type { DesktopControlActivity } from '../../../core/desktop-control-contract'
import { StepRow } from '../../pages/conversation/Steps'
import { BlockedAppCard, OperationStatusCard, OperationStopped } from '../../pages/desktop-control/DesktopCards'
import { describeStopped } from '../../pages/desktop-control/operation-state'
import type { DesktopSession } from './desktop-session'
import { toBlockedKind, toOperatedApp } from './desktop-view'

interface HostDesktopActivityProps {
  readonly session: Pick<DesktopSession, 'showDesktop' | 'continueOperation'>
  readonly activity: DesktopControlActivity | undefined
  /** 停了以后接着做，是客户再说一句话，不是恢复刚才那一次。 */
  onSay(text: string): void
}

/** 对话里跟在回答后面的那一张。等客户点允许的那一张不在这里，在输入框的位置。 */
export function HostDesktopActivity({ session, activity, onSay }: HostDesktopActivityProps) {
  if (!activity) return null
  const app = toOperatedApp(activity.app)
  switch (activity.kind) {
    case 'request':
    case 'finished':
      return null
    case 'refused':
      return <StepRow icon="circle-slash" label="未获得操作权限" note={app.name} />
    case 'unsupported':
      return <StepRow icon="circle-slash" label={activity.message} note={app.name} />
    case 'operating':
      return <OperationStatusCard app={app} status={activity.status} progress={activity.progress} onShowDesktop={() => void session.showDesktop(activity.operationId)} />
    case 'blocked':
      return <BlockedAppCard app={app} kind={toBlockedKind(activity.blocked)} continueLabel="继续" onContinue={() => void session.continueOperation(activity.operationId)} />
    case 'stopped':
      // 出错停的，再来一次多半还是一样，只说为什么；客户自己停的、中断的，给一个接着做的按钮。
      return (
        <>
          {activity.reason !== 'customer' && <p className="desktop-reply">{activity.message}</p>}
          {activity.reason !== 'failed' && <OperationStopped progress={activity.progress} onResume={() => onSay(describeStopped(activity.progress).resume)} />}
        </>
      )
  }
}
