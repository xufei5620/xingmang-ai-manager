import { describe, expect, it } from 'vitest'
import { parseCanvasVideoGenerateInput } from '../../canvas-request-parser'
import {
  maximumVideoSaveNameLength,
  maximumVideoStudioAudioBytes,
  maximumVideoStudioExportBytes,
  maximumVideoStudioStreamChunkBytes,
  parseAiAudioRangeReadInput,
  parseAiVideoAssetId,
  parseAiVideoGenerateInput,
  parseAiVideoRangeReadInput,
  parseVideoSaveName,
  parseVideoStudioExportBytes,
  parseVideoStudioExportSessionId,
  parseVideoStudioPlanInput,
  parseVideoStudioWriteExportChunkInput,
} from './ai-video'

const assetA = 'A'.repeat(43)
const assetB = 'B'.repeat(43)
const generate = { requestId: 'video-1', group: '视频分组', model: 'grok-video', prompt: '海浪\n远处有船', seconds: '6' }
const plan = { requestId: 'plan-1', group: '文字分组', model: 'gpt-6-astra', idea: '一只猫\n回家', shotCount: 4, secondsPerShot: 6, aspect: '16:9', captions: true }

describe('main window video request parsers', () => {
  it('accepts what the chat and video studio pages send, reference images included', () => {
    expect(parseAiVideoGenerateInput({ ...generate, imageAssetIds: [assetA, assetB], width: 720, height: 1280 })).toEqual({
      ...generate, imageAssetIds: [assetA, assetB], width: 720, height: 1280,
    })
    expect(parseAiVideoGenerateInput({ ...generate, mode: 'i2va', resolution: '720p', aspectRatio: '9:16', promptOptimization: false }))
      .toMatchObject({ mode: 'i2va', resolution: '720p', aspectRatio: '9:16', promptOptimization: false })
  })

  it('accepts a strict retry flag only in the main window without relaxing the video field list', () => {
    expect(parseAiVideoGenerateInput(generate)).toStrictEqual(generate)
    for (const recoveryRetry of [true, false]) {
      const input = { ...generate, recoveryRetry }
      expect(parseAiVideoGenerateInput(input)).toStrictEqual(input)
      expect(() => parseCanvasVideoGenerateInput(input)).toThrow('画布视频请求包含未知字段')
      expect(() => parseAiVideoGenerateInput({ ...input, expectedUserId: 9 })).toThrow('视频请求包含未知字段')
    }
    for (const recoveryRetry of [null, undefined, 'true', 'false', 1, 0, {}, []]) {
      expect(() => parseAiVideoGenerateInput({ ...generate, recoveryRetry })).toThrow('视频重试标记格式错误')
    }
  })

  it('refuses the canvas-only references, account fields and bad values with the main window wording', () => {
    for (const [input, message] of [
      [null, '视频请求格式错误'],
      [{ ...generate, imageAssetId: assetA }, '视频请求包含未知字段'],
      [{ ...generate, videoAssetIds: [assetA] }, '视频请求包含未知字段'],
      [{ ...generate, audioAssetIds: [assetA] }, '视频请求包含未知字段'],
      [{ ...generate, expectedUserId: 9 }, '视频请求包含未知字段'],
      [{ ...generate, projectId: 'p' }, '视频请求包含未知字段'],
      [{ ...generate, imageAssetIds: ['../a'] }, '视频参考图片资产标识格式错误'],
      [{ ...generate, imageAssetIds: [assetA, assetA] }, '视频参考图片不能重复'],
      [{ ...generate, imageAssetIds: Array.from({ length: 10 }, (_, index) => `${index}`.padEnd(43, 'x')) }, '视频参考图片数量格式错误'],
      [{ ...generate, seconds: '16' }, '视频时长必须是 1-15 秒的整数'],
      [{ ...generate, width: 720 }, '视频比例不受支持'],
      [{ ...generate, mode: 'auto' }, 'MiniMax 生成模式不受支持'],
      [{ ...generate, resolution: '1080p' }, 'MiniMax 分辨率不受支持'],
      [{ ...generate, promptOptimization: 'yes' }, 'MiniMax 提示词优化开关格式错误'],
      [{ ...generate, prompt: '海浪\x1B' }, '视频提示词格式错误'],
      [{ ...generate, model: 'm'.repeat(129) }, '视频模型格式错误'],
    ] as const) {
      expect(() => parseAiVideoGenerateInput(input), JSON.stringify(input)).toThrow(message)
    }
  })

  it('keeps the canvas wording and its extra references after sharing the parser', () => {
    expect(parseCanvasVideoGenerateInput({ ...generate, imageAssetId: assetA, videoAssetIds: [assetB] }))
      .toEqual({ ...generate, imageAssetId: assetA, videoAssetIds: [assetB] })
    expect(() => parseCanvasVideoGenerateInput({ ...generate, extra: 1 })).toThrow('画布视频请求包含未知字段')
    expect(() => parseCanvasVideoGenerateInput({ ...generate, seconds: '0' })).toThrow('画布视频时长必须是 1-15 秒的整数')
    expect(() => parseCanvasVideoGenerateInput({ ...generate, mode: 'auto' })).toThrow('画布 MiniMax 生成模式不受支持')
  })

  it('reads a storyboard request and refuses anything outside its limits', () => {
    expect(parseVideoStudioPlanInput(plan)).toEqual(plan)
    for (const [input, message] of [
      [[], '分镜请求格式错误'],
      [{ ...plan, userId: 1 }, '分镜请求包含未知字段'],
      [{ ...plan, idea: '   ' }, '想法要写 1 到 2000 个字'],
      [{ ...plan, idea: '猫'.repeat(2_001) }, '想法要写 1 到 2000 个字'],
      [{ ...plan, idea: '猫\x07' }, '想法要写 1 到 2000 个字'],
      [{ ...plan, shotCount: 0 }, '镜头数要在 1 到 12 个之间'],
      [{ ...plan, shotCount: 13 }, '镜头数要在 1 到 12 个之间'],
      [{ ...plan, shotCount: 2.5 }, '镜头数要在 1 到 12 个之间'],
      [{ ...plan, secondsPerShot: 16 }, '每个镜头要在 1 到 15 秒之间'],
      [{ ...plan, aspect: '4:3' }, '成片画面比例不受支持'],
      [{ ...plan, captions: 'yes' }, '字幕开关格式错误'],
      [{ ...plan, requestId: '' }, '分镜请求标识格式错误'],
    ] as const) {
      expect(() => parseVideoStudioPlanInput(input), JSON.stringify(input)).toThrow(message)
    }
  })

  it('turns a film title into a plain file name for the save dialog and nothing that reads as a path', () => {
    expect(parseVideoSaveName(undefined)).toBeUndefined()
    expect(parseVideoSaveName('回家的猫')).toBe('回家的猫.mp4')
    expect(parseVideoSaveName('  ../../Windows\\System32/回家:的*猫?  ')).toBe('Windows System32 回家 的 猫.mp4')
    expect(parseVideoSaveName('第 1 集.')).toBe('第 1 集.mp4')
    // Control characters and the marks that flip text direction (so "evil\u202Egpj.mp4" cannot pass for a picture) are dropped.
    expect(parseVideoSaveName('a\u0000b\u202Egpj')).toBe('a b gpj.mp4')
    expect(Array.from(parseVideoSaveName('长'.repeat(150))!)).toHaveLength(maximumVideoSaveNameLength + 4)
    // Nothing left, or a name Windows keeps for devices, falls back to the stored file name.
    for (const title of ['', '   ', '...', '<>|', 'CON', 'nul', 'com1', 'LPT9', 'aux.备份']) expect(parseVideoSaveName(title)).toBeUndefined()
    expect(parseVideoSaveName('CONTROL')).toBe('CONTROL.mp4')
    for (const value of [42, null, { name: 'x' }, 'x'.repeat(201)]) expect(() => parseVideoSaveName(value)).toThrow('另存的文件名格式错误')
  })

  it('takes only well-formed asset ids', () => {
    expect(parseAiVideoAssetId(assetA)).toBe(assetA)
    for (const value of ['../../etc/passwd', `${assetA}x`, 42, undefined]) {
      expect(() => parseAiVideoAssetId(value)).toThrow('视频编号格式错误')
    }
  })

  it('takes the composed film as bytes without copying and refuses empty, oversize or non-byte input', () => {
    const bytes = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112])
    const parsed = parseVideoStudioExportBytes(bytes)
    expect(Buffer.isBuffer(parsed)).toBe(true)
    expect(parsed.buffer).toBe(bytes.buffer)
    expect([...parseVideoStudioExportBytes(bytes.buffer)]).toEqual([...bytes])
    expect(() => parseVideoStudioExportBytes(new Uint8Array())).toThrow('成片内容为空，请重新导出')
    expect(() => parseVideoStudioExportBytes('ftyp')).toThrow('成片内容格式错误')
    expect(() => parseVideoStudioExportBytes([1, 2, 3])).toThrow('成片内容格式错误')
    // A real 512 MB buffer is too much for a unit test; only the length is read before refusing.
    const oversize = { byteLength: maximumVideoStudioExportBytes + 1 }
    Object.setPrototypeOf(oversize, Uint8Array.prototype)
    expect(() => parseVideoStudioExportBytes(oversize)).toThrow('成片超过 512 MB')
  })

  it('parses video and audio ranged-read inputs and enforces 4 MB chunk and whitelist limits', () => {
    expect(parseAiVideoRangeReadInput({ assetId: assetA })).toEqual({ assetId: assetA })
    expect(parseAiVideoRangeReadInput({ assetId: assetA, start: 0, end: maximumVideoStudioStreamChunkBytes })).toEqual({
      assetId: assetA, start: 0, end: maximumVideoStudioStreamChunkBytes,
    })
    expect(parseAiAudioRangeReadInput({ assetId: assetB })).toEqual({ assetId: assetB })
    expect(parseAiAudioRangeReadInput({ assetId: assetB, start: 1024, end: 4096 })).toEqual({
      assetId: assetB, start: 1024, end: 4096,
    })

    for (const [input, message] of [
      [null, '视频分片读取请求格式错误'],
      [{ assetId: assetA, userId: 7 }, '视频分片读取请求包含未知字段'],
      [{ assetId: '../escape' }, '视频编号格式错误'],
      [{ assetId: assetA, start: 0 }, '视频分片读取范围必须同时指定起止偏移'],
      [{ assetId: assetA, end: 16 }, '视频分片读取范围必须同时指定起止偏移'],
      [{ assetId: assetA, start: -1, end: 16 }, '视频分片读取起始偏移无效'],
      [{ assetId: assetA, start: 16, end: 16 }, '视频分片读取结束偏移无效'],
      [{ assetId: assetA, start: 16, end: 8 }, '视频分片读取结束偏移无效'],
      [{ assetId: assetA, start: 0, end: maximumVideoStudioStreamChunkBytes + 1 }, '视频单次分片读取不能超过 4 MB'],
      [{ assetId: assetA, start: maximumVideoStudioExportBytes - 1, end: maximumVideoStudioExportBytes + 1 }, '视频分片读取结束偏移无效'],
    ] as const) {
      expect(() => parseAiVideoRangeReadInput(input), JSON.stringify(input)).toThrow(message)
    }

    expect(() => parseAiAudioRangeReadInput({ assetId: assetB, start: maximumVideoStudioAudioBytes - 1, end: maximumVideoStudioAudioBytes + 1 }))
      .toThrow('音频分片读取结束偏移无效')
    expect(() => parseAiAudioRangeReadInput({ assetId: assetB, start: 0, end: maximumVideoStudioStreamChunkBytes + 1 }))
      .toThrow('音频单次分片读取不能超过 4 MB')
  })

  it('parses streaming export session ids and chunk writes without copying and enforces bounds', () => {
    const validSessionId = '550e8400-e29b-41d4-a716-446655440000'
    expect(parseVideoStudioExportSessionId(validSessionId)).toBe(validSessionId)
    for (const badId of ['', 'not-a-uuid', '../550e8400-e29b-41d4-a716-446655440000', 123, null]) {
      expect(() => parseVideoStudioExportSessionId(badId)).toThrow('视频导出会话编号格式错误')
    }

    const bytes = new Uint8Array([1, 2, 3, 4])
    const parsed = parseVideoStudioWriteExportChunkInput({ sessionId: validSessionId, position: 1024, bytes })
    expect(parsed.sessionId).toBe(validSessionId)
    expect(parsed.position).toBe(1024)
    expect(Buffer.isBuffer(parsed.bytes)).toBe(true)
    expect(parsed.bytes.buffer).toBe(bytes.buffer)
    expect([...parseVideoStudioWriteExportChunkInput({ sessionId: validSessionId, position: 0, bytes: bytes.buffer }).bytes]).toEqual([1, 2, 3, 4])

    const oversizeChunk = { byteLength: maximumVideoStudioStreamChunkBytes + 1 }
    Object.setPrototypeOf(oversizeChunk, Uint8Array.prototype)
    const tinyChunk = new Uint8Array([9, 9])

    for (const [input, message] of [
      [null, '流式导出写入请求格式错误'],
      [{ sessionId: validSessionId, position: 0, bytes: tinyChunk, path: 'x' }, '流式导出写入请求包含未知字段'],
      [{ sessionId: 'bad', position: 0, bytes: tinyChunk }, '视频导出会话编号格式错误'],
      [{ sessionId: validSessionId, position: -1, bytes: tinyChunk }, '视频写入偏移无效'],
      [{ sessionId: validSessionId, position: 1.5, bytes: tinyChunk }, '视频写入偏移无效'],
      [{ sessionId: validSessionId, position: 0, bytes: 'raw' }, '视频写入分片格式错误'],
      [{ sessionId: validSessionId, position: 0, bytes: new Uint8Array() }, '视频写入分片为空'],
      [{ sessionId: validSessionId, position: 0, bytes: oversizeChunk }, '视频写入分片不能超过 4 MB'],
      [{ sessionId: validSessionId, position: maximumVideoStudioExportBytes - 1, bytes: tinyChunk }, '成片超过 512 MB'],
    ] as const) {
      expect(() => parseVideoStudioWriteExportChunkInput(input), JSON.stringify(input)).toThrow(message)
    }
  })
})
