import { describe, expect, it, vi } from 'vitest'
import { composerReferenceSummary } from './WorkflowNodes'
import type { UpstreamMediaReference } from '../components/upstream-references'

vi.mock('@xyflow/react', () => ({ Handle: () => null, NodeResizer: () => null, NodeToolbar: () => null, Position: {}, useNodeConnections: () => [], useConnection: () => ({ inProgress: false }), useStore: () => undefined }))

function image(edgeId: string, batch?: boolean): UpstreamMediaReference {
  return { edgeId, sourceNodeId: `source-${edgeId}`, kind: 'image', label: '图片', mention: `@${edgeId}`, relationLabel: '图像输入', status: 'ready', ...(batch ? { batch } : {}) }
}

// 只连了提示词的图像节点（「快速文生图」模板）原来写「参考图片 0 项 · 同一素材只传一张，最多 4 张」，
// 旁边却摆着一块提示词，像是出了错（桌面创作界面走查第 7 条「输入行改字」）。
describe('composer reference summary', () => {
  it('only names the connected inputs when no reference image is wired in', () => {
    expect(composerReferenceSummary(undefined, [], 'image-generate')).toBe('已连接的输入')
    expect(composerReferenceSummary({ commerceTask: {} }, [], 'image-generate')).toBe('已连接的输入')
    expect(composerReferenceSummary(undefined, [{ ...image('a'), kind: 'video', relationLabel: '视频输入' }], 'image-generate')).toBe('已连接的输入')
  })

  it('keeps counting the reference images and their notes as before once there is one', () => {
    expect(composerReferenceSummary(undefined, [image('a'), image('b')], 'image-generate')).toBe('参考图片 2 项 · 同一素材只传一张，最多 4 张')
    expect(composerReferenceSummary({ storyboardTask: {} }, [image('a')], 'image-generate')).toBe('参考图片 1 项 · 按已保存输入顺序；未分配图片不会自动加入请求')
    expect(composerReferenceSummary({ exteriorTask: {} }, [image('a')], 'image-generate')).toBe('参考图片 1 项 · 原图与参考图按已保存角色绑定')
    expect(composerReferenceSummary(undefined, [image('a')], 'video-generate')).toBe('参考图片 1 项')
    expect(composerReferenceSummary(undefined, [image('a', true)], 'image-generate')).toBe('参考图片 1 项 · 同一素材只传一张，最多 4 张 · 整组输入的移除按钮会断开整组')
  })
})
