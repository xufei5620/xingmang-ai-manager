import type { CSSProperties, ReactNode } from 'react'
import { classNames } from '../../ui/class-names'

interface PictureProps {
  src?: string
  alt?: string
  position?: string
  className?: string
  style?: CSSProperties
  children?: ReactNode
}

/** 铺满一格的图。外面那层管圆角和描边，里面的图裁到刚好。 */
export function Picture({ src, alt = '', position, className, style, children }: PictureProps) {
  return (
    <span className={classNames('canvas-picture', className)} style={style}>
      {src && <img src={src} alt={alt} draggable={false} style={position ? { objectPosition: position } : undefined} />}
      {children}
    </span>
  )
}
