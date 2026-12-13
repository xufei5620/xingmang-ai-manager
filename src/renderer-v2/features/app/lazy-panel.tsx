import { createContext, createElement, use, useReducer, type ComponentType, type ReactNode } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { XingmangApi } from '../../../../electron/ipc-contract'
import { Button, Empty } from '../../ui'

export const PanelReporter = createContext<Pick<XingmangApi, 'reportRendererError'> | null>(null)

export function PanelRetry({ retry, onBack }: { retry(): void; onBack?(): void }) {
  return <Empty icon={TriangleAlert} title={<span role="alert">这部分暂时没有加载完成</span>}
    description="可以重新加载，或先使用其他功能。"
    action={<>
      {onBack && <Button variant="ghost" onClick={onBack}>返回创作</Button>}
      <Button variant="primary" onClick={retry}>重新加载</Button>
    </>} />
}

// Chromium 可能按模块地址记住加载失败，清掉 Promise 再 import 同一地址仍不会发请求。
// 每个面板只提供一个由 Vite 静态生成的备用入口，用户点重试才加载它。外层窗口和账号不重挂。
export function lazyPanel<M, P extends object>(
  load: () => Promise<M>,
  retryEntry: Record<string, () => Promise<M>>,
  select: (module: M) => ComponentType<P>,
  fallback?: (props: P, retry: () => void) => ReactNode,
) {
  const [reload] = Object.values(retryEntry)
  let pending: Promise<M | null> | undefined

  return function Panel(props: P) {
    const reporter = use(PanelReporter)
    const [, refresh] = useReducer((n: number) => n + 1, 0)
    function requestModule(loader: () => Promise<M>) {
      return loader().catch(() => {
        void reporter?.reportRendererError({ context: 'renderer-v2 lazy-panel', message: '按需加载界面资源失败' }).catch(() => undefined)
        return null
      })
    }
    const request = pending ??= requestModule(load)
    const module = use(request)
    if (module) return createElement(select(module), props)
    function retry() {
      if (pending === request) pending = requestModule(reload)
      refresh()
    }
    return fallback ? fallback(props, retry) : <PanelRetry retry={retry} />
  }
}
