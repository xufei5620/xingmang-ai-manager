import { describe, expect, it } from 'vitest'
import {
  parseCanvasAssetQuery,
  parseCanvasAssetId,
  parseCanvasCreateProjectContent,
  parseCanvasImageDownloadRetryInput,
  parseCanvasImageEditInput,
  parseCanvasImageGenerateInput,
  parseCanvasPromptPresetId,
  parseCanvasPromptPresetInput,
  parseCanvasPromptPresetUpdate,
  parseCanvasRenameAssetInput,
  parseCanvasUpdateAssetMetadataInput,
  parseCanvasStartRunInput,
  parseCanvasVideoGenerateInput,
  parseCanvasVideoTaskId,
  parseImageGenerateInput,
  canvasNotificationText,
  canvasSaveFileName,
  requiredCanvasString,
  requiredCanvasText,
} from './canvas-request-parser'
import { canvasRunImageToolNodeLabels, canvasRunKernelOnlyNodeLabels } from './canvas-run-contract'

const kernelRefusal = '桌面版暂不支持，本次未提交任何付费请求'
// What the desktop parsed before picture roles and video reference orders ran (画布完善第 8 条).
const referenceOrderOff = { frameExtract: true, imageTools: true, referenceOrder: false }

function kernelNode(kind: string, extra: Record<string, unknown>) {
  return structuredClone({
    graph: { nodes: [{ id: 'node', kind, definitionVersion: 1, data: { prompt: 'p', model: 'm', ...extra } }], edges: [] },
    scope: { kind: 'all' },
  })
}

