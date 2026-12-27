import { describe, expect, it, vi } from 'vitest'
import { buildVideoProviders, createCanvasVideoModels, describeVideoModel, loadVideoModels } from './canvas-video-models'
import type { CanvasModelSource } from './canvas-models'

function source(groups: Readonly<Record<string, readonly [ratio: number, models: readonly string[] | Error]>>) {
  return {
    listGroups: vi.fn<CanvasModelSource['listGroups']>(async () => Object.entries(groups).map(([name, [ratio]]) => ({ name, ratio }))),
    listModels: vi.fn<CanvasModelSource['listModels']>(async (name) => {
      const [, models] = groups[name]
      if (models instanceof Error) throw models
      return models
    }),
  }
}

describe('canvas video models', () => {
  it('lists only what the capability table lets through', () => {
    expect(describeVideoModel('minimax-h3-fast', 'g')).toMatchObject({
      id: 'minimax-h3-fast', group: 'g', name: 'H3 Fast', fullName: 'MiniMax H3 Fast', detail: '更快', resolutions: ['480p', '720p'], lastFrame: true,
    })
    expect(describeVideoModel('grok-imagine-video-1.5', 'g')).toMatchObject({ name: 'Grok Imagine Video 1.5', resolutions: [], lastFrame: false })
    for (const model of ['minimax-h3-pro', 'sora-2', 'veo-3', 'gpt-image-2', 'claude-sonnet-5', '']) expect(describeVideoModel(model, 'g'), model).toBeNull()
  })

  it('asks every group and takes a model from the cheapest one that has it', async () => {
    const models = await loadVideoModels(source({
      贵: [3, ['minimax-h3-base', 'grok-imagine-video']], 坏: [0.1, new Error('offline')], 便宜: [0.5, ['minimax-h3-base']], 聊天: [1, ['claude-sonnet-5']],
    }))
    expect(models.map(({ id, group }) => [id, group])).toEqual([['minimax-h3-base', '便宜'], ['grok-imagine-video', '贵']])
    expect(buildVideoProviders(models)).toEqual([
      { id: 'minimax', name: 'MiniMax', logo: 'minimax', lastFrame: true, models: [{ id: 'minimax-h3-base', name: 'H3 Base', detail: '画质最好', resolutions: ['480p', '720p'], tasks: ['video'] }] },
      { id: 'grok', name: 'Grok', logo: 'grok', models: [{ id: 'grok-imagine-video', name: 'Grok Imagine Video', resolutions: [], tasks: ['video'] }] },
    ])
  })

  it.each([
    ['timed out', new Error('连接账号服务超时，请检查网络后重试。')],
    ['answered with a server error', new Error('模型查询失败，服务返回 500')],
  ])('does not say "none" when the group that may have them %s', async (_label, problem) => {
    const kept = createCanvasVideoModels(() => 0)
    const unread = source({ 视频: [2, problem], 聊天: [1, ['claude-sonnet-5']] })
    await expect(kept.load('7', unread)).rejects.toMatchObject({ code: 'READ_FAILED', message: '没有读到能用的视频模型，请检查网络后再试。' })
    // It is not kept: the next look asks again and finds them.
    const back = source({ 视频: [2, ['minimax-h3-base']], 聊天: [1, ['claude-sonnet-5']] })
    expect(await kept.load('7', back)).toMatchObject([{ id: 'minimax-h3-base', group: '视频' }])
  })

  it('says "none" when every group was read and none has a video model', async () => {
    expect(await loadVideoModels(source({ 画图: [2, ['gpt-image-2']], 聊天: [1, ['claude-sonnet-5']] }))).toEqual([])
    expect(await loadVideoModels(source({}))).toEqual([])
  })

  it('tells "none" from "could not ask", and asks again after either', async () => {
    const broken = source({ a: [1, new Error('offline')] })
    const kept = createCanvasVideoModels(() => 0)
    await expect(kept.load('7', broken)).rejects.toMatchObject({ code: 'READ_FAILED' })
    await expect(kept.load('7', broken)).rejects.toMatchObject({ code: 'READ_FAILED' })
    expect(broken.listGroups).toHaveBeenCalledTimes(2)
    const none = source({ a: [1, ['claude-sonnet-5']] })
    expect(await kept.load('7', none)).toEqual([])
    await expect(kept.require('7', none, 'minimax-h3-base')).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    const some = source({ a: [1, ['minimax-h3-mini']] })
    expect(await kept.require('7', some, 'minimax-h3-mini')).toMatchObject({ group: 'a' })
    await kept.load('7', some)
    expect(some.listGroups).toHaveBeenCalledTimes(1)
    await kept.load('8', some)
    expect(some.listGroups).toHaveBeenCalledTimes(2)
  })
})
