import type { ReactNode } from 'react'
import { IconButton } from '../../ui/controls'

export interface WebPanelProps {
  /** 网页地址，只显示。 */
  address: string
  /** 网页本身由外面给：它是客户项目里的代码，要放在单独隔离的地方跑。 */
  children: ReactNode
  onReload(): void
  onPickElement?(): void
}

export function WebPanel({ address, children, onReload, onPickElement }: WebPanelProps) {
  return (
    <div className="code-web">
      <div className="code-web-bar">
        <IconButton icon="refresh-cw" iconSize={16} label="刷新" onClick={onReload} />
        <span className="code-web-address" title={address}>{address}</span>
        {onPickElement && <IconButton icon="mouse-pointer-2" iconSize={16} label="选择元素并描述修改" onClick={onPickElement} />}
      </div>
      <div className="code-web-page">{children}</div>
    </div>
  )
}
