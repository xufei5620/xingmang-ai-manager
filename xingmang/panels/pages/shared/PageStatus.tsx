import type { ReactNode } from 'react'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import './page.css'

/** 转着圈的一句“正在…”。 */
export function WorkingLabel({ children }: { readonly children: ReactNode }) {
  return <span className="page-working" role="status"><Icon name="loader-circle" size={16} />{children}</span>
}

interface PageStatusProps {
  readonly loading: string
  /** 给了就是没读到，写原因；重读有用的再给一个重新读取。 */
  readonly failure?: string
  onRetry?(): void
}

export function PageStatus({ loading, failure, onRetry }: PageStatusProps) {
  if (failure === undefined) return <div className="page-status"><WorkingLabel>{loading}</WorkingLabel></div>
  return (
    <div className="page-status" role="alert">
      <b>{failure}</b>
      {onRetry && <Button onClick={onRetry}><Icon name="refresh-cw" size={16} />重新读取</Button>}
    </div>
  )
}

export function PageEmpty({ title, imageHeight, children }: { readonly title: string; readonly imageHeight: number; readonly children?: ReactNode }) {
  return (
    <div className="page-empty">
      <img src={emptyBird} height={imageHeight} alt="" />
      <b>{title}</b>
      {children}
    </div>
  )
}
