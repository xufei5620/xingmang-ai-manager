import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { fitView, zoomAt, type BoardNode, type BoardView, type Insets, type Point } from './board-model'
import { useBoardSize } from './use-board-size'

const restMilliseconds = 160

interface BoardViewOptions {
  root: RefObject<HTMLElement | null>
  nodes: ReadonlyArray<BoardNode>
  insets: Insets
  initial?: BoardView
}

/** 画板看到哪、放多大。平移、滚轮、缩放都改它，内容本身不动。 */
export function useBoardView({ root, nodes, insets, initial }: BoardViewOptions) {
  const size = useBoardSize(root)
  const [chosen, setChosen] = useState<BoardView | null>(initial ?? null)
  const [grid, setGrid] = useState<Point>({ x: 0, y: 0 })
  const [motion, setMotion] = useState<'still' | 'settling' | 'moving'>('still')
  const measured = useRef<{ width: number; height: number } | null>(null)
  const resting = useRef<number>(undefined)
  const view = chosen ?? fitView(nodes, size, insets)
  // 一帧里可能来好几个滚轮事件，后一个要接着前一个算，等不到重画。
  const current = useRef(view)
  current.current = view

  // 第一次量到大小就把视角定下来。不定的话，每拖一下内容的范围都变，画面会跟着手跑。
  // 之后窗口变大变小，看着的中间那一点不动。
  useLayoutEffect(() => {
    if (!size.measured) return
    const before = measured.current
    measured.current = size
    const now = current.current
    setChosen(before ? { ...now, x: now.x + (size.width - before.width) / 2, y: now.y + (size.height - before.height) / 2 } : now)
  }, [size])

  function show(next: BoardView) {
    current.current = next
    setChosen(next)
  }
  /** 手停下来以后再按新的大小重画一遍，动着的时候只挪已经画好的。 */
  function move(next: BoardView) {
    show(next)
    setMotion('moving')
    window.clearTimeout(resting.current)
    resting.current = window.setTimeout(() => setMotion('still'), restMilliseconds)
  }
  const moveRef = useRef(move)
  moveRef.current = move

  // React 绑的滚轮事件拦不住整页缩放，只能自己绑。
  useEffect(() => {
    const element = root.current
    if (!element) return undefined
    function wheel(event: WheelEvent) {
      if (!element || (event.target instanceof Element && event.target.closest('[data-board-control]'))) return
      event.preventDefault()
      const now = current.current
      const box = element.getBoundingClientRect()
      if (event.ctrlKey || event.metaKey) {
        moveRef.current(zoomAt(now, { x: event.clientX - box.left, y: event.clientY - box.top }, Math.exp(-event.deltaY * .0022)))
        return
      }
      const sideways = event.shiftKey && !event.deltaX
      const x = sideways ? event.deltaY : event.deltaX
      const y = sideways ? 0 : event.deltaY
      moveRef.current({ ...now, x: now.x - x, y: now.y - y })
      setGrid((before) => ({ x: before.x - x, y: before.y - y }))
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => {
      element.removeEventListener('wheel', wheel)
      window.clearTimeout(resting.current)
    }
  }, [root])

  return {
    size,
    view,
    grid,
    motion,
    pan(from: { view: BoardView; grid: Point }, offset: Point) {
      move({ ...from.view, x: from.view.x + offset.x, y: from.view.y + offset.y })
      setGrid({ x: from.grid.x + offset.x, y: from.grid.y + offset.y })
    },
    /** 点按钮缩放、适应画布，滑过去。 */
    settle(next: BoardView) {
      window.clearTimeout(resting.current)
      setMotion('settling')
      show(next)
    },
    stopSettling() {
      setMotion((now) => now === 'settling' ? 'still' : now)
    },
  }
}
