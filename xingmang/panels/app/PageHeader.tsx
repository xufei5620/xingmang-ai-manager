import type { ReactNode } from 'react'
import { classNames } from '../ui/class-names'
import { BackButton, type BackTarget } from '../ui/BackButton'

interface PageHeaderProps {
  /** 标题前面的图标，例如应用的方块图标。 */
  media?: ReactNode
  title: string
  /** 紧跟在标题后面的东西。 */
  meta?: ReactNode
  /** 从别处走进来的页面才给，左侧栏里直接能到的不给。 */
  back?: BackTarget
  /** 右边的按钮。 */
  children?: ReactNode
}

/** 主面板顶上那一行，高 56，右边已经让开窗口按钮。 */
export function PageHeader({ media, title, meta, back, children }: PageHeaderProps) {
  return (
    <header className={classNames('xm-page-header', back && 'with-back', media !== undefined && 'with-media')}>
      {back && <><BackButton {...back} /><i className="xm-page-divider" /></>}
      {media}
      <h1>{title}</h1>
      {meta}
      <span className="xm-spacer" />
      {children}
    </header>
  )
}
