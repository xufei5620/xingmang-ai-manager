import { describe, expect, it } from 'vitest'
import {
  classifyImageModelFamily,
  GEMINI_IMAGE_MODEL_PATTERN,
  imageModelAliasOrder,
  imageModelAliasRank,
  imageModelDisplayName,
  isLegacyGeminiImageModel,
  resolveImageModelFlags,
  supportsImageModelEdits,
  supportsImageModelMask,
} from './ai-image-model-catalog'
import { canvasImageEditMaskModelSupported } from './canvas-image-mask'
import { GEMINI_IMAGE_MODEL_PATTERN as IMAGE_SKILL_GEMINI_PATTERN } from './xingmang-ai-skill'

describe('ai-image-model-catalog', () => {
  it('separates reference-image edit support from local mask repaint support (G22)', () => {
    expect(resolveImageModelFlags('gpt-image-2')).toEqual({
      family: 'gpt-image', supportsEdits: true, supportsMask: true, editTransport: 'images-edits',
    })
    expect(resolveImageModelFlags('gpt-image-2-2026-04-21')).toEqual({
      family: 'gpt-image', supportsEdits: true, supportsMask: true, editTransport: 'images-edits',
    })
    for (const model of ['gpt-image-2.5-flare', 'gpt-image-2.6-flare', 'gpt-image-2.5-sunburst', 'gpt-image-3']) {
      expect(resolveImageModelFlags(model), model).toEqual({
        family: 'gpt-image', supportsEdits: true, supportsMask: false, editTransport: 'images-edits',
      })
    }
    for (const model of [
      'gemini-3.1-flash-image', 'gemini-3-pro-image', 'gemini-2.5-flash-image',
      'nano-banana', 'nano-banana-2', 'nano-banana-2.1', 'nano-banana-3', 'nano-banana-pro', 'gemini-nano-banana-3',
    ]) {
      expect(resolveImageModelFlags(model), model).toEqual({
        family: 'gemini-image', supportsEdits: true, supportsMask: false, editTransport: 'chat-completions',
      })
    }
    for (const model of ['grok-imagine-image', 'grok-imagine-image-2.0', 'grok-imagine-image-quality']) {
      expect(resolveImageModelFlags(model), model).toEqual({
        family: 'grok-image', supportsEdits: true, supportsMask: false, editTransport: 'images-edits',
      })
    }
    expect(resolveImageModelFlags('jimeng_high_aes_general_v21_L')).toEqual({
      family: 'jimeng', supportsEdits: false, supportsMask: false, editTransport: 'none',
    })
    expect(resolveImageModelFlags('dall-e-3')).toEqual({
      family: 'images-api', supportsEdits: false, supportsMask: false, editTransport: 'none',
    })
    expect(resolveImageModelFlags('gpt-4o')).toBeNull()
    expect(supportsImageModelEdits('qwen-image-edit')).toBe(false)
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
