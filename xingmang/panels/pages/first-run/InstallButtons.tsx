import { Button } from '../../ui/controls'
import type { InstallAction, InstallCopy } from './install-copy'
import type { InstallActions } from './types'
import { usePendingAction } from './use-pending-action'

function findAction(id: InstallAction, actions: InstallActions): (() => void | Promise<void>) | undefined {
  switch (id) {
    case 'sign-in':
      return actions.onSignIn
    case 'topup':
      return actions.onTopup
    case 'install':
      return actions.onInstall
    case 'restart':
      return actions.onRestart
    case 'check-network':
      return actions.onCheckNetwork
    case 'show-steps':
      return actions.onShowSteps
  }
}

export function InstallButtons({ copy, actions }: { copy: InstallCopy; actions: InstallActions }) {
  const { pending, run } = usePendingAction()
  return copy.actions.map(({ id, label }, index) => {
    const action = findAction(id, actions)
    // 要去的那一页还没开放时，不摆一个点了没反应的按钮。
    if (!action) return null
    return (
      <Button
        key={id}
        variant={index === 0 ? 'primary' : 'plain'}
        aria-disabled={pending || undefined}
        onClick={() => run(action)}
      >
        {label}
      </Button>
    )
  })
}
