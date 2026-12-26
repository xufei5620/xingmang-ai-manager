import { Icon } from '../../ui/Icon'
import type { OperatedApp } from './types'

export function OperatedAppIcon({ app, size }: { app: OperatedApp; size: number }) {
  return (
    <span className="desktop-app-icon" style={{ width: size, height: size, borderRadius: size * .28, background: app.iconUrl ? undefined : app.background }}>
      {app.iconUrl ? <img src={app.iconUrl} width={size * .56} height={size * .56} alt="" /> : <Icon name={app.icon ?? 'app-window'} size={size * .52} />}
    </span>
  )
}
