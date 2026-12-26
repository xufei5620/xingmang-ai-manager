import type { ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Icon } from '../../ui/Icon'
import { joinName } from './text'
import './page.css'

export interface PageBack {
  /** 点了会回到哪一页，例如“首页”。 */
  readonly label: string
  onBack(): void
}

/** 按钮上一直写着点了会回到哪里。压在大图上时垫一层底。 */
export function BackButton({ back, onPicture }: { readonly back: PageBack; readonly onPicture?: boolean }) {
  const name = joinName('返回', back.label)
  return (
    <button type="button" className={classNames('page-back', onPicture && 'on-picture')} title={name} aria-label={name} onClick={back.onBack}>
      <Icon name="chevron-left" size={17} /><span className="xm-nowrap">{back.label}</span>
    </button>
  )
}

interface PageHeaderProps {
  readonly title?: string
  readonly back?: PageBack
  readonly children?: ReactNode
}

/** 页面最上面一行：返回、标题、右边的按钮。右边让出窗口按钮的位置。 */
export function PageHeader({ title, back, children }: PageHeaderProps) {
  return (
    <header className={classNames('page-header', back && 'with-back')}>
      {back && <BackButton back={back} />}
      {back && title !== undefined && <i className="page-rule" />}
      {title !== undefined && <h1 className="xm-nowrap">{title}</h1>}
      <span className="xm-spacer" />
      {children}
    </header>
  )
}
