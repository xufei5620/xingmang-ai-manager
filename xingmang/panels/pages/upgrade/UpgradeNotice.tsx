import { useLayoutEffect, useState, type RefObject } from 'react'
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

/** 箭头尖到提示底边的距离，跟 upgrade.css 里箭头的位置对应。 */
const arrowHeight = 73

export function describeKept(toolCount: number | undefined, hasApiKey: boolean): string {
  const tools = toolCount ? `${toolCount} 个 AI 工具` : 'AI 工具'
  return hasApiKey ? `${tools}和 API Key 已保留。` : `${tools}已保留。`
}

/** 左侧栏会收成图标，窗口矮的时候行高也会变，所以量出来再放，不写死。 */
export function placeNotice(anchor: { right: number; top: number; height: number }, rootHeight: number): { left: number; bottom: number } {
  return { left: Math.round(anchor.right + 16), bottom: Math.max(12, Math.round(rootHeight - anchor.top - anchor.height / 2 - arrowHeight)) }
}

/** 老客户升级后第一次打开，告诉他原来的安装配置在哪。只出现一次，不抢正在打字的光标，也不拦后面的画面。 */
export function UpgradeNotice({ anchor, toolCount, hasApiKey = false, onView, onDismiss }: UpgradeNoticeProps) {
  const [place, setPlace] = useState<{ left: number; bottom: number }>()

  useLayoutEffect(() => {
    const target = anchor.current
    if (!target) return
    const measured = target
    function measure() {
      const box = measured.getBoundingClientRect()
      setPlace(placeNotice(box, window.innerHeight))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(target)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [anchor])

  return (
    <div
      className="upgrade-notice"
      role="region"
      // 看得见的人靠箭头知道“此处”是哪，听的人要念出名字。
      aria-label="安装配置已移至 AI 智能体"
      style={place ?? { visibility: 'hidden' }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        onDismiss()
      }}
    >
      <div>
        <b>安装配置已移至此处</b>
        <span>{describeKept(toolCount, hasApiKey)}</span>
      </div>
      <div className="upgrade-notice-buttons">
        <Button variant="primary" onClick={onView}>查看</Button>
        <Button onClick={onDismiss}>知道了</Button>
      </div>
    </div>
  )
}
