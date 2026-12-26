import { useCallback, useLayoutEffect, useRef } from 'react'
import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'

const guardMilliseconds = 500

/**
 * 占住输入框位置的卡片都用它。
 * 光标落在卡片本身：客户正在打字时按的键都不会变成回答。换上来的地方原来是“停止”“发送”，所以头半秒点了不算。
 */
export function usePromptGuard() {
  const card = useRef<HTMLDivElement>(null)
  const shownAt = useRef(0)

  useLayoutEffect(() => {
    shownAt.current = performance.now()
    // 客户正在看弹窗、菜单，或者正在别的输入框里打字时不抢焦点。
    const active = document.activeElement
    const typingElsewhere = active?.matches('input, textarea') && !card.current?.closest('.conversation')?.contains(active)
    if (!typingElsewhere && !active?.closest('[role="dialog"], [role="menu"]')) card.current?.focus({ preventScroll: true })
  }, [])

  const isReady = useCallback(() => performance.now() - shownAt.current >= guardMilliseconds, [])
  return { card, isReady }
}

export interface PromptOwnerProps {
  name: string
  logo: ProviderLogoName
  task: string
  /** 几个 AI 一起等时，这是第几个。 */
  position: number
  total: number
}

/** 不是主 AI 自己要的，最上面写明是谁、在做哪一项。 */
export function PromptOwner({ name, logo, task, position, total }: PromptOwnerProps) {
  return (
    <div className="conversation-prompt-owner">
      <span><ProviderLogo name={logo} size={15} /></span>
      <span className="xm-spacer"><b>{name}</b>{task}</span>
      {total > 1 && <small>{position} / {total}</small>}
    </div>
  )
}
