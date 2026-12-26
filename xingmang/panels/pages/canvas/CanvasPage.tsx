import type { ComponentProps, ReactNode } from 'react'
import { AppLayout } from '../../app/AppLayout'
import type { BackTarget } from '../../ui/BackButton'
import { CanvasColumn } from './CanvasColumn'
import './canvas.css'

interface CanvasPageProps extends ComponentProps<typeof CanvasColumn> {
  back: BackTarget
  /** 右边那一页，由外面按 `section` 挑。 */
  children: ReactNode
}

/** 画布的外框：左栏加右边一页。 */
export function CanvasPage({ back, children, ...column }: CanvasPageProps) {
  return <AppLayout appId="canvas" back={back} column={<CanvasColumn {...column} />}>{children}</AppLayout>
}
