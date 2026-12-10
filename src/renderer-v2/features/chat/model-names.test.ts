import { describe, expect, it } from 'vitest'
import { chatModelDisplayName, preferredChatModelEntry, uniqueChatModelEntries } from './model-names'

const imageGroup = (group: string) => group === '图片模型'

describe('chat model display names', () => {
  it('names Google image models after Google\'s Nano Banana line and leaves every other model alone', () => {
    expect([
      'gemini-nano-banana-3', 'nano-banana-3', 'gemini-nano-banana-2.1', 'nano-banana-2.1',
      'gemini-3.1-flash-lite-image', 'gemini-3.1-flash-lite-image-preview', 'nano-banana-2-lite',
      'gemini-3.1-flash-image', 'gemini-3.1-flash-image-preview', 'nano-banana-2',
      'gemini-3-pro-image', 'gemini-3-pro-image-preview', 'nano-banana-pro', 'NANO-BANANA-PRO',
      'gemini-2.5-flash-image', 'gemini-2.5-flash-image-preview', 'nano-banana',
    ].map(chatModelDisplayName)).toEqual([
      'Nano Banana 3', 'Nano Banana 3', 'Nano Banana 2.1', 'Nano Banana 2.1',
      'Nano Banana 2 Lite', 'Nano Banana 2 Lite', 'Nano Banana 2 Lite',
      'Nano Banana 2', 'Nano Banana 2', 'Nano Banana 2',
      'Nano Banana Pro', 'Nano Banana Pro', 'Nano Banana Pro', 'Nano Banana Pro',
      'Nano Banana', 'Nano Banana', 'Nano Banana',
    ])
    // Chat models, other vendors and variants nobody named keep their own name rather than a guess.
    for (const model of ['gemini-3.5-pro', 'gemini-2.5-flash', 'gpt-image-2.6-flare', 'grok-imagine-image', 'gemini-3-pro-image-4k', 'nano-banana-pro-2k', 'proxy-nano-banana-2', 'gemini-2.0-flash-exp-image-generation']) {
      expect(chatModelDisplayName(model), model).toBe(model)
    }
  })

  it('keeps one row per name and prefers what the image group carries', () => {
    // yoyo 2026-12-10: with both groups on the account, Nano Banana Pro goes out as nano-banana-pro on the image group.
    const catalog = [
      { model: 'gpt-image-2', groups: ['GPT', '图片模型'] },
      { model: 'gemini-3-pro-image', groups: ['Gemini'] },
      { model: 'gemini-3-pro-image-preview', groups: ['Gemini'] },
      { model: 'gemini-3.1-flash-image', groups: ['Gemini', '图片模型'] },
      { model: 'nano-banana-pro', groups: ['图片模型'] },
      { model: 'gemini-nano-banana-3', groups: ['Gemini'] },
      { model: 'nano-banana-3', groups: ['图片模型'] },
    ]
    // Nano Banana rows follow Google's line, newest first, in the slots they took; other rows keep their place.
    expect(uniqueChatModelEntries(catalog, imageGroup).map((entry) => entry.model)).toEqual(['gpt-image-2', 'nano-banana-3', 'gemini-3.1-flash-image', 'nano-banana-pro'])
    expect(preferredChatModelEntry(catalog, catalog[1], imageGroup)).toBe(catalog[4])
    expect(preferredChatModelEntry(catalog, catalog[5], imageGroup)).toBe(catalog[6])
    // Names nobody renamed have no twins.
    expect(preferredChatModelEntry(catalog, catalog[0], imageGroup)).toBe(catalog[0])
  })

  it('orders the Nano Banana rows by Google\'s line whatever order the groups list them in', () => {
    const catalog = ['gemini-2.5-flash-image', 'other-gemini-image-x', 'nano-banana-pro', 'gemini-3.1-flash-image', 'nano-banana-2.1', 'nano-banana-3'].map((model) => ({ model, groups: ['图片模型'] }))
    expect(uniqueChatModelEntries(catalog, imageGroup).map((entry) => entry.model)).toEqual(['nano-banana-3', 'other-gemini-image-x', 'nano-banana-2.1', 'gemini-3.1-flash-image', 'nano-banana-pro', 'gemini-2.5-flash-image'])
  })

  it('falls back to the official model, then the preview, when no image group carries the name', () => {
    const catalog = [{ model: 'gemini-3-pro-image-preview', groups: ['Gemini'] }, { model: 'gemini-3-pro-image', groups: ['Gemini'] }]
    expect(uniqueChatModelEntries(catalog, imageGroup)).toEqual([catalog[1]])
    expect(uniqueChatModelEntries([catalog[0]], imageGroup)).toEqual([catalog[0]])
    // The chat menu passes no image group: the same order still applies.
    expect(uniqueChatModelEntries(catalog, () => false)).toEqual([catalog[1]])
  })

  it('prefers the image group\'s nano-banana name over an official name the image group also lists', () => {
    const catalog = [{ model: 'gemini-3-pro-image', groups: ['图片模型'] }, { model: 'nano-banana-pro', groups: ['图片模型'] }]
    expect(uniqueChatModelEntries(catalog, imageGroup)).toEqual([catalog[1]])
  })
})
