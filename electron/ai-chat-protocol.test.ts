import { describe, expect, it } from 'vitest'
import {
  AI_CHAT_LIMITS,
  AiChatProtocolError,
  buildChatCompletionsRequest,
  buildGeminiImageEditRequest,
  buildImageGenerationRequest,
  buildVideoGenerationRequest,
  getKnownImageModelPresets,
  isImageChatGroup,
  isImageModel,
  markImageChatGroups,
  resolveAiModelCapability,
  selectAiChatModelsForGroup,
  supportsChatImageInput,
  toChatCompletionsWireBody,
  validateAiChatGroup,
} from './ai-chat-protocol'
import { GEMINI_IMAGE_MODEL_PATTERN as IMAGE_SKILL_GEMINI_PATTERN } from './xingmang-ai-skill'

describe('AI model capabilities', () => {
  it('uses explicit presets for verified image models', () => {
    for (const model of [
      'gemini-3.1-flash-image',
      'gpt-image-2',
      'gpt-image-2-2026-04-21',
      'jimeng_high_aes_general_v21_L',
      'grok-imagine-image',
      'grok-imagine-image-2.0',
      'grok-imagine-image-quality',
    ]) {
      expect(resolveAiModelCapability(model)).toMatchObject({
        kind: 'image',
        model,
        available: true,
        source: 'preset',
      })
    }
  })

  it('recognizes every verified video model without treating it as chat', () => {
    for (const model of [
      'grok-imagine-video', 'grok-imagine-video-1.5',
      'minimax-h3-mini', 'minimax-h3-fast', 'minimax-h3-base',
    ]) {
      expect(resolveAiModelCapability(model)).toMatchObject({
        kind: 'video', model, available: true, source: 'preset', maximumSeconds: 15,
      })
      expect(() => buildChatCompletionsRequest({
        model, messages: [{ role: 'user', content: '海浪' }],
      })).toThrowError(expect.objectContaining({ code: 'invalid-model' }))
    }
    expect(resolveAiModelCapability('minimax-h3-base')).toMatchObject({
      supportsImageInput: true, supportsVideoInput: false, supportsAudioInput: true,
    })
  })

  it('recognizes newer Grok video versions by name prefix as Grok video models', () => {
    for (const model of ['grok-imagine-video-2', 'grok-imagine-video-2.0-fast', 'Grok-Imagine-Video-3']) {
      expect(resolveAiModelCapability(model), model).toMatchObject({
        kind: 'video', model, provider: 'grok-video', available: true, hidden: false,
        source: 'fallback', minimumSeconds: 1, maximumSeconds: 15,
        supportsImageInput: true, supportsVideoInput: false, supportsAudioInput: false,
      })
      expect(() => buildChatCompletionsRequest({
        model, messages: [{ role: 'user', content: '海浪' }],
      }), model).toThrowError(expect.objectContaining({ code: 'invalid-model' }))
      expect(buildVideoGenerationRequest({ model, prompt: '海浪', seconds: '5' }), model)
        .toEqual({ model, prompt: '海浪', seconds: '5' })
    }
    // Only the exact family prefix counts: embedded or run-on names stay out of video generation.
    for (const model of ['proxy-grok-imagine-video-2', 'grok-imagine-videos', 'grok-imagine-video-']) {
      expect(resolveAiModelCapability(model), model).not.toMatchObject({ kind: 'video' })
    }
  })

  it('hides unrecognized video models instead of listing them as chat models', () => {
    for (const model of [
      'minimax-h3-pro', 'MiniMax-Hailuo-02', 'sora-2', 'sora-2-pro',
      'veo-3.1-fast', 'kling-v2-1-master', 'doubao-seedance-1-0-pro', 'wan2.2-t2v-plus',
    ]) {
      expect(resolveAiModelCapability(model), model).toMatchObject({ kind: 'chat', model, available: false, hidden: true })
      expect(supportsChatImageInput(model), model).toBe(false)
      expect(() => buildChatCompletionsRequest({
        model, messages: [{ role: 'user', content: '海浪' }],
      }), model).toThrowError(expect.objectContaining({ code: 'invalid-model' }))
      // Hiding is not recognition: an unknown video model still cannot start a paid video task.
      expect(() => buildVideoGenerationRequest({ model, prompt: 'p', seconds: '5' }), model)
        .toThrowError(expect.objectContaining({ code: 'model-not-video' }))
    }
    expect(selectAiChatModelsForGroup('Grok', ['grok-4', 'grok-imagine-video-2', 'grok-imagine-video', 'sora-2']))
      .toEqual(['grok-4', 'grok-imagine-video-2', 'grok-imagine-video'])
  })

  it('keeps chat models whose names only resemble video vendors', () => {
    for (const model of ['minimax-m2', 'MiniMax-Text-01', 'sora_image', 'sora-image', 'qwen3-vl-plus', 'veolia-chat']) {
      expect(resolveAiModelCapability(model), model).toEqual({
        kind: 'chat', model, available: true, hidden: false, source: 'fallback',
      })
    }
    expect(selectAiChatModelsForGroup('MiniMax', ['minimax-m2', 'minimax-h3-pro'])).toEqual(['minimax-m2'])
  })

  it('has no presets for the retired GPT Image 1 and 1.5 and reads them like any other gpt-image model', () => {
    // Both were taken off the service on 2026-12-10. An account that still lists one gets the ordinary
    // GPT Image rules instead of a special case, and the service answers for whether it still works.
    for (const model of ['gpt-image-1', 'gpt-image-1.5', 'gpt-image-1.5-2026-01-01']) {
      expect(resolveAiModelCapability(model), model).toMatchObject({
        kind: 'image',
        provider: 'gpt-image',
        available: true,
        hidden: false,
        source: 'fallback',
      })
    }
    const presets = getKnownImageModelPresets({ includeHidden: true }).map(({ model }) => model)
    expect(presets).not.toContain('gpt-image-1')
    expect(presets).not.toContain('gpt-image-1.5')
  })

  it('drops chat and hidden models from the image group and puts GPT Image 2 first', () => {
    expect(selectAiChatModelsForGroup('图片模型', [
      'gemini-3.1-flash-image',
      'gpt-image-2-2026-04-21',
      'jimeng_high_aes_general_v21_L',
      'gpt-image-2',
      'gpt-4o',
    ])).toEqual([
      'gpt-image-2',
      'gemini-3.1-flash-image',
      'jimeng_high_aes_general_v21_L',
    ])
    expect(selectAiChatModelsForGroup('生图分组', [
      'gemini-3.1-flash-image',
      'gpt-image-2',
    ])).toEqual(['gpt-image-2', 'gemini-3.1-flash-image'])
  })

  it('lists GPT Image 2.6 and 2.5 flare first and the sunburst models after GPT Image 2 in the image group', () => {
    const models = ['gpt-image-2.5-sunburst', 'gpt-image-2', 'gpt-4o', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.6-flare']
    const curated = ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst']

    expect(selectAiChatModelsForGroup('图片模型', models)).toEqual(curated)
    expect(selectAiChatModelsForGroup('画图', models, ['画图'])).toEqual(curated)
  })

  it('lists recognizable image and video models outside the curated order after it', () => {
    expect(selectAiChatModelsForGroup('图片模型', [
      'gpt-image-3',
      'gpt-4o',
      'sora-2',
      'gpt-image-2',
      'grok-imagine-video-2',
      'gpt-image-2-2026-04-21',
      'jimeng_future_v1',
      'grok-imagine-image-3',
      'gpt-image-2.5-flare',
    ])).toEqual([
      'gpt-image-2.5-flare',
      'gpt-image-2',
      'gpt-image-3',
      'grok-imagine-video-2',
      'jimeng_future_v1',
      'grok-imagine-image-3',
    ])
  })

  it('keeps a new-generation image group usable when none of the curated models remain', () => {
    const models = ['gpt-image-3', 'gpt-image-3-mini', 'gpt-5.6-sol']

    expect(selectAiChatModelsForGroup('图片模型', models)).toEqual(['gpt-image-3', 'gpt-image-3-mini'])
    expect(selectAiChatModelsForGroup('画图', models, ['画图'])).toEqual(['gpt-image-3', 'gpt-image-3-mini'])
    expect(selectAiChatModelsForGroup('图片模型', ['gpt-5.6-sol', 'gpt-image-2-2026-04-21'])).toEqual([])
  })

  it('keeps GPT Image 2.5 visible as image models in the default GPT group', () => {
    const models = ['gpt-5.6-sol', 'gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']

    expect(selectAiChatModelsForGroup('GPT', models)).toEqual(models)
    expect(selectAiChatModelsForGroup('GPT-中转/订阅', models)).toEqual(models)
    for (const model of ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']) {
      expect(resolveAiModelCapability(model)).toMatchObject({
        kind: 'image', provider: 'gpt-image', available: true, hidden: false, resolutions: ['1K', '2K', '4K'],
      })
    }
  })

  it('curates the image group under its current xm name only, now that the old name is gone', () => {
    const models = ['gpt-4o', 'jimeng_high_aes_general_v21_L', 'gpt-image-2']
    const curated = ['gpt-image-2', 'jimeng_high_aes_general_v21_L']

    expect(selectAiChatModelsForGroup('图片模型', models)).toEqual(curated)
    expect(selectAiChatModelsForGroup('图片模型-中转/订阅', models)).toEqual(models)
    expect(selectAiChatModelsForGroup('视频模型', models)).toEqual(models)
  })

  it('marks image groups by the built-in names and by the published group map', () => {
    expect(isImageChatGroup('图片模型')).toBe(true)
    expect(isImageChatGroup(' 生图分组 ')).toBe(true)
    expect(isImageChatGroup('画图')).toBe(false)
    expect(isImageChatGroup('画图', ['画图'])).toBe(true)
    const groups = [{ name: 'GPT', recommended: true as const }, { name: '画图' }, { name: '图片模型' }]
    expect(markImageChatGroups(groups, ['画图'])).toEqual([
      { name: 'GPT', recommended: true },
      { name: '画图', image: true },
      { name: '图片模型', image: true },
    ])
    expect(markImageChatGroups(groups).filter((group) => group.image).map((group) => group.name)).toEqual(['图片模型'])
  })

  it('curates groups the service status group map lists for images', () => {
    const models = ['gpt-4o', 'gpt-image-2']

    expect(selectAiChatModelsForGroup('画图', models, ['画图', '图片模型'])).toEqual(['gpt-image-2'])
    expect(selectAiChatModelsForGroup(' 画图 ', models, ['画图'])).toEqual(['gpt-image-2'])
    expect(selectAiChatModelsForGroup('GPT', models, ['画图'])).toEqual(models)
    expect(selectAiChatModelsForGroup('画图', models)).toEqual(models)
  })

  it('retains verified video models for the image group only when the server returns them', () => {
    expect(selectAiChatModelsForGroup('生图分组', [
      'grok-imagine-video',
      'gpt-image-2',
      'grok-imagine-video-1.5',
    ])).toEqual([
      'gpt-image-2',
      'grok-imagine-video-1.5',
      'grok-imagine-video',
    ])
  })

  it('hides hidden image entries without changing ordinary model order', () => {
    expect(selectAiChatModelsForGroup('openai', [
      'gpt-4o',
      'gpt-image-2-2026-04-21',
      'gpt-image-2',
      'gpt-5.6-sol',
    ])).toEqual(['gpt-4o', 'gpt-image-2', 'gpt-5.6-sol'])
  })

  it('uses restricted prefixes as image fallbacks without matching embedded names', () => {
    expect(resolveAiModelCapability('gpt-image-3-preview')).toMatchObject({
      kind: 'image',
      provider: 'gpt-image',
      source: 'fallback',
    })
    expect(resolveAiModelCapability('jimeng_future_v1')).toMatchObject({
      kind: 'image',
      provider: 'jimeng',
      source: 'fallback',
    })
    expect(resolveAiModelCapability('proxy-gpt-image-2')).toMatchObject({ kind: 'chat' })
    expect(resolveAiModelCapability('jimeng/bad')).toMatchObject({ kind: 'chat' })
    expect(isImageModel('gpt-4o')).toBe(false)
  })

  // 站上加的新 Gemini 出图型号以前被当成文字模型：图片分组里不列，硬拿来出图报「当前模型不支持图片生成」。
  it('recognizes newer Gemini image models by the image skill rule and routes them like Gemini 3.1 Flash Image', () => {
    // gemini-nano-banana-3 / 2.1 是谷歌 2026-12 的正式型号名，名字里没有 -image（yoyo 12-10：带不带 gemini- 前缀都认）。
    for (const model of ['nano-banana-2', 'nano-banana-pro', 'gemini-3-pro-image-preview', 'gemini-3.2-flash-image', 'Gemini-3.1-Flash-Image-Preview', 'nano-banana-3', 'nano-banana-2.1', 'gemini-nano-banana-3', 'gemini-nano-banana-2.1']) {
      expect(resolveAiModelCapability(model), model).toMatchObject({
        kind: 'image', model, provider: 'gemini-image', available: true, hidden: false, source: 'fallback',
        resolutions: ['1K', '2K', '4K'], defaultResolution: '1K', supportsEdits: true, qualities: [],
      })
    }
    for (const model of ['nano-banana', 'gemini-2.5-flash-image', 'gemini-2.0-flash-exp-image-generation']) {
      expect(resolveAiModelCapability(model), model).toMatchObject({
        kind: 'image', provider: 'gemini-image', source: 'fallback', resolutions: ['1K'], supportsEdits: true,
      })
    }
    for (const model of ['gemini-3-pro', 'gemini-2.0-flash-exp', 'gemini-embedding-001', 'proxy-nano-banana-2', 'gemini-image', 'gemini-nano-banana-', 'gemini-nano-bananas']) {
      expect(resolveAiModelCapability(model), model).toMatchObject({ kind: 'chat', available: true, hidden: false })
    }
  })

  it('agrees with the image skill on which names are Gemini image models', () => {
    const names = [
      'nano-banana', 'nano-banana-2', 'nano-banana-pro', 'nano-banana-', 'nano-bananas',
      'gemini-3-pro-image-preview', 'gemini-2.5-flash-image', 'gemini-3.2-flash-image', 'gemini-image', 'gemini-3-pro',
      'gemini-2.0-flash-exp', 'proxy-nano-banana-2', 'gemini--image',
      'gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-nano-banana', 'gemini-nano-banana-', 'proxy-gemini-nano-banana-3',
    ]
    for (const model of names) {
      expect(resolveAiModelCapability(model).kind === 'image', model).toBe(IMAGE_SKILL_GEMINI_PATTERN.test(model))
    }
  })

  it('recognizes other vendors\' image models that the relay serves through the Images API', () => {
    for (const model of [
      'dall-e-3', 'imagen-4.0-generate-001', 'qwen-image', 'qwen-image-plus', 'qwen-image-2.0-pro', 'z-image-turbo',
      'wan2.6-t2i', 'wanx2.1-t2i-turbo', 'flux-2-pro', 'flux.1-schnell', 'black-forest-labs/FLUX.1-schnell',
      'black-forest-labs/flux-1.1-pro', 'doubao-seedream-4-0-250828', 'doubao-seedream-3-0-t2i-250415', 'seedream-4.5',
    ]) {
      expect(resolveAiModelCapability(model), model).toEqual({
        kind: 'image', model, provider: 'images-api', available: true, hidden: false, source: 'fallback',
        sizePolicy: { kind: 'allow-list', values: ['auto'], default: 'auto' },
        qualities: [], resolutions: ['1K'], defaultResolution: '1K', supportsEdits: false, supportsMask: false,
      })
    }
  })

  it('leaves edit-only, chat and video models out of the name rules', () => {
    // Edit-only models need a source picture this path never sends.
    for (const model of ['qwen-image-edit', 'qwen-image-edit-plus', 'wan2.6-image', 'wanx2.1-imageedit', 'doubao-seededit-3-0-i2i', 'flux-1-edit']) {
      expect(resolveAiModelCapability(model), model).toMatchObject({ kind: 'chat' })
    }
    for (const model of ['qwen3-max', 'qwen-vl-max', 'doubao-seed-1.6', 'influx-7b', 'midjourney-v7', 'proxy-dall-e-3']) {
      expect(resolveAiModelCapability(model), model).toEqual({ kind: 'chat', model, available: true, hidden: false, source: 'fallback' })
    }
    // A name that also reads as video stays hidden, as before (#1059).
    for (const model of ['wan2.2-t2v-plus', 'doubao-seedance-1-0-pro', 'flux-video-1', 'nano-banana-video']) {
      expect(resolveAiModelCapability(model), model).toMatchObject({ kind: 'chat', available: false, hidden: true })
    }
  })

  it('lists newly recognized image models in the image group after the curated ones', () => {
    expect(selectAiChatModelsForGroup('图片模型', [
      'nano-banana-pro', 'gpt-image-2', 'doubao-seedream-4-0-250828', 'qwen-image-edit', 'gpt-5.6-sol', 'flux-2-pro', 'nano-banana-2',
    ])).toEqual(['gpt-image-2', 'nano-banana-pro', 'doubao-seedream-4-0-250828', 'flux-2-pro', 'nano-banana-2'])
  })
})

describe('chat completion protocol', () => {
  it('builds an OpenAI-compatible bounded chat body', () => {
    expect(buildChatCompletionsRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: '你好' }],
      stream: false,
      parameters: {
        temperature: 0.7,
        topP: 0.9,
        maxTokens: 4096,
        frequencyPenalty: -0.5,
        presencePenalty: 0.5,
        seed: 7,
      },
    })).toEqual({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: '你好' }],
      stream: false,
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 4096,
      frequency_penalty: -0.5,
      presence_penalty: 0.5,
      seed: 7,
    })
  })

  it('never constructs a messages body for an image model', () => {
    expect(() => buildChatCompletionsRequest({
      model: 'gpt-image-2',
      messages: [{ role: 'user', content: '画一只猫' }],
    })).toThrowError(AiChatProtocolError)
  })

  it('rejects message and numeric parameter limits', () => {
    expect(() => buildChatCompletionsRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'x'.repeat(AI_CHAT_LIMITS.messageLength + 1) }],
    })).toThrowError(expect.objectContaining({ code: 'input-limit-exceeded' }))
    expect(() => buildChatCompletionsRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'ok' }],
      parameters: { temperature: Number.NaN },
    })).toThrowError(expect.objectContaining({ code: 'invalid-parameter' }))
    expect(() => buildChatCompletionsRequest({
      model: 'gpt-4o',
      messages: Array.from({ length: AI_CHAT_LIMITS.messageCount + 1 }, () => ({
        role: 'user' as const,
        content: 'x',
      })),
    })).toThrowError(expect.objectContaining({ code: 'input-limit-exceeded' }))
  })
})

