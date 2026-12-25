import { Icon, type IconName } from '../ui/Icon'

export interface WindowActions {
  minimize(): void
  toggleMaximize(): void
  close(): void
}

const buttons: ReadonlyArray<{ action: keyof WindowActions; icon: IconName; size: number; label: string }> = [
  { action: 'minimize', icon: 'minus', size: 15, label: '最小化' },
  { action: 'toggleMaximize', icon: 'square', size: 11.5, label: '最大化' },
  { action: 'close', icon: 'x', size: 16, label: '关闭' },
]

/** Windows 和 Linux 用。Mac 的三个按钮由系统画在左上角。 */
export function WindowControls({ actions, maximized }: { actions: WindowActions; maximized?: boolean }) {
  return (
    <div className="xm-window-controls">
      {buttons.map(({ action, icon, size, label }) => {
        const text = action === 'toggleMaximize' && maximized ? '还原' : label
        return (
          <button key={action} type="button" tabIndex={-1} className={action} title={text} aria-label={text} onClick={() => actions[action]()}>
            <Icon name={action === 'toggleMaximize' && maximized ? 'copy' : icon} size={size} />
          </button>
        )
      })}
    </div>
  )
}
