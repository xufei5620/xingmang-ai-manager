import { describe, expect, it } from 'vitest'
import { blockTexts, chargeLabel, ratiosFor, settleGeneration, sizeLabel, spendTitle, unavailableReason } from './generation-options'
import { editToolAvailable, nodeKindAvailable, sectionAvailable } from './features'
import type { CanvasFeatures, GenerationProvider, GenerationSelection } from './types'
import { acceptSubmit } from '../../ui/use-submit-once'

const providers: ReadonlyArray<GenerationProvider> = [
  { id: 'one', name: 'One', logo: 'openai', models: [{ id: 'fast', name: 'Fast', resolutions: ['1K'], tasks: ['image'] }, { id: 'mask', name: 'Mask', resolutions: ['1K', '2K'], tasks: ['image', 'edit', 'mask'] }] },
  { id: 'two', name: 'Two', logo: 'jimeng', automaticRatio: true, models: [{ id: 'auto', name: 'Auto', resolutions: [], tasks: ['image'] }] },
]
const selection: GenerationSelection = { providerId: 'one', modelIds: { one: 'fast' }, resolution: '4K', ratio: '1:1', amount: 4 }

describe('generation options', () => {
  it('switches to a model that can do the job and to a resolution it has', () => {
    expect(settleGeneration(providers, 'mask', selection)).toMatchObject({ modelIds: { one: 'mask' }, resolution: '1K' })
    expect(settleGeneration(providers, 'image', { ...selection, providerId: 'two' })).toMatchObject({ modelIds: { two: 'auto' }, resolution: undefined })
    expect(settleGeneration([], 'image', selection)).toBe(selection)
  })

  it('hides the ratio when the provider decides it', () => {
    expect(ratiosFor('image', providers[1])).toBeNull()
    expect(sizeLabel('image', providers[1], selection)).toBe('4 张')
    expect(sizeLabel('image', providers[0], selection)).toBe('1:1 · 4 张')
    expect(unavailableReason('mask', ['image'])).toBe('不支持局部重绘')
  })

  it('only says nothing was charged when the main program is sure', () => {
    expect(chargeLabel('not-charged')).toBe('未扣费')
    expect(chargeLabel('unknown')).toContain('可能已扣费')
    expect(chargeLabel('charged')).toBe('已扣费')
    expect(chargeLabel('refunded')).toBe('已退款，实际扣费为零')
    expect(spendTitle('生成 4 张图片')).toBe('生成 4 张图片，按用量扣费')
    expect(blockTexts['insufficient-balance'].action).toBe('充值')
    expect(blockTexts.offline.action).toBeUndefined()
  })
})

describe('paid buttons', () => {
  it('counts a burst of clicks once and waits for a pause', () => {
    let last = -Infinity
    const accepted = [0, 90, 200, 1100, 2000, 3200].filter((now) => {
      const ok = acceptSubmit(last, now)
      last = now
      return ok
    })
    expect(accepted).toEqual([0, 3200])
  })
})

describe('unfinished features', () => {
  const nothing: CanvasFeatures = { image: false, video: false, kit: false, upscale: false, cutout: false, prompts: false, templates: false, assistant: false }

  it('hides every entry whose feature is missing', () => {
    expect((['all', 'board', 'image', 'edit', 'kit', 'video', 'upscale', 'assets', 'prompts', 'templates'] as const).filter((section) => sectionAvailable(section, nothing))).toEqual(['all', 'board', 'edit', 'assets'])
    expect((['image', 'text', 'video', 'audio', 'group'] as const).filter((kind) => nodeKindAvailable(kind, nothing))).toEqual(['image', 'text', 'group'])
    expect((['mask', 'background', 'cutout', 'extend', 'crop', 'angle'] as const).filter((tool) => editToolAvailable(tool, nothing))).toEqual(['crop'])
  })
})
