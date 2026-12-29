import { describe, expect, it } from 'vitest'
import { buildImageGenerationRequest, resolveAiModelCapability } from './ai-chat-protocol'
import {
  classifyImageModelFamily,
  GEMINI_IMAGE_MODEL_PATTERN,
  imageModelAliasOrder,
  imageModelAliasRank,
  imageModelDisplayName,
  isLegacyGeminiImageModel,
  supportsImageModelEdits,
  supportsImageModelMask,
} from './ai-image-model-catalog'
import { canvasImageEditMaskModelSupported } from './canvas-image-mask'
import { GEMINI_IMAGE_MODEL_PATTERN as IMAGE_SKILL_GEMINI_PATTERN } from './xingmang-ai-skill'

describe('ai-image-model-catalog', () => {
  it('separates reference-image edit support from local mask repaint support (G22)', () => {
    const cases = [
      {
        models: ['gpt-image-2', 'gpt-image-2-2026-04-21'],
        provider: 'gpt-image', supportsEdits: true, supportsMask: true,
      },
      {
        models: ['gpt-image-2.5-flare', 'gpt-image-2.6-flare', 'gpt-image-2.5-sunburst', 'gpt-image-3'],
        provider: 'gpt-image', supportsEdits: true, supportsMask: false,
      },
      {
        models: [
          'gemini-3.1-flash-image', 'gemini-3-pro-image', 'gemini-2.5-flash-image',
          'nano-banana', 'nano-banana-2', 'nano-banana-2.1', 'nano-banana-3', 'nano-banana-pro', 'gemini-nano-banana-3',
        ],
        provider: 'gemini-image', supportsEdits: true, supportsMask: false,
      },
      {
        models: ['grok-imagine-image', 'grok-imagine-image-2.0', 'grok-imagine-image-quality'],
        provider: 'grok-image', supportsEdits: true, supportsMask: false,
      },
      { models: ['jimeng_high_aes_general_v21_L'], provider: 'jimeng', supportsEdits: false, supportsMask: false },
      { models: ['dall-e-3'], provider: 'images-api', supportsEdits: false, supportsMask: false },
    ]
    for (const { models, ...expected } of cases) {
      for (const model of models) {
        expect(classifyImageModelFamily(model), model).toBe(expected.provider)
        expect(supportsImageModelEdits(model), model).toBe(expected.supportsEdits)
        expect(resolveAiModelCapability(model), model).toMatchObject({ kind: 'image', ...expected })
        if (!expected.supportsEdits) continue
        // ai-image-service 依据请求体是否含有 messages 选择参考图编辑接口。
        const request = buildImageGenerationRequest({ model, prompt: '改图' })
        expect('messages' in request, model).toBe(expected.provider === 'gemini-image')
      }
    }
    for (const model of ['gpt-4o', 'qwen-image-edit']) {
      expect(classifyImageModelFamily(model), model).toBeNull()
      expect(supportsImageModelEdits(model), model).toBe(false)
      expect(resolveAiModelCapability(model), model).toMatchObject({ kind: 'chat' })
    }
    expect(supportsImageModelMask('gpt-image-2.5-flare')).toBe(false)
  })

  it('stays in sync with canvas-image-mask and xingmang-ai-skill rules', () => {
    expect(GEMINI_IMAGE_MODEL_PATTERN.source).toBe(IMAGE_SKILL_GEMINI_PATTERN.source)
    for (const model of [
      'gpt-image-2', 'gpt-image-2-2026-04-21', 'gpt-image-2.5-flare', 'gpt-image-1',
      'gemini-3.1-flash-image', 'nano-banana-pro', 'grok-imagine-image', 'jimeng_high_aes_general_v21_L', '',
    ]) {
      expect(supportsImageModelMask(model), model).toBe(canvasImageEditMaskModelSupported(model))
    }
    expect(isLegacyGeminiImageModel('nano-banana')).toBe(true)
    expect(isLegacyGeminiImageModel('gemini-2.5-flash-image')).toBe(true)
    expect(isLegacyGeminiImageModel('nano-banana-3')).toBe(false)
    expect(classifyImageModelFamily('seedream-4.5')).toBe('images-api')
    expect(classifyImageModelFamily('flux-1-edit')).toBeNull()
  })

  it('normalizes Nano Banana display aliases, ranks, and menu ordering consistently', () => {
    expect(imageModelDisplayName('gemini-nano-banana-3')).toBe('Nano Banana 3')
    expect(imageModelDisplayName('nano-banana-3')).toBe('Nano Banana 3')
    expect(imageModelDisplayName('gemini-3.1-flash-image-preview')).toBe('Nano Banana 2')
    expect(imageModelDisplayName('nano-banana-pro')).toBe('Nano Banana Pro')
    expect(imageModelDisplayName('gemini-2.5-flash-image')).toBe('Nano Banana')
    expect(imageModelDisplayName('gpt-image-2')).toBe('gpt-image-2')
    expect(imageModelDisplayName('nano-banana-pro-2k')).toBe('nano-banana-pro-2k')

    expect(imageModelAliasRank('nano-banana-pro')).toBe(0)
    expect(imageModelAliasRank('gemini-3-pro-image')).toBe(1)
    expect(imageModelAliasRank('gemini-3-pro-image-preview')).toBe(2)

    expect(imageModelAliasOrder('nano-banana-3')).toBeLessThan(imageModelAliasOrder('nano-banana-2.1'))
    expect(imageModelAliasOrder('nano-banana-2.1')).toBeLessThan(imageModelAliasOrder('nano-banana-2-lite'))
    expect(imageModelAliasOrder('nano-banana-2-lite')).toBeLessThan(imageModelAliasOrder('nano-banana-2'))
    expect(imageModelAliasOrder('nano-banana-2')).toBeLessThan(imageModelAliasOrder('nano-banana-pro'))
    expect(imageModelAliasOrder('nano-banana-pro')).toBeLessThan(imageModelAliasOrder('nano-banana'))
    expect(imageModelAliasOrder('gpt-image-2')).toBe(-1)
  })
})
