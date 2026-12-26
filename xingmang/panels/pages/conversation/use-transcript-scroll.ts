import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

interface TranscriptScrollOptions {
  view: RefObject<HTMLDivElement | null>
  /** 现在界面上最早的一轮。变了说明上面接上了较早的内容。 */
  firstTurnId: string | undefined
  /** 客户每发一句就变一次，变了就回到底部。 */
  sentKey: string
  onNearTop?(): void
}

/** 离底部这么近还算在底部。 */
const followDistance = 60
const nearTopDistance = 240

function distanceToBottom({ scrollHeight, scrollTop, clientHeight }: HTMLElement): number {
  return scrollHeight - scrollTop - clientHeight
}

/** 在底部时跟着新内容走；客户往上翻了就停在原处，翻回底部自动接上。 */
export function useTranscriptScroll({ view, firstTurnId, sentKey, onNearTop }: TranscriptScrollOptions) {
  const following = useRef(true)
  const firstTurn = useRef<{ id: string | undefined; top: number }>({ id: undefined, top: 0 })
  const nearTop = useRef(onNearTop)
  const [away, setAway] = useState(false)

  useLayoutEffect(() => {
    nearTop.current = onNearTop
  })

  const rememberFirstTurn = useCallback((id: string | undefined) => {
    const element = id === undefined ? null : view.current?.querySelector(`[data-turn="${CSS.escape(id)}"]`)
    firstTurn.current = { id, top: element?.getBoundingClientRect().top ?? 0 }
  }, [view])

  const jumpToLatest = useCallback(() => {
    following.current = true
    setAway(false)
    if (view.current) view.current.scrollTop = view.current.scrollHeight
  }, [view])

  useLayoutEffect(jumpToLatest, [jumpToLatest, sentKey])

  // 上面接上一段以后，客户正在看的那几行要留在原来的高度。
  useLayoutEffect(() => {
    const element = view.current
    const previous = firstTurn.current
    if (element && previous.id !== undefined && previous.id !== firstTurnId && !following.current) {
      const moved = element.querySelector(`[data-turn="${CSS.escape(previous.id)}"]`)
      if (moved) element.scrollTop += moved.getBoundingClientRect().top - previous.top
    }
    rememberFirstTurn(firstTurnId)
  }, [firstTurnId, rememberFirstTurn, view])

  useEffect(() => {
    const element = view.current
    if (!element) return undefined
    let lastTop = element.scrollTop
    function check() {
      if (!element) return
      setAway(!following.current && distanceToBottom(element) > followDistance)
      rememberFirstTurn(firstTurn.current.id)
      if (element.scrollTop < nearTopDistance) nearTop.current?.()
    }
    function onScroll() {
      if (!element) return
      // 往上翻是一点点动起来的，头几下离底部还很近；这时候还跟着的话，新内容一来就把客户拽回底部。
      const distance = distanceToBottom(element)
      if (distance <= 1) following.current = true
      else if (element.scrollTop < lastTop) following.current = false
      else if (distance <= followDistance) following.current = true
      lastTop = element.scrollTop
      check()
    }
    function onResize() {
      if (!element) return
      if (following.current) element.scrollTop = element.scrollHeight
      lastTop = element.scrollTop
      check()
    }
    // 展开、收起一段是客户自己点的，那一下不能把页面带到底部去。
    function onToggle(event: Event) {
      if (event.target instanceof Element && event.target.closest('[aria-expanded]')) following.current = false
    }
    const observer = new ResizeObserver(onResize)
    observer.observe(element)
    if (element.firstElementChild) observer.observe(element.firstElementChild)
    element.addEventListener('scroll', onScroll, { passive: true })
    element.addEventListener('click', onToggle, true)
    return () => {
      observer.disconnect()
      element.removeEventListener('scroll', onScroll)
      element.removeEventListener('click', onToggle, true)
    }
  }, [rememberFirstTurn, view])

  return { away, jumpToLatest }
}
