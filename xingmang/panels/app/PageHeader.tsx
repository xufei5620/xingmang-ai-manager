import type { ReactNode } from 'react'
import { BackButton, type BackTarget } from '../ui/BackButton'

interface PageHeaderProps {
  title: string
  /** 紧跟在标题后面的东西。 */
  meta?: ReactNode
  /** 从别处走进来的页面才给，左侧栏里直接能到的不给。 */
  back?: BackTarget
  /** 右边的按钮。 */
  children?: ReactNode
}

/** 主面板顶上那一行，高 56，右边已经让开窗口按钮。 */
export function PageHeader({ title, meta, back, children }: PageHeaderProps) {
  return (
    <header className={back ? 'xm-page-header with-back' : 'xm-page-header'}>
      {back && <><BackButton {...back} /><i className="xm-page-divider" /></>}
      <h1>{title}</h1>
      {meta}
      <span className="xm-spacer" />
      {children}
    </header>
  )
}
