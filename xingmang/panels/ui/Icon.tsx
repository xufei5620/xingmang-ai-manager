import { createElement, type CSSProperties } from 'react'
import { iconData, type IconName } from './icon-data'

export type { IconName }

interface IconProps {
  name: IconName
  size?: number
  style?: CSSProperties
  className?: string
}

export function Icon({ name, size = 19, style, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={style}
    >
      {iconData[name].map(([tag, attributes], index) => createElement(tag, { key: index, ...attributes }))}
    </svg>
  )
}
