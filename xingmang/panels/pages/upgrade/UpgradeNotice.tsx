import { useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '../../ui/controls'
import './upgrade.css'

interface UpgradeNoticeProps {
  /** 左侧栏的“AI 智能体”。它没显示时不要放这个提示，不然箭头指着空处。 */
  anchor: RefObject<HTMLElement | null>
  /** 装着几个工具。数不出来就不给，不写数字。 */
  toolCount?: number
  hasApiKey?: boolean
  onView(): void
  onDismiss(): void
}

/** 平时箭头尖到提示底边的距离，跟 upgrade.css 里箭头的位置对应。 */
const arrowHeight = 73
/** 箭头是转了 45 度的小方块，尖在它的正中间。 */
const arrowHalf = 7
const rowGap = 16

export function describeKept(toolCount: number | undefined, hasApiKey: boolean): string {
  const tools = toolCount ? `${toolCount} 个 AI 工具` : 'AI 工具'
  return hasApiKey ? `${tools}和 API Key 已保留。` : `${tools}已保留。`
}

/**
 * 左侧栏会收成图标，窗口矮的时候行高也会变，所以量出来再放，不写死。
 * 那一行离窗口底太近时提示不能再往下，改由箭头自己往下跟，始终对着那一行的中间。
 */
export function placeNotice(anchor: { right: number; top: number; height: number }, rootHeight: number): { left: number; bottom: number; arrow: number } {
  const middle = rootHeight - anchor.top - anchor.height / 2
  const bottom = Math.max(8, Math.round(middle - arrowHeight))
  return { left: Math.round(anchor.right + rowGap), bottom, arrow: Math.round(middle - bottom) - arrowHalf }
}

function placementStyle({ left, bottom, arrow }: ReturnType<typeof placeNotice>): CSSProperties {
  return { '--upgrade-left': `${left}px`, '--upgrade-gap': `${rowGap}px`, bottom, '--upgrade-arrow': `${arrow}px` } as CSSProperties
}

/** 老客户升级后第一次打开，告诉他原来的安装配置在哪。只出现一次，不抢正在打字的光标，也不拦后面的画面。 */
export function UpgradeNotice({ anchor, toolCount, hasApiKey = false, onView, onDismiss }: UpgradeNoticeProps) {
  const card = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ offset: ReturnType<typeof placeNotice>; inline: HTMLElement | null }>()

  useLayoutEffect(() => {
    const target = anchor.current
    if (!target || !card.current) return
    const measured = target
    const composer = target.closest('.xm-app')?.querySelector('.home-composer')
    // 始终按带箭头的原尺寸判断。收成一行后再量它自己，会在两种排法之间来回跳。
    const { width, height } = card.current.getBoundingClientRect()
    function measure() {
      const offset = placeNotice(measured.getBoundingClientRect(), window.innerHeight)
      const bottom = window.innerHeight - offset.bottom
      const box = composer?.getBoundingClientRect()
      const overlaps = box && offset.left < box.right && offset.left + width > box.left
        && bottom > box.top && bottom - height < box.bottom
      setPlace({ offset, inline: overlaps ? composer?.parentElement ?? null : null })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(target)
    if (composer) observer.observe(composer)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [anchor])

  const inline = place?.inline
  const notice = (
    <div
      ref={card}
      className={inline ? 'upgrade-notice inline' : 'upgrade-notice'}
      role="region"
      // 看得见的人靠箭头知道“此处”是哪，听的人要念出名字。
      aria-label="安装配置已移至 AI 智能体"
      style={inline ? undefined : place ? placementStyle(place.offset) : { visibility: 'hidden' }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        onDismiss()
      }}
    >
      <div>
        <b>{inline ? '安装配置已移至 AI 智能体' : '安装配置已移至此处'}</b>
        <span>{describeKept(toolCount, hasApiKey)}</span>
      </div>
      <div className="upgrade-notice-buttons">
        <Button variant="primary" onClick={onView}>查看</Button>
        <Button onClick={onDismiss}>知道了</Button>
      </div>
    </div>
  )
  // 矮窗口里直接排在输入框下面，附件和安装进度撑高输入框时也能跟着往下走。
  return inline ? createPortal(notice, inline) : notice
}
