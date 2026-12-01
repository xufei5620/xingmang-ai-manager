import { createElement, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { NodeProps } from '@xyflow/react'
import { CanvasDownloadRecoveryProvider, CanvasModelAvailabilityProvider, CanvasNodeViewProvider, nodeTypes, registerNodeChangeHandlers, type CanvasNode } from './WorkflowNodes'
import type { WorkflowNodeData } from '../model'
import type { CanvasDownloadRecovery } from '../runtime/download-recovery'

vi.mock('@xyflow/react', () => ({
  Handle: (props: { id?: string; style?: CSSProperties; className?: string }) => createElement('span', { 'data-handle': props.id, style: props.style, className: props.className }),
  NodeResizer: () => null,
  NodeToolbar: (props: { children: ReactNode }) => createElement('aside', null, props.children),
  Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
  useNodeConnections: vi.fn(() => []),
  useConnection: () => ({ inProgress: false }),
  useStore: (select: (state: { width: number; height: number; transform: number[]; nodeLookup: Map<string, unknown> }) => unknown) => select({ width: 1200, height: 900, transform: [0, 0, 1], nodeLookup: new Map() }),
}))

type Handlers = Parameters<typeof registerNodeChangeHandlers>[0]
type AvailabilityProps = ComponentProps<typeof CanvasModelAvailabilityProvider>
type NodeViewProps = ComponentProps<typeof CanvasNodeViewProvider>
type RecoveryProps = ComponentProps<typeof CanvasDownloadRecoveryProvider>

function registerHandlers(listed: Partial<Record<keyof Handlers, unknown>>) {
  registerNodeChangeHandlers(new Proxy(listed, {
    get: (target, key) => key in target ? target[key as keyof Handlers] : key === 'isPortCompatible' ? () => true : () => undefined,
  }) as unknown as Handlers)
}

const failed: Partial<WorkflowNodeData> = { status: 'failed', errorMessage: '图片已生成但下载失败，本次可能已扣费，请勿立即重复提交；请先检查网络，稍后再重新生成' }

function renderImageNode(recovery: CanvasDownloadRecovery | null, data: Partial<WorkflowNodeData> = failed, view: Partial<Omit<NodeViewProps, 'children'>> = {}): string {
  const props: NodeProps<CanvasNode> = {
    id: 'image', type: 'image-generate', data: { prompt: '一只猫', model: 'gpt-image-2', status: 'idle', ...data }, selected: true,
    dragging: false, draggable: true, deletable: true, selectable: true, isConnectable: true,
    positionAbsoluteX: 0, positionAbsoluteY: 0, zIndex: 0,
  }
  const availability: Omit<AvailabilityProps, 'children'> = { connected: true, imageModels: ['gpt-image-2'], videoModels: [], textModels: [] }
  const nodeView: Omit<NodeViewProps, 'children'> = { lod: 'detail', ...view }
  const recoveries: Omit<RecoveryProps, 'children'> = { recoveries: new Map(recovery ? [['image', recovery]] : []) }
  return renderToStaticMarkup(createElement(CanvasModelAvailabilityProvider, availability as AvailabilityProps,
    createElement(CanvasNodeViewProvider, nodeView as NodeViewProps,
      createElement(CanvasDownloadRecoveryProvider, recoveries as RecoveryProps, createElement(nodeTypes['image-generate'], props)))))
}

function button(markup: string): string | undefined {
  return markup.match(/<button[^>]*data-testid="node-download-retry"[^>]*>.*?<\/button>/)?.[0]
}

function note(markup: string): string | undefined {
  return markup.match(/data-testid="node-download-retry-note">([^<]*)</)?.[1]
}

describe('重新下载 in a failed image node', () => {
  it('shows the button and its note in the failure box while the host still holds the link', () => {
    registerHandlers({ onRetryImageDownload: vi.fn() })
    const markup = renderImageNode({ runId: 'run-1', offered: true })
    expect(markup).toContain('生成失败')
    expect(button(markup)).toContain('>重新下载</button>')
    expect(button(markup)).not.toContain('disabled')
    expect(note(markup)).toBe('图片仍可重新下载，不会再次产生扣费')
    expect(markup.indexOf('data-testid="node-download-retry"')).toBeGreaterThan(markup.indexOf('wf-media-failure'))
  })

  it('says it is downloading and cannot be pressed twice', () => {
    registerHandlers({ onRetryImageDownload: vi.fn() })
    const markup = renderImageNode({ runId: 'run-1', offered: true, busy: true })
    expect(button(markup)).toContain('正在重新下载…')
    expect(button(markup)).toContain('disabled')
  })

  it('keeps the host words and the button after a try that can be repeated', () => {
    registerHandlers({ onRetryImageDownload: vi.fn() })
    const markup = renderImageNode({ runId: 'run-1', offered: true, note: '重新下载未成功，请检查网络后重试' })
    expect(button(markup)).toBeDefined()
    expect(note(markup)).toBe('重新下载未成功，请检查网络后重试')
  })

  it('leaves only the words once the link has expired', () => {
    registerHandlers({ onRetryImageDownload: vi.fn() })
    const markup = renderImageNode({ runId: 'run-1', offered: false, note: '下载链接已失效，无法取回该图片。如已扣费，请联系客服核对' })
    expect(button(markup)).toBeUndefined()
    expect(note(markup)).toBe('下载链接已失效，无法取回该图片。如已扣费，请联系客服核对')
  })

  it('shows nothing extra on a node the host has no link for, or once it is no longer failed', () => {
    registerHandlers({ onRetryImageDownload: vi.fn() })
    expect(renderImageNode(null)).not.toContain('node-download-retry')
    expect(renderImageNode({ runId: 'run-1', offered: true }, { status: 'idle' })).not.toContain('node-download-retry')
  })

  it('has no button where the editor has no such entry, and none to press in a project that cannot run or is read-only', () => {
    registerHandlers({ onRetryImageDownload: undefined })
    expect(button(renderImageNode({ runId: 'run-1', offered: true }))).toBeUndefined()
    registerHandlers({ onRetryImageDownload: vi.fn() })
    expect(button(renderImageNode({ runId: 'run-1', offered: true }, failed, { canRun: false }))).toContain('disabled')
    // A read-only node shows no failure box at all, so it has no button to press either.
    expect(button(renderImageNode({ runId: 'run-1', offered: true }, failed, { readOnly: true }))).toBeUndefined()
  })
})
