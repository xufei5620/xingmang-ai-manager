import { readFileSync } from 'node:fs'
import { createElement, isValidElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CanvasErrorBoundary } from './CanvasErrorBoundary'

function elements(root: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(root)) return root.flatMap(elements)
  if (!isValidElement<Record<string, unknown>>(root)) return []
  return [root, ...elements(root.props.children)]
}

describe('CanvasErrorBoundary', () => {
  it('renders children normally when no error has occurred', () => {
    const html = renderToStaticMarkup(
      createElement(CanvasErrorBoundary, { scope: 'overlay', label: '图层编辑器' }, createElement('div', null, '正常内容')),
    )
    expect(html).toContain('正常内容')
    expect(html).not.toContain('画布局部渲染异常')
  })

  it('renders a friendly Chinese overlay fallback, supports retry and close, and clears on resetKey change', () => {
    const onError = vi.fn()
    const onReset = vi.fn()
    const onClose = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const boundary = new CanvasErrorBoundary({
        scope: 'overlay',
        label: '视频帧编辑器',
        resetKey: 'session-1',
        onError,
        onReset,
        onClose,
        children: createElement('div', null, '正常内容'),
      })
      boundary.setState = (updater: unknown) => {
        const patch = typeof updater === 'function'
          ? (updater as (prev: typeof boundary.state) => Partial<typeof boundary.state>)(boundary.state)
          : updater as Partial<typeof boundary.state>
        boundary.state = { ...boundary.state, ...patch }
      }

      const derived = CanvasErrorBoundary.getDerivedStateFromError()
      boundary.state = { ...boundary.state, ...derived }
      const boom = new Error('render boom')
      boundary.componentDidCatch(boom, { componentStack: '\n at VideoFrameEditor' })
      expect(onError).toHaveBeenCalledWith(boom, { componentStack: '\n at VideoFrameEditor' })

      const fallbackTree = boundary.render()
      const markup = renderToStaticMarkup(fallbackTree as ReactElement)
      expect(markup).toContain('画布局部渲染异常，点击重试')
      expect(markup).toContain('视频帧编辑器')
      expect(markup).toContain('role="alert"')
      expect(markup).not.toContain('重新加载')

      const buttons = elements(fallbackTree).filter((node) => node.type === 'button')
      expect(buttons).toHaveLength(2)
      ;(buttons[1].props.onClick as () => void)()
      expect(onClose).toHaveBeenCalledOnce()

      ;(buttons[0].props.onClick as () => void)()
      expect(onReset).toHaveBeenCalledOnce()
      expect(boundary.state.hasError).toBe(false)
      expect(renderToStaticMarkup(boundary.render() as ReactElement)).toContain('正常内容')

      // Switching resetKey clears a caught error automatically.
      boundary.state = { hasError: true, lastResetKey: 'session-1' }
      const cleared = CanvasErrorBoundary.getDerivedStateFromProps(
        { scope: 'overlay', resetKey: 'session-2', children: null },
        boundary.state,
      )
      expect(cleared).toEqual({ hasError: false, lastResetKey: 'session-2' })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('offers reload button when used at app scope', () => {
    const reload = vi.fn()
    vi.stubGlobal('window', { location: { reload } })
    try {
      const boundary = new CanvasErrorBoundary({
        scope: 'app',
        children: createElement('div', null, 'App'),
      })
      boundary.state = { ...boundary.state, ...CanvasErrorBoundary.getDerivedStateFromError() }
      const fallbackTree = boundary.render()
      const markup = renderToStaticMarkup(fallbackTree as ReactElement)
      expect(markup).toContain('画布局部渲染异常，点击重试')
      expect(markup).toContain('重新加载')
      const buttons = elements(fallbackTree).filter((node) => node.type === 'button')
      expect(buttons).toHaveLength(2)
      ;(buttons[1].props.onClick as () => void)()
      expect(reload).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('wraps App and heavy overlays (LayerEditor, TimelineDock, VideoFrameEditor) in error boundaries', () => {
    const main = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8')
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
    const imageTools = readFileSync(new URL('../image-tools/ImageToolControls.tsx', import.meta.url), 'utf8')
    const timelineHost = readFileSync(new URL('./timeline/CanvasTimelineDockHost.tsx', import.meta.url), 'utf8')
    expect(main).toContain('<CanvasErrorBoundary scope="app">')
    expect(imageTools).toContain('<CanvasErrorBoundary scope="overlay" label="图层编辑器"')
    expect(timelineHost).toContain('<CanvasErrorBoundary scope="overlay" label="时间轴"')
    expect(app).toContain('<CanvasErrorBoundary scope="overlay" label="时间轴"')
    expect(app).toContain('<CanvasErrorBoundary scope="overlay" label="视频帧编辑器"')
  })
})