describe('canvas request parser', () => {
  it('accepts bounded multiline document text while rejecting unsafe controls and oversized UTF-8', () => {
    const document = '{\r\n\t"name": "测试"\r\n}'
    expect(requiredCanvasText(document, '画布项目内容', 128)).toBe(document)
    expect(() => requiredCanvasText('line\u0000break', '画布项目内容', 128)).toThrow('画布项目内容格式错误')
    expect(() => requiredCanvasText('line\u000bbreak', '画布项目内容', 128)).toThrow('画布项目内容格式错误')
    expect(() => requiredCanvasText('测试', '画布项目内容', 5)).toThrow('画布项目内容格式错误')
  })

  it('accepts bounded asset paging, filtering and search', () => {
    expect(parseCanvasAssetQuery({ offset: 24, limit: 24, mediaType: 'image', search: ' 产品图 ' })).toEqual({
      offset: 24, limit: 24, mediaType: 'image', search: '产品图',
    })
    expect(parseCanvasAssetQuery(undefined)).toEqual({})
  })

  it('rejects hostile or unbounded asset queries', () => {
    expect(() => parseCanvasAssetQuery({ offset: -1 })).toThrow('分页位置')
    expect(() => parseCanvasAssetQuery({ limit: 101 })).toThrow('分页数量')
    expect(parseCanvasAssetQuery({ mediaType: 'video' })).toMatchObject({ mediaType: 'video' })
    expect(() => parseCanvasAssetQuery({ search: 'bad\0query' })).toThrow('搜索内容')
    expect(() => parseCanvasAssetQuery({ apiKey: 'secret' })).toThrow('未知字段')
  })

  it('parses asset organization filters and bounded metadata mutations', () => {
    const assetId = 'a'.repeat(43)
    expect(parseCanvasAssetQuery({
      view: 'favorites', tag: ' 角色 ', source: 'generated', sort: 'name-asc',
    })).toEqual({
      offset: 0, limit: 24, mediaType: 'all', view: 'favorites', tag: '角色', source: 'generated', sort: 'name-asc',
    })
    expect(parseCanvasUpdateAssetMetadataInput({ assetId, favorite: false, tags: [' 角色 ', '主视觉'] })).toEqual({
      assetId, favorite: false, tags: ['角色', '主视觉'],
    })
    expect(parseCanvasAssetId(assetId)).toBe(assetId)
    // The recycle bin is a view like the others; rejecting it here would make
    // the bin unreachable through the real bridge.
    expect(parseCanvasAssetQuery({ view: 'trash' })).toMatchObject({ view: 'trash' })
    // Deep paging must reach the whole indexed library, not the first twenty pages.
    expect(parseCanvasAssetQuery({ offset: 20_000 })).toMatchObject({ offset: 20_000 })
    expect(() => parseCanvasAssetQuery({ offset: 20_001 })).toThrow('分页位置')
    expect(parseCanvasAssetQuery({ prompt: ' 一只橘猫 ', runId: 'run-1', nodeId: 'node-7' })).toMatchObject({
      prompt: '一只橘猫', runId: 'run-1', nodeId: 'node-7',
    })
    expect(() => parseCanvasAssetQuery({ prompt: 'bad\0prompt' })).toThrow('提示词筛选')
    expect(() => parseCanvasAssetQuery({ prompt: 'x'.repeat(2_001) })).toThrow('提示词筛选')
    expect(() => parseCanvasAssetQuery({ runId: 'bad\0run' })).toThrow('运行标识')
    expect(() => parseCanvasAssetQuery({ nodeId: '' })).toThrow('节点标识')
    expect(() => parseCanvasAssetQuery({ view: 'secret' })).toThrow('快速视图')
    expect(() => parseCanvasAssetQuery({ source: 'remote' })).toThrow('来源筛选')
    expect(() => parseCanvasAssetQuery({ sort: 'random' })).toThrow('排序')
    expect(() => parseCanvasUpdateAssetMetadataInput({ assetId })).toThrow('不能为空')
    expect(() => parseCanvasUpdateAssetMetadataInput({ assetId, tags: ['角色', '角色'] })).toThrow('不能重复')
    expect(() => parseCanvasUpdateAssetMetadataInput({ assetId, favorite: true, apiKey: 'secret' })).toThrow('未知字段')
  })

  it('accepts safe logical asset names and rejects path-like rename payloads', () => {
    const assetId = 'a'.repeat(43)
    expect(parseCanvasRenameAssetInput({ assetId, displayName: ' 产品主视觉 ' })).toEqual({
      assetId,
      displayName: '产品主视觉',
    })
    expect(parseCanvasRenameAssetInput({ assetId, displayName: 'x'.repeat(120) }).displayName).toHaveLength(120)
    for (const displayName of ['', 'x'.repeat(121), 'bad\0name', 'folder/name', 'folder\\name']) {
      expect(() => parseCanvasRenameAssetInput({ assetId, displayName })).toThrow('显示名称格式错误')
    }
    expect(() => parseCanvasRenameAssetInput({ assetId: '../secret', displayName: '名称' })).toThrow('资产标识格式错误')
    expect(() => parseCanvasRenameAssetInput({ assetId, displayName: '名称', apiKey: 'secret' })).toThrow('未知字段')
  })

  it('accepts a bounded image request', () => {
    expect(parseCanvasImageGenerateInput({
      requestId: 'run-1',
      group: '生图分组',
      model: 'gpt-image-2',
      prompt: '生成一张产品图',
      size: '1024x1024',
      quality: 'high',
      imageResolution: '4K',
    })).toEqual({
      requestId: 'run-1',
      group: '生图分组',
      model: 'gpt-image-2',
      prompt: '生成一张产品图',
      size: '1024x1024',
      quality: 'high',
      imageResolution: '4K',
    })
  })

  it('rejects unknown fields and hostile strings', () => {
    expect(() => parseCanvasImageGenerateInput({
      requestId: 'run-1', group: 'g', model: 'm', prompt: 'p', apiKey: 'secret',
    })).toThrow('未知字段')
    expect(() => requiredCanvasString('bad\0value', '值', 20)).toThrow('值格式错误')
  })

  it('accepts multi-line prompts on every paid path but still rejects control characters', () => {
    // The node prompt editor is a multi-line box and presets are stored with
    // line breaks, yet every prompt used to go through the identifier-grade
    // check that treats \n as a control character, so no structured prompt
    // could ever be run.
    const prompt = '生成角色的多视图；上下板块展示。\n上方板块：正面、半侧面、背面。\n\t缩进也是普通内容。'

    expect(parseCanvasImageGenerateInput({
      requestId: 'run-1', group: 'g', model: 'm', prompt,
    }).prompt).toBe(prompt)

    expect(parseCanvasVideoGenerateInput({
      requestId: 'run-1', group: 'g', model: 'm', prompt, seconds: '5',
    }).prompt).toBe(prompt)

    const graph = { nodes: [{ id: 'image', kind: 'image', definitionVersion: 1, data: { prompt, model: 'm' } }], edges: [] }
    expect(parseCanvasStartRunInput({ graph, scope: { kind: 'all' } }).graph.nodes[0].data.prompt).toBe(prompt)

    for (const hostile of ['bad\0value', 'bad\x07value', 'bad\x1Bvalue']) {
      expect(() => parseCanvasImageGenerateInput({
        requestId: 'run-1', group: 'g', model: 'm', prompt: hostile,
      })).toThrow('提示词格式错误')
      expect(() => parseCanvasStartRunInput({
        graph: { nodes: [{ id: 'image', kind: 'image', definitionVersion: 1, data: { prompt: hostile, model: 'm' } }], edges: [] },
        scope: { kind: 'all' },
      })).toThrow('提示词格式错误')
    }

    // Identifiers must keep the stricter rule.
    expect(() => parseCanvasImageGenerateInput({
      requestId: 'run-1', group: 'g', model: 'model\nwith-break', prompt: '正常提示词',
    })).toThrow('模型格式错误')
  })

  it('holds canvas image requests to the stricter chat-page bounds', () => {
    const base = { requestId: 'run-1', group: 'g', prompt: 'p' }
    expect(parseCanvasImageGenerateInput({ ...base, model: 'm'.repeat(128), size: 's'.repeat(32) }))
      .toEqual({ ...base, model: 'm'.repeat(128), size: 's'.repeat(32) })
    expect(() => parseCanvasImageGenerateInput({ ...base, model: 'm'.repeat(129) })).toThrow('画布生图模型格式错误')
    expect(() => parseCanvasImageGenerateInput({ ...base, model: 'm', size: 's'.repeat(33) })).toThrow('画布生图尺寸格式错误')
  })

  it('applies one image standard to the chat page and the canvas, each with its own wording', () => {
    const chat = { prefix: '生图', unknownFields: '生图请求格式错误' }
    const base = { requestId: 'run-1', group: 'g', model: 'm', prompt: 'p' }
    const hostile: Array<[Record<string, unknown>, string]> = [
      [{ ...base, apiKey: 'secret' }, '请求'],
      [{ ...base, requestId: 'run\t1' }, '请求标识格式错误'],
      [{ ...base, group: 'g'.repeat(129) }, '分组格式错误'],
      [{ ...base, model: 'm\x7F' }, '模型格式错误'],
      [{ ...base, prompt: 'bad\x0Cvalue' }, '提示词格式错误'],
      [{ ...base, size: '1024x1024\n' }, '尺寸格式错误'],
      [{ ...base, quality: ['high'] }, '画质格式错误'],
      [{ ...base, imageResolution: { toString: () => '4K' } }, '清晰度格式错误'],
    ]
    for (const [input, suffix] of hostile) {
      expect(() => parseImageGenerateInput(input, chat)).toThrow(suffix)
      expect(() => parseCanvasImageGenerateInput(input)).toThrow(suffix)
    }
    expect(() => parseImageGenerateInput({ ...base, apiKey: 'secret' }, chat)).toThrow(/^生图请求格式错误$/)
    expect(() => parseImageGenerateInput([], chat)).toThrow(/^生图请求格式错误$/)
    expect(() => parseImageGenerateInput({ ...base, model: '' }, chat)).toThrow(/^生图模型格式错误$/)

    const accepted = { ...base, prompt: '多行\n\t提示词', size: '1024x1024', quality: 'auto', imageResolution: '2K' }
    expect(parseImageGenerateInput(accepted, chat)).toEqual(accepted)
    expect(parseCanvasImageGenerateInput(accepted)).toEqual(accepted)
  })

  it('rejects unsupported quality values', () => {
    expect(() => parseCanvasImageGenerateInput({
      requestId: 'run-1', group: 'g', model: 'm', prompt: 'p', quality: 'ultra',
    })).toThrow('画质格式错误')
  })

  it('rejects unsupported image clarity values at both canvas boundaries', () => {
    expect(() => parseCanvasImageGenerateInput({
      requestId: 'run-1', group: 'g', model: 'm', prompt: 'p', imageResolution: '8K',
    })).toThrow('清晰度格式错误')
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: [{ id: 'image', kind: 'image', definitionVersion: 1, data: { prompt: 'p', model: 'm', imageResolution: '8K' } }], edges: [] },
      scope: { kind: 'all' },
    })).toThrow('清晰度不受支持')
  })

  it('accepts exact bounded video requests and rejects credentials or duration ambiguity', () => {
    expect(parseCanvasVideoGenerateInput({
      requestId: 'video-1', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '15',
      imageAssetId: 'a'.repeat(43), width: 720, height: 1280,
    })).toEqual({
      requestId: 'video-1', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '15',
      imageAssetId: 'a'.repeat(43), width: 720, height: 1280,
    })
    expect(() => parseCanvasVideoGenerateInput({
      requestId: 'video-1', group: 'g', model: 'm', prompt: 'p', seconds: '16',
    })).toThrow('1-15 秒')
    expect(() => parseCanvasVideoGenerateInput({
      requestId: 'video-1', group: 'g', model: 'm', prompt: 'p', seconds: '5', apiKey: 'secret',
    })).toThrow('未知字段')
    expect(() => parseCanvasVideoGenerateInput({
      requestId: 'video-1', group: 'g', model: 'm', prompt: 'p', seconds: '5', width: 1280,
    })).toThrow('比例不受支持')
    const minimax = {
      requestId: 'minimax-1', group: 'video', model: 'minimax-h3-base', prompt: '多参考视频', seconds: '10',
      mode: 'ref2va', resolution: '720p', aspectRatio: '21:9', promptOptimization: true,
      imageAssetIds: ['a'.repeat(43), 'b'.repeat(43)],
      videoAssetIds: ['v'.repeat(43)],
      audioAssetIds: ['m'.repeat(43)],
    }
    expect(parseCanvasVideoGenerateInput(minimax)).toEqual(minimax)
    expect(() => parseCanvasVideoGenerateInput({ ...minimax, imageAssetIds: Array(10).fill('a'.repeat(43)) }))
      .toThrow('数量格式错误')
    expect(() => parseCanvasVideoGenerateInput({ ...minimax, mode: 'unknown' }))
      .toThrow('生成模式不受支持')
  })

  it('accepts only a bounded opaque video task id', () => {
    expect(parseCanvasVideoTaskId('video_task.123:queued')).toBe('video_task.123:queued')
    for (const input of ['', '../video-task', 'video task', 'x'.repeat(257), { taskId: 'video-task' }]) {
      expect(() => parseCanvasVideoTaskId(input)).toThrow('视频任务标识格式错误')
    }
  })

  it('accepts one to four distinct local asset ids for image editing', () => {
    const ids = ['a'.repeat(43), 'b'.repeat(43)]
    expect(parseCanvasImageEditInput({
      requestId: 'edit-1', group: '生图分组', model: 'gpt-image-2', prompt: '改成夜景',
      sourceAssetIds: ids,
    })).toEqual({
      requestId: 'edit-1', group: '生图分组', model: 'gpt-image-2', prompt: '改成夜景',
      sourceAssetIds: ids,
    })
  })

  it('rejects unsafe image-edit asset lists and unknown fields', () => {
    const id = 'a'.repeat(43)
    const base = { requestId: 'edit-1', group: 'g', model: 'm', prompt: 'p' }
    expect(() => parseCanvasImageEditInput({ ...base, sourceAssetIds: [] })).toThrow('参考图数量')
    expect(() => parseCanvasImageEditInput({ ...base, sourceAssetIds: Array(5).fill(id) })).toThrow('参考图数量')
    expect(() => parseCanvasImageEditInput({ ...base, sourceAssetIds: [id, id] })).toThrow('不能重复')
    expect(() => parseCanvasImageEditInput({ ...base, sourceAssetIds: ['../secret'] })).toThrow('资产标识格式错误')
    expect(() => parseCanvasImageEditInput({ ...base, sourceAssetIds: [id], apiKey: 'secret' })).toThrow('未知字段')
  })

  it('parses exact prompt preset create and update payloads', () => {
    expect(parseCanvasPromptPresetInput({ name: ' 商品图 ', prompt: ' 棚拍 ', tags: ['商品'] })).toEqual({ name: '商品图', prompt: '棚拍', tags: ['商品'] })
    expect(parseCanvasPromptPresetUpdate({ id: 'preset-id-0000000000000001', tags: [] })).toEqual({ id: 'preset-id-0000000000000001', tags: [] })
    expect(parseCanvasPromptPresetId('preset-id-0000000000000001')).toBe('preset-id-0000000000000001')
  })

  it('rejects hostile or ambiguous prompt preset payloads', () => {
    expect(() => parseCanvasPromptPresetInput({ name: 'x', prompt: '<img onerror=alert(1)>', apiKey: 'secret' })).toThrow('未知字段')
    expect(() => parseCanvasPromptPresetInput({ name: 'bad\0', prompt: 'p' })).toThrow('名称格式')
    expect(() => parseCanvasPromptPresetInput({ name: 'x', prompt: 'p', tags: ['a', 'a'] })).toThrow('不能重复')
    expect(() => parseCanvasPromptPresetUpdate({ id: 'preset-id-0000000000000001' })).toThrow('更新内容为空')
    expect(() => parseCanvasPromptPresetId('../secret')).toThrow('标识格式')
  })

  it('parses bounded scoped workflow runs without accepting unknown node kinds', () => {
    const input = {
      graph: {
        nodes: [{ id: 'prompt', kind: 'prompt', definitionVersion: 1, data: { prompt: '产品图', model: '' } }],
        edges: [],
      },
      scope: { kind: 'selection', nodeIds: ['prompt'] },
    }
    expect(parseCanvasStartRunInput(input)).toEqual(input)
    expect(() => parseCanvasStartRunInput({
      ...input,
      graph: { nodes: [{ ...input.graph.nodes[0], kind: 'future-executor' }], edges: [] },
    })).toThrow('类型不受支持')
  })

  it('accepts audio input nodes in a workflow run', () => {
    const input = {
      graph: {
        nodes: [{ id: 'audio', kind: 'audio-input', definitionVersion: 1, data: { prompt: '', model: '' } }],
        edges: [],
      },
      scope: { kind: 'all' },
    }
    expect(parseCanvasStartRunInput(input)).toEqual(input)
  })

  it('accepts video seconds only as a bounded integer string', () => {
    const input = {
      graph: { nodes: [{ id: 'video', kind: 'video-generate', definitionVersion: 1, data: {
        prompt: '海浪', model: 'grok-imagine-video', seconds: '15',
      } }], edges: [] }, scope: { kind: 'all' },
    }
    expect(parseCanvasStartRunInput(input)).toEqual(input)
    for (const seconds of ['0', '16', '5.5', '05']) {
      expect(() => parseCanvasStartRunInput({
        ...input, graph: { ...input.graph, nodes: [{ ...input.graph.nodes[0], data: { ...input.graph.nodes[0].data, seconds } }] },
      })).toThrow('1-15 秒')
    }
  })

  it('accepts only bounded MiniMax settings in a workflow run', () => {
    const input = {
      graph: { nodes: [{ id: 'video', kind: 'video-generate', definitionVersion: 1, data: {
        prompt: '多参考', model: 'minimax-h3-base', seconds: '10', videoMode: 'ref2va',
        videoResolution: '720p', videoAspectRatio: '9:16', promptOptimization: true,
      } }], edges: [] }, scope: { kind: 'all' },
    }
    expect(parseCanvasStartRunInput(input)).toEqual(input)
    expect(() => parseCanvasStartRunInput({
      ...input,
      graph: { ...input.graph, nodes: [{ ...input.graph.nodes[0], data: { ...input.graph.nodes[0].data, videoResolution: '1080p' } }] },
    })).toThrow('分辨率不受支持')
  })

  it('rejects empty and oversized run scopes', () => {
    const graph = { nodes: [{ id: 'a', kind: 'prompt', definitionVersion: 1, data: { prompt: '', model: '' } }], edges: [] }
    expect(() => parseCanvasStartRunInput({ graph, scope: { kind: 'dirty', nodeIds: [] } })).toThrow('节点范围')
    expect(() => parseCanvasStartRunInput({ graph, scope: { kind: 'unknown' } })).toThrow('运行范围')
  })

  it('parses a downstream run scope without accepting extra fields', () => {
    const graph = { nodes: [{ id: 'start', kind: 'prompt', definitionVersion: 1, data: { prompt: '', model: '' } }], edges: [] }
    expect(parseCanvasStartRunInput({ graph, scope: { kind: 'from-node', nodeId: 'start' } }))
      .toEqual({ graph, scope: { kind: 'from-node', nodeId: 'start' } })
    expect(() => parseCanvasStartRunInput({ graph, scope: { kind: 'from-node', nodeId: 'start', nodeIds: ['start'] } }))
      .toThrow('运行范围包含未知字段')
  })

  it('rejects unknown fields at every run request boundary', () => {
    const input = {
      graph: {
        nodes: [{ id: 'image', kind: 'image-generate', definitionVersion: 1, data: { prompt: 'p', model: 'm' } }],
        edges: [],
      },
      scope: { kind: 'all' },
    }
    expect(() => parseCanvasStartRunInput({ ...input, apiKey: 'secret' })).toThrow('运行请求包含未知字段')
    expect(() => parseCanvasStartRunInput({ ...input, graph: { ...input.graph, token: 'secret' } }))
      .toThrow('运行图包含未知字段')
    expect(() => parseCanvasStartRunInput({
      ...input,
      graph: { ...input.graph, nodes: [{ ...input.graph.nodes[0], remoteUrl: 'https://evil.test' }] },
    })).toThrow('运行节点包含未知字段')
    expect(() => parseCanvasStartRunInput({
      ...input,
      graph: {
        ...input.graph,
        nodes: [{ ...input.graph.nodes[0], data: { ...input.graph.nodes[0].data, accessToken: 'secret' } }],
      },
    })).toThrow('节点数据包含未知字段')
    expect(() => parseCanvasStartRunInput({ ...input, scope: { kind: 'all', nodeIds: ['image'] } }))
      .toThrow('运行范围包含未知字段')
  })

  it('rejects hostile strings and malformed asset identifiers', () => {
    const node = { id: 'image', kind: 'image-input', definitionVersion: 1, data: { prompt: '', model: '' } }
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: [{ ...node, id: 'bad\0id' }], edges: [] }, scope: { kind: 'all' },
    })).toThrow('节点标识格式错误')
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: [{ ...node, data: { ...node.data, adoptedAssetId: '../secret' } }], edges: [] },
      scope: { kind: 'all' },
    })).toThrow('资产标识格式错误')
  })

  it('rejects oversized graph and scope arrays before element parsing', () => {
    const node = { id: 'a', kind: 'prompt', definitionVersion: 1, data: { prompt: '', model: '' } }
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: Array.from({ length: 5_001 }, () => node), edges: [] }, scope: { kind: 'all' },
    })).toThrow('安全上限')
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: [], edges: Array.from({ length: 20_001 }, () => ({})) }, scope: { kind: 'all' },
    })).toThrow('安全上限')
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: [node], edges: [] },
      scope: { kind: 'dirty', nodeIds: Array.from({ length: 5_001 }, () => 'a') },
    })).toThrow('节点范围')
  })

  it('caps the total prompt text one run may hand the main process', () => {
    // 210 prompts at the 100 000-character per-node limit, each 3 UTF-8 bytes
    // per character, is about 63 MB: every node passes on its own, but the
    // request as a whole must not.
    const largePrompt = '画'.repeat(100_000)
    const node = (index: number) => ({ id: `n-${index}`, kind: 'prompt', definitionVersion: 1, data: { prompt: largePrompt, model: '' } })
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: Array.from({ length: 210 }, (_, index) => node(index)), edges: [] }, scope: { kind: 'all' },
    })).toThrow('工作流规模超过安全上限')
    // A workflow the canvas can still save (20 MB) keeps running as before.
    const accepted = parseCanvasStartRunInput({
      graph: { nodes: Array.from({ length: 60 }, (_, index) => node(index)), edges: [] }, scope: { kind: 'all' },
    })
    expect(accepted.graph.nodes).toHaveLength(60)
  })

  it('parses a kernel run graph after an IPC clone keeps its undefined keys', () => {
    // Structured clone, unlike a JSON round trip, keeps a key whose value is
    // undefined, and the kernel's toCanvasRunGraph writes every optional key
    // that way. A parser that treated "present" as "set" would refuse them all.
    const unset = {
      quality: undefined, size: undefined, imageResolution: undefined, imageCandidateCount: undefined,
      videoCandidateCount: undefined, seconds: undefined, adoptedAssetId: undefined, videoMode: undefined,
      videoResolution: undefined, videoAspectRatio: undefined, promptOptimization: undefined,
    }
    const input = structuredClone({
      graph: {
        nodes: [
          { id: 'prompt', kind: 'prompt', definitionVersion: 1, data: { prompt: '一只猫', model: '', ...unset } },
          { id: 'image', kind: 'image-generate', definitionVersion: 1, data: {
            prompt: '', model: 'gpt-image-2', group: '图片模型', imageCandidateCount: 1, textWebSearch: false,
          } },
          { id: 'video', kind: 'video-generate', definitionVersion: 1, data: {
            prompt: '', model: 'grok-imagine-video', seconds: '5', videoCandidateCount: 1,
            videoProtocol: 'relay-videos', videoReferenceOrder: { version: 1, slots: [] },
          } },
        ],
        edges: [],
      },
      scope: { kind: 'all' },
      agentExecution: undefined,
    })
    expect(Object.keys(input.graph.nodes[0].data)).toContain('imageCandidateCount')
    expect(Object.keys(input)).toContain('agentExecution')

    const parsed = parseCanvasStartRunInput(input)
    expect(parsed.graph.nodes.some((node) => 'desktopUnsupported' in node)).toBe(false)
    // Only what an executor already reads is handed on.
    expect(parsed.graph.nodes.map((node) => node.data)).toEqual([
      { prompt: '一只猫', model: '' },
      { prompt: '', model: 'gpt-image-2', group: '图片模型' },
      { prompt: '', model: 'grok-imagine-video', seconds: '5' },
    ])
    expect(parsed).toEqual({ graph: { nodes: parsed.graph.nodes, edges: [] }, scope: { kind: 'all' } })
  })

  it('marks each kernel setting the desktop cannot honour instead of dropping it', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['video-generate', { imageCandidateCount: 2 }, '一次出多张图'],
      ['video-generate', { videoCandidateCount: 4 }, '一次出多个视频'],
      ['image-generate', { textWebSearch: true }, '联网搜索'],
      // false asks for a silent video; the desktop sends neither, so only
      // undefined leaves the request as it is.
      ['video-generate', { generateAudio: true }, '生成音频设置'],
      ['video-generate', { generateAudio: false }, '生成音频设置'],
      ['router', { routerStrategy: { version: 1, strategy: 'first-available' } }, '路由策略'],
      ['router', { routerStrategy: { version: 1, strategy: 'all' } }, '路由策略'],
      ['video-generate', { videoProtocol: 'xai-native' }, '这个视频接口'],
      ['video-generate', { videoProtocol: 'ark-seedance' }, '这个视频接口'],
      // With reference orders running these two are parsed in full instead
      // (see the picture-role test below); off, they are refused as before.
      ['video-generate', { videoReferenceOrder: { version: 1, slots: [{ kind: 'image', sourceNodeId: 'a' }] } }, '视频参考顺序'],
      ['image-edit', { imageReferenceOrder: { version: 1, slots: [] } }, '参考图角色'],
      ['image-generate', { imageOutputIndex: 0 }, '图片处理'],
      ['image-generate', { frameTimestampSeconds: 1.5 }, '视频抽帧'],
      ['image-generate', { commerceTask: { version: 1 } }, '电商创作'],
      ['image-generate', { interiorTask: { version: 1 } }, '室内创作'],
      ['image-generate', { exteriorTask: { version: 1 } }, '室外创作'],
      ['image-generate', { storyboardTask: { version: 1 } }, '故事板'],
      ['image-generate', { imageTransform: { kind: 'crop' } }, '图片处理'],
      ['image-generate', { imageCollageInputOrder: ['a', 'b'] }, '图片处理'],
      ['image-generate', { tileInput: { columns: 2 } }, '图片处理'],
    ]
    for (const [kind, extra, reason] of cases) {
      const node = parseCanvasStartRunInput(kernelNode(kind, extra), referenceOrderOff).graph.nodes[0]
      expect(node.desktopUnsupported, JSON.stringify(extra)).toBe(`「${reason}」${kernelRefusal}`)
      expect(node.data).toEqual({ prompt: 'p', model: 'm' })
    }
    // Several reasons are each named once, in a fixed order.
    expect(parseCanvasStartRunInput(kernelNode('video-generate', {
      tileInput: { columns: 2 }, imageTransform: { kind: 'crop' }, imageCandidateCount: 3,
    })).graph.nodes[0].desktopUnsupported).toBe(`「一次出多张图、图片处理」${kernelRefusal}`)
  })

  it('hands an image node its count of independent requests and keeps one as the old request', () => {
    for (const kind of ['image', 'image-generate', 'image-edit']) {
      for (const count of [2, 3, 4]) {
        const parsed = parseCanvasStartRunInput(kernelNode(kind, { imageCandidateCount: count })).graph.nodes[0]
        expect(parsed.desktopUnsupported).toBeUndefined()
        expect(parsed.data).toEqual({ prompt: 'p', model: 'm', imageCandidateCount: count })
      }
      expect(parseCanvasStartRunInput(kernelNode(kind, { imageCandidateCount: 1 })).graph.nodes[0].data)
        .toEqual({ prompt: 'p', model: 'm' })
      for (const bad of [0, 5, 2.5, '2']) {
        expect(() => parseCanvasStartRunInput(kernelNode(kind, { imageCandidateCount: bad }))).toThrow('画布图片生成数量格式错误')
      }
    }
  })

  it('marks every kernel-only node kind by its name and still refuses unknown kinds', () => {
    // None left since the grid split joined the image tools. The next kernel
    // kind the desktop lacks goes on that list and is refused by name there.
    expect(Object.keys(canvasRunKernelOnlyNodeLabels)).toEqual([])
    // 画布完善第 6 条: text nodes run on the desktop now; web search still does not.
    expect(parseCanvasStartRunInput(kernelNode('text-generate', {})).graph.nodes[0].desktopUnsupported).toBeUndefined()
    expect(parseCanvasStartRunInput(kernelNode('text-generate', { textWebSearch: true })).graph.nodes[0].desktopUnsupported)
      .toBe(`「联网搜索」${kernelRefusal}`)
    for (const kind of ['image-upscale', 'constructor', '__proto__', 'toString']) {
      expect(() => parseCanvasStartRunInput(kernelNode(kind, {}))).toThrow('类型不受支持')
    }
  })

  it('hands a frame-extract node its time only while frame extraction is switched on', () => {
    // Switched off, the node is refused even without a time, so it never
    // reaches the paid video executor.
    for (const extra of [{}, { frameTimestampSeconds: 1.5 }]) {
      const off = parseCanvasStartRunInput(kernelNode('frame-extract', extra), { frameExtract: false }).graph.nodes[0]
      expect(off.desktopUnsupported).toBe(`「视频抽帧」${kernelRefusal}`)
      expect(off.data).toEqual({ prompt: 'p', model: 'm' })
    }
    // 画布完善第 7 条第二步: the canvas window parses with the desktop's own
    // switch, which is on now that the kernel decodes the frame.
    expect(parseCanvasStartRunInput(kernelNode('frame-extract', { frameTimestampSeconds: 1.5 })).graph.nodes[0])
      .toMatchObject({ data: { prompt: 'p', model: 'm', frameTimestampSeconds: 1.5 } })
    expect(parseCanvasStartRunInput(kernelNode('frame-extract', {})).graph.nodes[0].desktopUnsupported).toBeUndefined()

    const on = { frameExtract: true }
    for (const [extra, seconds] of [[{ frameTimestampSeconds: 1.5 }, 1.5], [{}, 0], [{ frameTimestampSeconds: -0 }, 0], [{ frameTimestampSeconds: 86_400 }, 86_400]] as const) {
      const node = parseCanvasStartRunInput(kernelNode('frame-extract', extra), on).graph.nodes[0]
      expect(node.desktopUnsupported).toBeUndefined()
      expect(node.data).toEqual({ prompt: 'p', model: 'm', frameTimestampSeconds: seconds })
      expect(Object.is(node.data.frameTimestampSeconds, -0)).toBe(false)
    }
    // Only the frame node reads a time; anywhere else it is still a setting the desktop cannot honour.
    expect(parseCanvasStartRunInput(kernelNode('image-generate', { frameTimestampSeconds: 1.5 }), on).graph.nodes[0].desktopUnsupported)
      .toBe(`「视频抽帧」${kernelRefusal}`)
    for (const bad of [-1, Number.NaN, 86_401, '1']) {
      expect(() => parseCanvasStartRunInput(kernelNode('frame-extract', { frameTimestampSeconds: bad }), on)).toThrow('画布抽帧时间格式错误')
    }
  })

  it('refuses image-tool nodes by name while image tools are switched off', () => {
    for (const [kind, label] of Object.entries(canvasRunImageToolNodeLabels)) {
      for (const options of [{ frameExtract: false, imageTools: false }, { frameExtract: true, imageTools: false }]) {
        const node = parseCanvasStartRunInput(kernelNode(kind, {}), options).graph.nodes[0]
        expect(node.kind).toBe(kind)
        expect(node.desktopUnsupported).toBe(`「${label}」节点${kernelRefusal}`)
      }
    }
    const crop = { kind: 'crop', outputWidth: 64, outputHeight: 32 }
    const off = parseCanvasStartRunInput(kernelNode('image-crop', { imageTransform: crop }), { frameExtract: true, imageTools: false }).graph.nodes[0]
    expect(off.data).toEqual({ prompt: 'p', model: 'm' })
    // 画布完善第 7 条第三步: the canvas window parses with the desktop's own
    // switch, which is on now that the kernel makes the pictures.
    expect(parseCanvasStartRunInput(kernelNode('image-crop', { imageTransform: crop })).graph.nodes[0])
      .toMatchObject({ data: { prompt: 'p', model: 'm', imageTransform: crop } })
    expect(parseCanvasStartRunInput(kernelNode('image-crop', { imageTransform: crop })).graph.nodes[0].desktopUnsupported).toBeUndefined()
  })

  // 画布完善第 7 条第三步: switched on, the four page-made kinds keep their
  // recipe as it came, and only the numbers the pictures are checked against
  // are read out of it.
  it('hands image-tool nodes their recipe, collage order and tile choice once image tools are switched on', () => {
    const on = { frameExtract: true, imageTools: true }
    const recipe = { kind: 'layer', outputWidth: 1024, outputHeight: 768, background: '#ffffff', layers: [{ id: 'l1', sourceIndex: 0, edits: { version: 1, operations: [{ points: [[[1, 2]]] }] } }] }
    const layer = parseCanvasStartRunInput(kernelNode('image-layer', { imageTransform: recipe, imageOutputIndex: 0 }), on).graph.nodes[0]
    expect(layer.desktopUnsupported).toBeUndefined()
    expect(layer.data).toEqual({ prompt: 'p', model: 'm', imageTransform: recipe })
    const order = { version: 1, slots: [{ edgeId: 'e2', outputIndex: 0 }, { edgeId: 'e1', outputIndex: 0 }] }
    const collage = parseCanvasStartRunInput(kernelNode('image-collage', { imageTransform: { kind: 'collage', outputWidth: 800, outputHeight: 600, layout: 'grid' }, imageCollageInputOrder: order }), on).graph.nodes[0]
    expect(collage.data).toMatchObject({ imageCollageInputOrder: order })
    const tile = parseCanvasStartRunInput(kernelNode('image-tile', { imageTransform: { kind: 'tile', outputWidth: 512, outputHeight: 512 }, tileInput: { edgeId: 'e1' } }), on).graph.nodes[0]
    expect(tile.data).toMatchObject({ tileInput: { edgeId: 'e1', outputIndex: 0 } })
    expect(parseCanvasStartRunInput(kernelNode('image-tile', { imageTransform: { kind: 'tile', outputWidth: 512, outputHeight: 512 }, tileInput: { missing: true } }), on).graph.nodes[0].data)
      .toMatchObject({ tileInput: { missing: true } })
    for (const kind of ['image-compare', 'image-panorama']) {
      expect(parseCanvasStartRunInput(kernelNode(kind, {}), on).graph.nodes[0]).toMatchObject({ kind, data: { prompt: 'p', model: 'm' } })
      expect(parseCanvasStartRunInput(kernelNode(kind, {}), on).graph.nodes[0].desktopUnsupported).toBeUndefined()
    }
    // Other kernel settings on an image tool are still refused by name, and image-tool fields elsewhere too.
    expect(parseCanvasStartRunInput(kernelNode('image-crop', { imageTransform: { kind: 'crop', outputWidth: 8, outputHeight: 8 }, textWebSearch: true }), on).graph.nodes[0].desktopUnsupported)
      .toBe(`「联网搜索」${kernelRefusal}`)
    expect(parseCanvasStartRunInput(kernelNode('image-generate', { imageTransform: { kind: 'crop' } }), on).graph.nodes[0].desktopUnsupported)
      .toBe(`「图片处理」${kernelRefusal}`)
  })

  // A grid split is the one image tool that makes several pictures, so it is
  // the one that keeps which slice the canvas shows, clamped as the web host
  // does (xingmang-canvas lib/canvas-runs.ts): one past the grid means the first.
  it('hands a grid split its recipe and the slice the canvas shows', () => {
    const on = { frameExtract: true, imageTools: true }
    const recipe = { kind: 'grid-split', rows: 2, columns: 3, gap: 0, padding: 0 }
    const split = parseCanvasStartRunInput(kernelNode('image-grid-split', { imageTransform: recipe, imageOutputIndex: 4 }), on).graph.nodes[0]
    expect(split.desktopUnsupported).toBeUndefined()
    expect(split.data).toEqual({ prompt: 'p', model: 'm', imageTransform: recipe, imageOutputIndex: 4 })
    expect(parseCanvasStartRunInput(kernelNode('image-grid-split', { imageTransform: recipe, imageOutputIndex: 6 }), on).graph.nodes[0].data.imageOutputIndex).toBe(0)
    expect(parseCanvasStartRunInput(kernelNode('image-grid-split', { imageOutputIndex: 3 }), on).graph.nodes[0].data).toEqual({ prompt: 'p', model: 'm', imageOutputIndex: 0 })
    expect(parseCanvasStartRunInput(kernelNode('image-grid-split', { imageTransform: recipe }), on).graph.nodes[0].data).toEqual({ prompt: 'p', model: 'm', imageTransform: recipe })
    // Every other image tool makes one picture: the index is checked, never passed on.
    expect(parseCanvasStartRunInput(kernelNode('image-crop', { imageTransform: { kind: 'crop', outputWidth: 8, outputHeight: 8 }, imageOutputIndex: 3 }), on).graph.nodes[0].data)
      .toEqual({ prompt: 'p', model: 'm', imageTransform: { kind: 'crop', outputWidth: 8, outputHeight: 8 } })
    for (const bad of [16, -1, 1.5, '1']) {
      expect(() => parseCanvasStartRunInput(kernelNode('image-grid-split', { imageTransform: recipe, imageOutputIndex: bad }), on)).toThrow('图片批次选中序号无效')
    }
    expect(() => parseCanvasStartRunInput(kernelNode('image-grid-split', { imageTransform: { ...recipe, rows: 5 } }), on)).toThrow('画布图片处理行数格式错误')
    // Switched off it is refused by name like the other image tools.
    expect(parseCanvasStartRunInput(kernelNode('image-grid-split', { imageTransform: recipe, imageOutputIndex: 1 }), { frameExtract: true, imageTools: false }).graph.nodes[0])
      .toMatchObject({ desktopUnsupported: `「宫格裁剪」节点${kernelRefusal}`, data: { prompt: 'p', model: 'm' } })
  })

  it('hands picture roles and a video reference order on once reference orders are switched on', () => {
    const roles = { version: 1, slots: [{ role: 'source', edgeId: 'e1', outputIndex: 0 }, { role: 'reference', edgeId: 'e2', outputIndex: 3 }, { role: 'reference', missing: true }] }
    for (const kind of ['image', 'image-generate', 'image-edit', 'text-generate']) {
      // The default options follow desktopCanvasCapabilities, which runs them now.
      const node = parseCanvasStartRunInput(kernelNode(kind, { imageReferenceOrder: roles })).graph.nodes[0]
      expect(node.desktopUnsupported, kind).toBeUndefined()
      expect(node.data).toEqual({ prompt: 'p', model: 'm', imageReferenceOrder: roles })
    }
    const order = { version: 1, slots: [{ edgeId: 'last', outputIndex: 0 }, { edgeId: 'first', outputIndex: 0 }] }
    for (const kind of ['video', 'video-generate']) {
      const node = parseCanvasStartRunInput(kernelNode(kind, { videoReferenceOrder: order })).graph.nodes[0]
      expect(node.desktopUnsupported, kind).toBeUndefined()
      expect(node.data).toEqual({ prompt: 'p', model: 'm', videoReferenceOrder: order })
      // Empty is connection order, what the desktop already does: dropped, so the key stays.
      expect(parseCanvasStartRunInput(kernelNode(kind, { videoReferenceOrder: { version: 1, slots: [] } })).graph.nodes[0].data).toEqual({ prompt: 'p', model: 'm' })
    }
    // On a kind that does not use them they are still refused by name.
    expect(parseCanvasStartRunInput(kernelNode('video-generate', { imageReferenceOrder: roles })).graph.nodes[0].desktopUnsupported).toBe(`「参考图角色」${kernelRefusal}`)
    expect(parseCanvasStartRunInput(kernelNode('image-generate', { videoReferenceOrder: order })).graph.nodes[0].desktopUnsupported).toBe(`「视频参考顺序」${kernelRefusal}`)
    // The kernel's own words for an order it would not have saved.
    const malformed: Array<[string, Record<string, unknown>, string]> = [
      ['image-generate', { imageReferenceOrder: { version: 1, slots: [] } }, '参考图片角色需要 1 到 4 个位置，且版本须为 1'],
      ['image-generate', { imageReferenceOrder: { version: 1, slots: Array.from({ length: 5 }, (_, index) => ({ role: index ? 'reference' : 'source', edgeId: `e${index}`, outputIndex: 0 })) } }, '参考图片角色需要 1 到 4 个位置，且版本须为 1'],
      ['image-generate', { imageReferenceOrder: { version: 1, slots: [{ role: 'reference', edgeId: 'e', outputIndex: 0 }] } }, '第一个参考位置必须是原图，其余位置必须是参考图'],
      ['image-generate', { imageReferenceOrder: { version: 1, slots: [{ role: 'source', edgeId: 'e', outputIndex: 20 }] } }, '参考图片连线或批次位置无效'],
      ['image-generate', { imageReferenceOrder: { version: 1, slots: [{ role: 'source', missing: true, edgeId: 'e' }] } }, '缺失的参考图片位置不能携带旧连线或资产身份'],
      ['image-generate', { imageReferenceOrder: { version: 1, slots: [{ role: 'source', edgeId: 'e', outputIndex: 0 }, { role: 'reference', edgeId: 'e', outputIndex: 0 }] } }, '参考图片不能重复使用同一连线位置'],
      ['image-generate', { imageReferenceOrder: { version: 1, slots: [{ role: 'source', edgeId: 'e', outputIndex: 0, apiKey: 'sk-x' }] } }, '画布参考图角色格式错误'],
      ['video-generate', { videoReferenceOrder: { version: 1, slots: Array.from({ length: 13 }, (_, index) => ({ edgeId: `e${index}`, outputIndex: 0 })) } }, '视频参考顺序最多保存 12 个素材位置'],
      ['video-generate', { videoReferenceOrder: { version: 1, slots: [{ edgeId: 'e', outputIndex: 0 }, { edgeId: 'e', outputIndex: 0 }] } }, '视频参考顺序不能包含重复位置'],
      ['video-generate', { videoReferenceOrder: { version: 1, slots: [{ edgeId: '', outputIndex: 0 }] } }, '视频参考的连线或批次位置无效'],
    ]
    for (const [kind, extra, message] of malformed) {
      expect(() => parseCanvasStartRunInput(kernelNode(kind, extra)), JSON.stringify(extra)).toThrow(message)
    }
  })

  it('hands the four scene tasks on once scene tasks are switched on, and keeps refusing them by name otherwise', () => {
    const one = { version: 1, slots: [{ role: 'source', edgeId: 'e1', outputIndex: 0 }] }
    const two = { version: 1, slots: [{ role: 'source', edgeId: 'e1', outputIndex: 0 }, { role: 'reference', edgeId: 'e2', outputIndex: 0 }] }
    const tasks: Array<[Record<string, unknown>, string]> = [
      [{ commerceTask: { version: 1, kind: 'material-b', preserve: ['shape', 'logo'], strength: 0.35, upscale: 1.5 }, imageReferenceOrder: one, size: 'auto' }, '电商创作'],
      [{ commerceTask: { version: 1, kind: 'style-reference', preserve: [] }, imageReferenceOrder: two }, '电商创作'],
      [{ interiorTask: { version: 1, kind: 'interior-render', addDecor: true, addPeople: false, enclosedSpace: false, interiorLighting: true, weather: 'rainy', time: 'night', exterior: 'sea', filter: 'film' }, imageReferenceOrder: one }, '室内创作'],
      [{ exteriorTask: { version: 1, kind: 'landscape-redesign', automaticPrompt: true }, imageReferenceOrder: two }, '室外创作'],
      [{ storyboardTask: { version: 1, kind: 'storyboard', automaticPlot: false, style: 'stick-figure', panels: 9 }, imageReferenceOrder: two }, '故事板'],
    ]
    for (const [extra, reason] of tasks) {
      for (const kind of ['image', 'image-generate', 'image-edit']) {
        // The default options follow desktopCanvasCapabilities, which runs them now.
        const node = parseCanvasStartRunInput(kernelNode(kind, extra)).graph.nodes[0]
        expect(node.desktopUnsupported, `${kind} ${reason}`).toBeUndefined()
        expect(node.data, `${kind} ${reason}`).toEqual({ prompt: 'p', model: 'm', ...extra })
      }
      // Off, or without picture roles to go with them: refused by name, as before.
      for (const options of [{ ...referenceOrderOff, scenarioTemplates: true }, { frameExtract: true, imageTools: true, referenceOrder: true, scenarioTemplates: false }]) {
        const refusal = parseCanvasStartRunInput(kernelNode('image-edit', extra), options).graph.nodes[0].desktopUnsupported
        expect(refusal, JSON.stringify(options)).toContain(reason)
        expect(refusal, JSON.stringify(options)).toContain(kernelRefusal)
      }
    }
    // The kernel's own words, as the web host answers: a task on a node that cannot carry
    // one, a broken task, two tasks, or a task without the roles it needs.
    const malformed: Array<[string, Record<string, unknown>, string]> = [
      ['text-generate', { commerceTask: { version: 1, kind: 'style-reference', preserve: [] }, imageReferenceOrder: two }, '此节点不支持商品与参考图创作任务'],
      ['video-generate', { storyboardTask: { version: 1, kind: 'storyboard', automaticPlot: true, style: 'cinematic', panels: 4 } }, '此节点不支持故事板任务'],
      ['image-edit', { commerceTask: { version: 1, kind: 'material-a', preserve: [], strength: 1.5 }, imageReferenceOrder: one }, '优化强度必须在 0 到 1 之间'],
      ['image-edit', { interiorTask: { version: 1, kind: 'interior-render' }, imageReferenceOrder: one }, '室内创作包含未知或缺少必要配置，请重新读取'],
      ['image-edit', { exteriorTask: { version: 1, kind: 'exterior-redraw', useToneReference: 'yes' }, imageReferenceOrder: one }, '色调参考开关必须为明确的开启或关闭'],
      ['image-edit', { storyboardTask: { version: 1, kind: 'storyboard', automaticPlot: true, style: 'cinematic', panels: 5 }, imageReferenceOrder: one }, '故事板剧情开关、画风或宫格数不受支持'],
      ['image-edit', { commerceTask: { version: 1, kind: 'style-reference', preserve: [], prompt: 'x' }, imageReferenceOrder: two }, '创作任务含未知或缺少必要的配置'],
      ['image-edit', { commerceTask: { version: 1, kind: 'style-reference', preserve: [] } }, '创作任务需要明确原图和参考图角色，请打开创作配置重新绑定'],
      ['image-edit', { commerceTask: { version: 1, kind: 'style-reference', preserve: [] }, imageReferenceOrder: one }, '参考风格迁移需要唯一原图和一张参考图'],
      ['image-edit', { commerceTask: { version: 1, kind: 'material-b', preserve: [], strength: 0.3, upscale: 2 }, imageReferenceOrder: one, size: '1024x1024' }, '材质优化 B 的尺寸由原图和倍率唯一决定，请保留自动尺寸与 1K 清晰度'],
      ['image-edit', { commerceTask: { version: 1, kind: 'product-view', preserve: [], view: 'top' }, interiorTask: { version: 1, kind: 'interior-render', addDecor: false, addPeople: false, enclosedSpace: false, interiorLighting: false, weather: 'none', time: 'none', exterior: 'none', filter: 'none' }, imageReferenceOrder: one }, '室内创作与商品创作不能同时配置在同一节点'],
      ['image-edit', { exteriorTask: { version: 1, kind: 'facade-renovation', automaticPrompt: false }, imageReferenceOrder: one }, '室外任务需要明确绑定对应的原图和参考图角色'],
      ['image-edit', { storyboardTask: { version: 1, kind: 'storyboard', automaticPlot: false, style: 'cinematic', panels: 4 } }, '故事板需要 1–4 张有序输入图片'],
      ['image-edit', { storyboardTask: { version: 1, kind: 'storyboard', automaticPlot: false, style: 'cinematic', panels: 4, apiKey: 'sk-x' }, imageReferenceOrder: one }, '画布故事板配置格式错误'],
    ]
    for (const [kind, extra, message] of malformed) {
      expect(() => parseCanvasStartRunInput(kernelNode(kind, extra)), JSON.stringify(extra)).toThrow(message)
    }
  })

  it('refuses an image-tool recipe, order or choice it cannot bound or that names another tool', () => {
    const on = { frameExtract: true, imageTools: true }
    const crop = { kind: 'crop', outputWidth: 64, outputHeight: 32 }
    function deep(depth: number): unknown {
      return depth === 0 ? 1 : { next: deep(depth - 1) }
    }
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['image-crop', { imageTransform: { ...crop, kind: 'collage' } }, '图片处理参数与节点类型不匹配'],
      ['image-crop', { imageTransform: [crop] }, '画布图片处理配置格式错误'],
      ['image-crop', { imageTransform: { ...crop, outputWidth: 4097 } }, '画布图片处理输出宽度格式错误'],
      ['image-crop', { imageTransform: { ...crop, outputHeight: 0 } }, '画布图片处理输出高度格式错误'],
      ['image-crop', { imageTransform: { ...crop, scale: Number.POSITIVE_INFINITY } }, '画布图片处理配置格式错误'],
      ['image-crop', { imageTransform: { ...crop, apiKey: 'sk-x' } }, '画布图片处理配置格式错误'],
      ['image-crop', { imageTransform: { ...crop, extra: deep(41) } }, '画布图片处理配置格式错误'],
      ['image-crop', { imageTransform: { ...crop, text: 'x\u0000' } }, '画布图片处理配置格式错误'],
      ['image-layer', { imageTransform: { kind: 'layer', outputWidth: 8, outputHeight: 8, layers: Array.from({ length: 40 }, () => ({ text: 'x'.repeat(9_000) })) } }, '图片处理参数超过 256 KB'],
      ['image-compare', { imageTransform: crop }, '图片处理参数只能保存在图片工具节点中'],
      ['image-crop', { imageTransform: crop, imageCollageInputOrder: { version: 1, slots: [] } }, '拼图输入顺序只能保存在拼图节点中'],
      ['image-collage', { imageCollageInputOrder: { version: 2, slots: [] } }, '拼图输入顺序最多保存 20 张图片'],
      ['image-collage', { imageCollageInputOrder: { version: 1, slots: [{ edgeId: 'e1', outputIndex: 0 }, { edgeId: 'e1', outputIndex: 0 }] } }, '拼图输入顺序不能包含重复位置'],
      ['image-collage', { imageCollageInputOrder: { version: 1, slots: [{ edgeId: '', outputIndex: 0 }] } }, '拼图输入的连线或批次位置无效'],
      ['image-crop', { imageTransform: crop, tileInput: { edgeId: 'e1' } }, '只有平铺图片节点可以选择贴图输入'],
      ['image-tile', { tileInput: { edgeId: 'e1', outputIndex: 20 } }, '平铺贴图的连线或批次位置无效'],
      ['image-tile', { tileInput: { edgeId: 'e1', columns: 2 } }, '平铺贴图的连线或批次位置无效'],
      ['image-crop', { imageTransform: crop, imageOutputIndex: 16 }, '图片批次选中序号无效'],
      ['image-compare', { imageOutputIndex: 0 }, '图片批次选中序号无效'],
    ]
    for (const [kind, extra, message] of cases) {
      expect(() => parseCanvasStartRunInput(kernelNode(kind, extra), on), `${kind} ${message}`).toThrow(message)
    }
  })

  it('hands an image-edit node its mask and refuses one anywhere else', () => {
    const sourceAssetId = 'a'.repeat(43)
    const mask = { version: 1, sourceAssetId, width: 64, height: 48, strokes: [{ tool: 'brush', size: 0.1, points: [{ x: 0.5, y: 0.5 }] }, { tool: 'erase', size: 0.05, points: [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.5 }] }] }
    const parsed = parseCanvasStartRunInput(kernelNode('image-edit', { imageEditMask: mask })).graph.nodes[0]
    expect(parsed.desktopUnsupported).toBeUndefined()
    expect(parsed.data).toEqual({ prompt: 'p', model: 'm', imageEditMask: mask })
    // The kernel keeps masks on image-edit nodes only (parseNodeImageEditMask).
    for (const kind of ['image', 'image-generate', 'video-generate']) {
      expect(() => parseCanvasStartRunInput(kernelNode(kind, { imageEditMask: mask }))).toThrow('蒙版局部修改配置只能保存在局部修改图像节点中')
    }
  })

  it('refuses a mask outside the kernel limits before it reaches an executor', () => {
    const stroke = { tool: 'brush', size: 0.1, points: [{ x: 0.5, y: 0.5 }] }
    const mask = (patch: Record<string, unknown>) => ({ version: 1, width: 64, height: 48, strokes: [stroke], ...patch })
    const malformed: Array<[unknown, string]> = [
      ['mask', '局部修改蒙版包含无效或未知参数'],
      [mask({ apiKey: 'secret' }), '画布蒙版格式错误'],
      [mask({ url: 'https://evil.test' }), '局部修改蒙版包含无效或未知参数'],
      [mask({ version: 2 }), '局部修改蒙版尺寸无效'],
      [mask({ width: 4097 }), '局部修改蒙版尺寸无效'],
      [mask({ width: 4096, height: 4097 }), '局部修改蒙版尺寸无效'],
      [mask({ width: 0 }), '局部修改蒙版尺寸无效'],
      [mask({ sourceAssetId: '../../etc/passwd' }), '局部修改蒙版绑定的原图编号无效'],
      [mask({ strokes: Array.from({ length: 129 }, () => stroke) }), '局部修改蒙版最多保存 128 条笔画'],
      [mask({ strokes: [{ ...stroke, points: Array.from({ length: 4097 }, () => ({ x: 0, y: 0 })) }] }), '画布蒙版格式错误'],
      [mask({ strokes: [{ ...stroke, points: [] }] }), '局部修改蒙版笔画过于复杂'],
      [mask({ strokes: [{ ...stroke, tool: 'fill' }] }), '局部修改蒙版画笔类型不正确'],
      [mask({ strokes: [{ ...stroke, size: 0 }] }), '局部修改蒙版笔画坐标或大小不正确'],
      [mask({ strokes: [{ ...stroke, points: [{ x: 1.5, y: 0 }] }] }), '局部修改蒙版笔画坐标或大小不正确'],
      [mask({ strokes: [{ ...stroke, points: [{ x: 0, y: 0, z: 1 }] }] }), '局部修改蒙版包含无效或未知参数'],
      [mask({ strokes: [{ ...stroke, accessToken: 'secret' }] }), '画布蒙版格式错误'],
    ]
    for (const [imageEditMask, message] of malformed) {
      expect(() => parseCanvasStartRunInput(kernelNode('image-edit', { imageEditMask })), JSON.stringify(imageEditMask).slice(0, 80)).toThrow(message)
    }
    // 4 096 points in all is the ceiling, spread over strokes; JSON over 64 KB is refused on its own.
    const spread = Array.from({ length: 4 }, () => ({ ...stroke, points: Array.from({ length: 1024 }, (_, index) => ({ x: index / 1024, y: 0.5 })) }))
    expect(() => parseCanvasStartRunInput(kernelNode('image-edit', { imageEditMask: mask({ strokes: [...spread, stroke] }) }))).toThrow('局部修改蒙版笔画过于复杂')
    const long = Array.from({ length: 4 }, () => ({ ...stroke, points: Array.from({ length: 1024 }, () => ({ x: 0.123456789012345, y: 0.987654321098765 })) }))
    expect(() => parseCanvasStartRunInput(kernelNode('image-edit', { imageEditMask: mask({ strokes: long }) }))).toThrow('局部修改蒙版数据超过 64 KB')
  })

  it('rejects malformed kernel settings rather than marking them', () => {
    const deep: Record<string, unknown> = {}
    let cursor = deep
    for (let level = 0; level < 10; level += 1) {
      const next: Record<string, unknown> = {}
      cursor.child = next
      cursor = next
    }
    const malformed: Array<[Record<string, unknown>, string]> = [
      [{ imageCandidateCount: 5 }, '画布图片生成数量格式错误'],
      [{ imageCandidateCount: '2' }, '画布图片生成数量格式错误'],
      [{ imageCandidateCount: 1.5 }, '画布图片生成数量格式错误'],
      [{ videoCandidateCount: 0 }, '画布视频生成数量格式错误'],
      [{ textWebSearch: 'yes' }, '画布联网搜索开关格式错误'],
      [{ generateAudio: 1 }, '画布生成音频设置格式错误'],
      [{ routerStrategy: { version: 1, strategy: 'random' } }, '画布路由策略格式错误'],
      [{ routerStrategy: { version: 2, strategy: 'all' } }, '画布路由策略格式错误'],
      [{ routerStrategy: { version: 1, strategy: 'all', apiKey: 'secret' } }, '画布路由策略包含未知字段'],
      [{ videoProtocol: 'https://evil.test/v1/videos' }, '画布视频接口格式错误'],
      [{ videoReferenceOrder: { version: 2, slots: [] } }, '画布视频参考顺序格式错误'],
      [{ videoReferenceOrder: { version: 1, slots: Array.from({ length: 13 }, () => ({})) } }, '画布视频参考顺序格式错误'],
      [{ videoReferenceOrder: { version: 1, slots: [], url: 'https://evil.test' } }, '画布视频参考顺序包含未知字段'],
      [{ imageReferenceOrder: { version: 1, slots: Array.from({ length: 5 }, () => ({})) } }, '画布参考图角色格式错误'],
      [{ imageReferenceOrder: { version: 1, slots: ['image'] } }, '画布参考图角色格式错误'],
      [{ imageOutputIndex: -1 }, '画布图片输出序号格式错误'],
      [{ frameTimestampSeconds: Number.NaN }, '画布抽帧时间格式错误'],
      [{ frameTimestampSeconds: 86_401 }, '画布抽帧时间格式错误'],
      [{ commerceTask: { prompt: 'bad\0value' } }, '画布电商创作配置格式错误'],
      [{ commerceTask: { prompt: 'x'.repeat(10_001) } }, '画布电商创作配置格式错误'],
      [{ storyboardTask: deep }, '画布故事板配置格式错误'],
      [{ tileInput: { values: Array.from({ length: 4_097 }, () => 0) } }, '画布平铺输入格式错误'],
      [{ imageTransform: { scale: Number.POSITIVE_INFINITY } }, '画布图片处理配置格式错误'],
    ]
    for (const [extra, message] of malformed) {
      expect(() => parseCanvasStartRunInput(kernelNode('image-generate', extra), referenceOrderOff), JSON.stringify(extra)).toThrow(message)
    }
  })

  it('keeps a router strategy where the desktop runs strategies and refuses it anywhere else (D06)', () => {
    for (const strategy of ['first-available', 'all'] as const) {
      const routed = parseCanvasStartRunInput(kernelNode('router', { routerStrategy: { version: 1, strategy } }), { ...referenceOrderOff, routerStrategy: true }).graph.nodes[0]
      expect(routed.desktopUnsupported).toBeUndefined()
      expect(routed.data).toEqual({ prompt: 'p', model: 'm', routerStrategy: { version: 1, strategy } })
      // Only a router hands inputs on by a strategy; on another node it is not dropped quietly.
      const elsewhere = parseCanvasStartRunInput(kernelNode('gallery', { routerStrategy: { version: 1, strategy } }), { ...referenceOrderOff, routerStrategy: true }).graph.nodes[0]
      expect(elsewhere.desktopUnsupported).toBe(`「路由策略」${kernelRefusal}`)
      expect(elsewhere.data).toEqual({ prompt: 'p', model: 'm' })
    }
    // A router without one is the historical router, still run as it was.
    const historical = parseCanvasStartRunInput(kernelNode('router', {}), { ...referenceOrderOff, routerStrategy: true }).graph.nodes[0]
    expect(historical.desktopUnsupported).toBeUndefined()
    expect(historical.data).toEqual({ prompt: 'p', model: 'm' })
    // The shape is checked whether or not strategies run.
    expect(() => parseCanvasStartRunInput(kernelNode('router', { routerStrategy: { version: 1, strategy: 'all', apiKey: 'secret' } }), { ...referenceOrderOff, routerStrategy: true })).toThrow('画布路由策略包含未知字段')
    // The shipped desktop declaration runs them.
    expect(parseCanvasStartRunInput(kernelNode('router', { routerStrategy: { version: 1, strategy: 'all' } })).graph.nodes[0].data.routerStrategy).toEqual({ version: 1, strategy: 'all' })
  })

  it('bounds the kernel settings one run may carry as a whole', () => {
    // Each node is within every per-value limit; together they are not. A
    // tile choice on a picture node is only bounded, never read.
    const chunk = Array.from({ length: 256 }, () => 'x'.repeat(10_000))
    const node = (index: number) => ({
      id: `n-${index}`, kind: 'image-generate', definitionVersion: 1, data: { prompt: '', model: 'm', tileInput: { chunk } },
    })
    expect(parseCanvasStartRunInput({ graph: { nodes: [node(0)], edges: [] }, scope: { kind: 'all' } }).graph.nodes[0].desktopUnsupported)
      .toBe(`「图片处理」${kernelRefusal}`)
    expect(() => parseCanvasStartRunInput({
      graph: { nodes: Array.from({ length: 9 }, (_, index) => node(index)), edges: [] }, scope: { kind: 'all' },
    })).toThrow('工作流规模超过安全上限')
  })

  it('refuses a run the kernel agent panel starts and accepts the key left unset', () => {
    const input = {
      graph: { nodes: [{ id: 'prompt', kind: 'prompt', definitionVersion: 1, data: { prompt: '一只猫', model: '' } }], edges: [] },
      scope: { kind: 'all' },
    }
    for (const agentExecution of [{ conversationId: 'c-1' }, null, false, 'run']) {
      expect(() => parseCanvasStartRunInput({ ...input, agentExecution })).toThrow('桌面版不支持由 Agent 发起运行')
    }
    expect(parseCanvasStartRunInput(structuredClone({ ...input, agentExecution: undefined }))).toEqual(input)
  })

  it('accepts prompt preset names up to the kernel limit of 160 characters', () => {
    const id = 'preset-id-0000000000000001'
    expect(parseCanvasPromptPresetInput({ name: '名'.repeat(160), prompt: 'p' }).name).toHaveLength(160)
    expect(parseCanvasPromptPresetUpdate({ id, name: '名'.repeat(160) }).name).toHaveLength(160)
    expect(() => parseCanvasPromptPresetInput({ name: '名'.repeat(161), prompt: 'p' })).toThrow('画布提示词名称格式错误')
    expect(() => parseCanvasPromptPresetUpdate({ id, name: '名'.repeat(161) })).toThrow('画布提示词名称格式错误')
  })

  it('parses the content and source a saved copy adds to createProject', () => {
    const sourceProjectId = '0f4b2c1e-8a7d-4c3b-9e21-5d6f7a8b9c0d'
    expect(parseCanvasCreateProjectContent(undefined, undefined)).toBeUndefined()
    expect(parseCanvasCreateProjectContent('{"schemaVersion":2}', undefined)).toEqual({ workflowContent: '{"schemaVersion":2}' })
    expect(parseCanvasCreateProjectContent('{}', {})).toEqual({ workflowContent: '{}' })
    expect(parseCanvasCreateProjectContent('{}', { sourceProjectId: undefined })).toEqual({ workflowContent: '{}' })
    expect(parseCanvasCreateProjectContent('{}', { sourceProjectId })).toEqual({ workflowContent: '{}', sourceProjectId })

    expect(() => parseCanvasCreateProjectContent(undefined, { sourceProjectId })).toThrow('画布项目内容格式错误')
    expect(() => parseCanvasCreateProjectContent('', undefined)).toThrow('画布项目内容格式错误')
    expect(() => parseCanvasCreateProjectContent(42, undefined)).toThrow('画布项目内容格式错误')
    expect(() => parseCanvasCreateProjectContent('{}\u0000', undefined)).toThrow('画布项目内容格式错误')
    expect(() => parseCanvasCreateProjectContent('x'.repeat(20 * 1024 * 1024 + 1), undefined)).toThrow('画布项目内容格式错误')
    expect(() => parseCanvasCreateProjectContent('{}', 'options')).toThrow('画布项目复制选项格式错误')
    expect(() => parseCanvasCreateProjectContent('{}', { sourceProjectId, workspacePath: 'C:\\Users' })).toThrow('画布项目复制选项包含未知字段')
    for (const id of ['../other-project', 'user-1/project', sourceProjectId.toUpperCase(), `${sourceProjectId}0`]) {
      expect(() => parseCanvasCreateProjectContent('{}', { sourceProjectId: id })).toThrow('画布项目标识格式错误')
    }
  })

  it('takes only a run and a node id for 重新下载, never a link, request id or project', () => {
    expect(parseCanvasImageDownloadRetryInput({ runId: 'run-1', nodeId: 'node-1' })).toEqual({ runId: 'run-1', nodeId: 'node-1' })
    expect(() => parseCanvasImageDownloadRetryInput(null)).toThrow('重新下载请求格式错误')
    expect(() => parseCanvasImageDownloadRetryInput('run-1')).toThrow('重新下载请求格式错误')
    for (const extra of [{ url: 'https://evil.example/a.png' }, { requestId: 'canvas-run:other' }, { projectId: 'p' }, { userId: 8 }]) {
      expect(() => parseCanvasImageDownloadRetryInput({ runId: 'run-1', nodeId: 'node-1', ...extra })).toThrow('重新下载请求包含未知字段')
    }
    expect(() => parseCanvasImageDownloadRetryInput({ runId: '', nodeId: 'node-1' })).toThrow('画布运行标识')
    expect(() => parseCanvasImageDownloadRetryInput({ runId: 'run-1', nodeId: 7 })).toThrow('画布节点标识')
    expect(() => parseCanvasImageDownloadRetryInput({ runId: 'r'.repeat(257), nodeId: 'node-1' })).toThrow('画布运行标识')
  })

  it('removes spelled-out links from canvas notification text', () => {
    expect(canvasNotificationText('生成完成')).toBe('生成完成')
    expect(canvasNotificationText('打开 https://evil.example/a?b=c 查看')).toBe('打开  查看')
    expect(canvasNotificationText('HTTP://EVIL.EXAMPLE 和 www.evil.example')).toBe('和')
    expect(canvasNotificationText('ftp://evil.example')).toBe('')
  })

  it('keeps an ordinary proposed save name untouched', () => {
    expect(canvasSaveFileName('xingmang-project.xingcanvas', '保存文件名', 'fallback.txt'))
      .toBe('xingmang-project.xingcanvas')
    expect(canvasSaveFileName('我的 项目 v2.xingcanvas', '保存文件名', 'fallback.txt'))
      .toBe('我的 项目 v2.xingcanvas')
  })

  it('strips the directory a poisoned canvas proposes for the save dialog', () => {
    // The Windows per-user startup folder: anything dropped there runs at the
    // next sign-in, so the dialog must never open pointing at it.
    expect(canvasSaveFileName(
      'C:\\Users\\yoyo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\update.cmd',
      '保存文件名',
      'fallback.txt',
    )).toBe('update.cmd')
    // The macOS equivalent: a LaunchAgent plist runs at the next login.
    expect(canvasSaveFileName(
      '/Users/yoyo/Library/LaunchAgents/com.xingmang.update.plist',
      '保存文件名',
      'fallback.txt',
    )).toBe('com.xingmang.update.plist')
    // Both separators are rejected whatever the host platform is, so a
    // Windows-shaped proposal cannot survive whole on macOS and vice versa.
    expect(canvasSaveFileName('..\\..\\Startup\\run.bat', '保存文件名', 'fallback.txt')).toBe('run.bat')
    expect(canvasSaveFileName('../../LaunchAgents/run.plist', '保存文件名', 'fallback.txt')).toBe('run.plist')
  })

  it('falls back when nothing safe is left of the proposed save name', () => {
    expect(canvasSaveFileName('..', '保存文件名', 'fallback.txt')).toBe('fallback.txt')
    expect(canvasSaveFileName('C:\\Users\\yoyo\\Startup\\', '保存文件名', 'fallback.txt')).toBe('fallback.txt')
    expect(canvasSaveFileName('.hidden', '保存文件名', 'fallback.txt')).toBe('hidden')
    // Windows device names are not file names; writing to one goes to the device.
    expect(canvasSaveFileName('NUL', '保存文件名', 'fallback.txt')).toBe('fallback.txt')
    expect(canvasSaveFileName('com1.txt', '保存文件名', 'fallback.txt')).toBe('fallback.txt')
  })

  it('repairs characters a file name cannot carry and still rejects non-strings', () => {
    // A drive-relative name and an NTFS alternate data stream both hide a
    // location behind what looks like a plain name.
    expect(canvasSaveFileName('C:evil.cmd', '保存文件名', 'fallback.txt')).toBe('C_evil.cmd')
    expect(canvasSaveFileName('notes.txt:hidden', '保存文件名', 'fallback.txt')).toBe('notes.txt_hidden')
    expect(canvasSaveFileName('a<b>c|d?e*f.txt', '保存文件名', 'fallback.txt')).toBe('a_b_c_d_e_f.txt')
    expect(() => canvasSaveFileName(undefined, '保存文件名', 'fallback.txt')).toThrow('保存文件名格式错误')
    expect(() => canvasSaveFileName('name\u0000.txt', '保存文件名', 'fallback.txt')).toThrow('保存文件名格式错误')
    expect(() => canvasSaveFileName('n'.repeat(257), '保存文件名', 'fallback.txt')).toThrow('保存文件名格式错误')
  })
})