describe('image generation protocol', () => {
  it('uses low quality and base64 by default for GPT Image', () => {
    const body = buildImageGenerationRequest({
      model: 'gpt-image-2',
      prompt: '画一张中文海报',
      size: '1536x1152',
    })

    expect(body).toEqual({
      model: 'gpt-image-2',
      prompt: '画一张中文海报',
      n: 1,
      size: '1536x1152',
      quality: 'low',
    })
    expect(body).not.toHaveProperty('response_format')
    expect(body).not.toHaveProperty('messages')
  })

  it('supports all valid GPT quality levels and rejects unsupported values', () => {
    expect(buildImageGenerationRequest({
      model: 'gpt-image-2',
      prompt: 'cat',
      quality: 'high',
    })).toMatchObject({ quality: 'high' })
    expect(() => buildImageGenerationRequest({
      model: 'gpt-image-2',
      prompt: 'cat',
      quality: 'ultra' as never,
    })).toThrowError(expect.objectContaining({ code: 'invalid-image-quality' }))
  })

  it('enforces GPT Image 2 size rules', () => {
    expect(() => buildImageGenerationRequest({
      model: 'gpt-image-2',
      prompt: 'cat',
      size: '1025x1024',
    })).toThrowError(expect.objectContaining({ code: 'invalid-image-size' }))
    expect(() => buildImageGenerationRequest({
      model: 'gpt-image-2',
      prompt: 'cat',
      size: '8192x8192',
    })).toThrowError(expect.objectContaining({ code: 'invalid-image-size' }))
  })

  it('maps GPT Image 2 clarity tiers to bounded native pixel sizes', () => {
    expect(buildImageGenerationRequest({
      model: 'gpt-image-2', prompt: 'square', size: '1024x1024', imageResolution: '2K',
    })).toMatchObject({ size: '2048x2048' })
    expect(buildImageGenerationRequest({
      model: 'gpt-image-2', prompt: 'wide', size: '1280x720', imageResolution: '4K',
    })).toMatchObject({ size: '3840x2160' })
    expect(() => buildImageGenerationRequest({
      model: 'grok-imagine-image', prompt: 'cat', imageResolution: '2K',
    })).toThrowError(expect.objectContaining({ code: 'invalid-image-resolution' }))
  })

  it('maps GPT Image 2.5 clarity tiers the same way as GPT Image 2', () => {
    expect(buildImageGenerationRequest({
      model: 'gpt-image-2.5-flare', prompt: 'square', size: '1024x1024', imageResolution: '2K',
    })).toMatchObject({ model: 'gpt-image-2.5-flare', size: '2048x2048', quality: 'low' })
    expect(buildImageGenerationRequest({
      model: 'gpt-image-2.5-sunburst', prompt: 'wide', size: '1280x720', imageResolution: '4K',
    })).toMatchObject({ model: 'gpt-image-2.5-sunburst', size: '3840x2160' })
    expect(buildImageGenerationRequest({
      model: 'gpt-image-2.5-flare', prompt: 'square', size: '1024x1024', imageResolution: '1K',
    })).toMatchObject({ size: '1024x1024' })
  })

  it('maps Jimeng dimensions to extra_fields and never sends quality', () => {
    const body = buildImageGenerationRequest({
      model: 'jimeng_high_aes_general_v21_L',
      prompt: '水墨山水',
      size: '768x512',
      quality: 'high',
    })

    expect(body).toEqual({
      model: 'jimeng_high_aes_general_v21_L',
      prompt: '水墨山水',
      n: 1,
      extra_fields: { width: 768, height: 512 },
    })
    expect(body).not.toHaveProperty('response_format')
    expect(body).not.toHaveProperty('quality')
    expect(body).not.toHaveProperty('size')
    expect(body).not.toHaveProperty('messages')
    expect(buildImageGenerationRequest({
      model: 'jimeng_high_aes_general_v21_L',
      prompt: '方形插画',
    })).toMatchObject({ extra_fields: { width: 1024, height: 1024 } })
  })

  it('rejects chat and invalid Jimeng requests while keeping image prompts unbounded here', () => {
    expect(() => buildImageGenerationRequest({ model: 'gpt-4o', prompt: 'cat' }))
      .toThrowError(expect.objectContaining({ code: 'model-not-image' }))
    expect(buildImageGenerationRequest({
      model: 'gpt-image-2',
      prompt: 'x'.repeat(AI_CHAT_LIMITS.promptLength + 1),
    })).toMatchObject({ prompt: 'x'.repeat(AI_CHAT_LIMITS.promptLength + 1) })
    expect(() => buildImageGenerationRequest({
      model: 'jimeng_high_aes_general_v21_L',
      prompt: 'cat',
      size: '1280x720',
    })).toThrowError(expect.objectContaining({ code: 'invalid-image-size' }))
  })

  it('omits unsupported size and quality fields and requests inline output for Grok image models', () => {
    expect(buildImageGenerationRequest({
      model: 'grok-imagine-image-2.0', prompt: '电影感海岸', size: '1024x1024', quality: 'high', imageResolution: '1K',
    })).toEqual({
      model: 'grok-imagine-image-2.0', prompt: '电影感海岸', n: 1, response_format: 'b64_json',
    })
    expect(resolveAiModelCapability('grok-imagine-image-quality')).toMatchObject({
      kind: 'image', provider: 'grok-image', supportsEdits: true, resolutions: ['1K'],
    })
    expect(() => buildImageGenerationRequest({
      model: 'grok-imagine-image-2.0', prompt: '电影感海岸', imageResolution: '4K',
    })).toThrowError(expect.objectContaining({ code: 'invalid-image-resolution' }))
  })

  it('routes Gemini image generation through Chat Completions with an explicit aspect ratio', () => {
    expect(buildImageGenerationRequest({
      model: 'gemini-3.1-flash-image', prompt: '电影感海岸', size: '1280x720', quality: 'high', imageResolution: '4K',
    })).toEqual({
      model: 'gemini-3.1-flash-image',
      messages: [{ role: 'user', content: '电影感海岸' }],
      stream: false,
      extra_body: { google: { image_config: { aspect_ratio: '16:9', image_size: '4K' } } },
    })
    expect(resolveAiModelCapability('gemini-3.1-flash-image')).toMatchObject({
      kind: 'image', provider: 'gemini-image', supportsEdits: true, supportsMask: false, resolutions: ['1K', '2K', '4K'],
    })
    expect(resolveAiModelCapability('gpt-image-2')).toMatchObject({
      kind: 'image', provider: 'gpt-image', supportsEdits: true, supportsMask: true,
    })
    expect(resolveAiModelCapability('gpt-image-2-2026-04-21')).toMatchObject({
      kind: 'image', provider: 'gpt-image', supportsEdits: true, supportsMask: true,
    })
    expect(resolveAiModelCapability('gpt-image-2.5-flare')).toMatchObject({
      kind: 'image', provider: 'gpt-image', supportsEdits: true, supportsMask: false,
    })
    expect(() => buildImageGenerationRequest({
      model: 'gemini-3.1-flash-image', prompt: '图', size: '1111x777',
    })).toThrowError(expect.objectContaining({ code: 'invalid-image-size' }))
  })

  it('builds the same Gemini request for newer Gemini image models and leaves image_size out for Gemini 2', () => {
    expect(buildImageGenerationRequest({
      model: 'nano-banana-pro', prompt: '电影感海岸', size: '1280x720', quality: 'high', imageResolution: '4K',
    })).toEqual({
      model: 'nano-banana-pro',
      messages: [{ role: 'user', content: '电影感海岸' }],
      stream: false,
      extra_body: { google: { image_config: { aspect_ratio: '16:9', image_size: '4K' } } },
    })
    expect(buildImageGenerationRequest({ model: 'gemini-2.5-flash-image', prompt: '图', size: '720x1280' })).toEqual({
      model: 'gemini-2.5-flash-image',
      messages: [{ role: 'user', content: '图' }],
      stream: false,
      extra_body: { google: { image_config: { aspect_ratio: '9:16' } } },
    })
    expect(() => buildImageGenerationRequest({ model: 'nano-banana', prompt: '图', imageResolution: '2K' }))
      .toThrowError(expect.objectContaining({ code: 'invalid-image-resolution' }))
    expect(() => buildImageGenerationRequest({ model: 'nano-banana-2', prompt: '图', size: '1111x777' }))
      .toThrowError(expect.objectContaining({ code: 'invalid-image-size' }))
  })

  // yoyo 12-10：创作页选 gemini-3-pro-image 时参考图按钮是灰的。中转的改图接口不收 Gemini，参考图跟着出图那条对话请求发。
  it('adds Gemini references after the prompt as data URI image parts and keeps the image config', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    const jpeg = 'data:image/jpeg;base64,/9j/4AAQ'
    const generation = buildImageGenerationRequest({ model: 'gemini-3-pro-image', prompt: '换成夜景', size: '1280x720', imageResolution: '2K' })
    if (!('messages' in generation)) throw new Error('expected a Gemini chat request')
    expect(buildGeminiImageEditRequest(generation, [png, jpeg])).toEqual({
      model: 'gemini-3-pro-image',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '换成夜景' },
          { type: 'image_url', image_url: { url: png } },
          { type: 'image_url', image_url: { url: jpeg } },
        ],
      }],
      stream: false,
      extra_body: { google: { image_config: { aspect_ratio: '16:9', image_size: '2K' } } },
    })
    // The generation body it was built from is left as it was.
    expect(generation.messages).toEqual([{ role: 'user', content: '换成夜景' }])
  })

  it('refuses Gemini references that are missing, too many, or not inline PNG, JPEG or WebP', () => {
    const generation = buildImageGenerationRequest({ model: 'nano-banana-pro', prompt: '改一下', size: '1024x1024' })
    if (!('messages' in generation)) throw new Error('expected a Gemini chat request')
    const png = 'data:image/png;base64,iVBORw0KGgo='
    expect(() => buildGeminiImageEditRequest(generation, [])).toThrowError(expect.objectContaining({ code: 'input-limit-exceeded' }))
    expect(() => buildGeminiImageEditRequest(generation, Array(AI_CHAT_LIMITS.imagesPerMessage + 1).fill(png)))
      .toThrowError(expect.objectContaining({ code: 'input-limit-exceeded' }))
    for (const url of [
      'https://example.com/a.png',
      'data:image/gif;base64,R0lGODlh',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/png,not-base64',
      'data:image/png;base64,abc def',
      'asset-id-not-resolved',
    ]) {
      expect(() => buildGeminiImageEditRequest(generation, [url]), url).toThrowError(expect.objectContaining({ code: 'invalid-message' }))
    }
  })

  it('sends only model, prompt and n for image models the service sizes itself', () => {
    for (const input of [
      { model: 'doubao-seedream-4-0-250828', prompt: '海边', size: '1024x1024', quality: 'high' as const, imageResolution: '1K' as const },
      { model: 'qwen-image', prompt: '海边' },
      { model: 'flux-2-pro', prompt: '海边', size: 'auto' },
    ]) {
      expect(buildImageGenerationRequest(input), input.model).toEqual({ model: input.model, prompt: '海边', n: 1 })
    }
    expect(() => buildImageGenerationRequest({ model: 'imagen-4.0-generate-001', prompt: '海边', imageResolution: '2K' }))
      .toThrowError(expect.objectContaining({ code: 'invalid-image-resolution' }))
    expect(() => buildImageGenerationRequest({ model: 'qwen-image', prompt: ' ' }))
      .toThrowError(expect.objectContaining({ code: 'invalid-message' }))
  })
})

describe('video generation protocol', () => {
  it('builds an exact bounded OpenAI video request', () => {
    expect(buildVideoGenerationRequest({
      model: 'grok-imagine-video-1.5', prompt: '海浪拍打礁石', seconds: '15',
      image: 'data:image/png;base64,aGVsbG8=', width: 1280, height: 720,
    })).toEqual({
      model: 'grok-imagine-video-1.5', prompt: '海浪拍打礁石', seconds: '15',
      image: 'data:image/png;base64,aGVsbG8=', width: 1280, height: 720,
    })
  })

  it('rejects invalid models, durations and oversized image inputs before dispatch', () => {
    expect(() => buildVideoGenerationRequest({ model: 'gpt-4o', prompt: 'p', seconds: '5' }))
      .toThrowError(expect.objectContaining({ code: 'model-not-video' }))
    for (const seconds of ['0', '16', '5.5', '05', 'bad']) {
      expect(() => buildVideoGenerationRequest({ model: 'grok-imagine-video', prompt: 'p', seconds }))
        .toThrowError(expect.objectContaining({ code: 'invalid-video-seconds' }))
    }
    expect(() => buildVideoGenerationRequest({
      model: 'grok-imagine-video', prompt: 'p', seconds: '5', image: `data:image/png;base64,${'a'.repeat(13 * 1024 * 1024)}`,
    })).toThrowError(expect.objectContaining({ code: 'input-limit-exceeded' }))
    expect(() => buildVideoGenerationRequest({
      model: 'grok-imagine-video', prompt: 'p', seconds: '5', width: 1920, height: 1080,
    })).toThrowError(expect.objectContaining({ code: 'invalid-parameter' }))
  })

  it('builds and bounds the MiniMax H3 request contract', () => {
    expect(buildVideoGenerationRequest({
      model: 'minimax-h3-base', prompt: '镜头缓慢推进', seconds: '10', mode: 'ref2va',
      resolution: '720p', aspectRatio: '21:9', promptOptimization: true,
      imageCount: 2, audioCount: 1,
    })).toEqual({
      model: 'minimax-h3-base', mode: 'ref2va', resolution: '720p', prompt: '镜头缓慢推进',
      seconds: '10', aspect_ratio: '21:9', prompt_optimization: true,
    })
    expect(() => buildVideoGenerationRequest({
      model: 'minimax-h3-fast', prompt: 'p', seconds: '4', mode: 't2va',
    })).toThrowError(expect.objectContaining({ code: 'invalid-video-seconds' }))
    expect(() => buildVideoGenerationRequest({
      model: 'minimax-h3-fast', prompt: 'p', seconds: '5', mode: 'i2va', imageCount: 2,
    })).toThrowError(expect.objectContaining({ code: 'invalid-video-media' }))
    expect(() => buildVideoGenerationRequest({
      model: 'minimax-h3-fast', prompt: 'p', seconds: '5', mode: 'ref2va', imageCount: 10,
    })).toThrowError(expect.objectContaining({ code: 'invalid-video-media' }))
    expect(() => buildVideoGenerationRequest({
      model: 'minimax-h3-fast', prompt: 'p', seconds: '5', mode: 'ref2va', imageCount: 1, videoCount: 1,
    })).toThrowError(expect.objectContaining({
      code: 'invalid-video-media', message: expect.stringContaining('does not support reference videos'),
    }))
    expect(() => buildVideoGenerationRequest({
      model: 'minimax-h3-fast', prompt: 'p', seconds: '5', mode: 'fl2va', imageCount: 1,
    })).toThrowError(expect.objectContaining({ code: 'invalid-video-media', message: expect.stringContaining('exactly two images') }))
  })
})

describe('shared input validation', () => {
  it('bounds model and group identifiers', () => {
    expect(() => resolveAiModelCapability('x'.repeat(AI_CHAT_LIMITS.modelLength + 1)))
      .toThrowError(expect.objectContaining({ code: 'invalid-model' }))
    expect(validateAiChatGroup({ id: '生图分组', label: '生图分组', ratio: 1 })).toEqual({
      id: '生图分组',
      label: '生图分组',
      ratio: 1,
    })
    expect(() => validateAiChatGroup({ id: 'bad\nname', label: 'bad' }))
      .toThrowError(expect.objectContaining({ code: 'invalid-group' }))
  })
})

describe('chat image input', () => {
  const image = 'A'.repeat(43)

  it('recognises only models known to read images', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-4-5-20250929', 'gpt-5.6-sol', 'gpt-4o-mini', 'gpt-4.1', 'gemini-2.5-pro', 'grok-4', 'qwen2.5-vl-72b-instruct', 'o3', 'o4-mini']) {
      expect(supportsChatImageInput(model), model).toBe(true)
    }
    for (const model of ['gpt-3.5-turbo', 'gpt-4', 'gpt-oss-120b', 'deepseek-chat', 'claude-2.1', 'claude-instant-1', 'o3-mini', 'o1-mini', 'grok-3', 'gpt-image-2', 'grok-imagine-video', 'gpt-50x']) {
      expect(supportsChatImageInput(model), model).toBe(false)
    }
  })

  it('accepts image-only user messages for a model that reads images', () => {
    const body = buildChatCompletionsRequest({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: '', images: [image] }] })
    expect(body.messages).toEqual([{ role: 'user', content: '', images: [image] }])
  })

  it('refuses images for a model that cannot read them', () => {
    expect(() => buildChatCompletionsRequest({ model: 'deepseek-chat', messages: [{ role: 'user', content: '看图', images: [image] }] }))
      .toThrow(expect.objectContaining({ code: 'model-no-image-input' }))
  })

  it('refuses malformed, repeated, misplaced and excessive images', () => {
    const build = (messages: Parameters<typeof buildChatCompletionsRequest>[0]['messages']) => () => buildChatCompletionsRequest({ model: 'gpt-5.6-sol', messages })
    expect(build([{ role: 'user', content: 'x', images: ['../../etc'] }])).toThrow(AiChatProtocolError)
    expect(build([{ role: 'user', content: 'x', images: [image, image] }])).toThrow(AiChatProtocolError)
    expect(build([{ role: 'assistant', content: 'x', images: [image] }])).toThrow(AiChatProtocolError)
    const five = ['A', 'B', 'C', 'D', 'E'].map((letter) => letter.repeat(43))
    expect(build([{ role: 'user', content: 'x', images: five }])).toThrow(expect.objectContaining({ code: 'input-limit-exceeded' }))
    const perMessage = (letters: string[]) => ({ role: 'user' as const, content: 'x', images: letters.map((letter) => letter.repeat(43)) })
    expect(build([perMessage(['A', 'B', 'C', 'D']), perMessage(['E', 'F', 'G', 'H']), perMessage(['I'])])).toThrow(expect.objectContaining({ code: 'input-limit-exceeded' }))
    expect(AI_CHAT_LIMITS.imagesPerRequest).toBe(8)
  })

  it('replaces image ids with data URIs only on the wire', () => {
    const body = buildChatCompletionsRequest({ model: 'gpt-5.6-sol', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'hi', images: [image] }] })
    expect(toChatCompletionsWireBody(body, new Map([[image, 'data:image/png;base64,AA==']])).messages).toEqual([
      { role: 'system', content: 's' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
    ])
    expect(() => toChatCompletionsWireBody(body, new Map())).toThrow(AiChatProtocolError)
    expect(() => toChatCompletionsWireBody(body, new Map([[image, 'https://example.com/a.png']]))).toThrow(AiChatProtocolError)
  })
})
