import { describe, expect, it } from 'vitest'
import {
  claudeDesktopModelCandidates, claudeDesktopStartupCheckModel, claudeDesktopTopUpCandidates, probeClaudeDesktopModels, resolveClaudeDesktopModels,
} from './claude-desktop-models'

describe('claudeDesktopModelCandidates', () => {
  it('offers the other Claude models newest first and leaves out the picked one, other vendors and unsafe names', () => {
    expect(claudeDesktopModelCandidates([
      'claude-haiku-4-5',
      'gpt-6-astra',
      'claude-opus-5-5',
      'claude-sonnet-4-6',
      'claude-opus-5-5',
      'claude sonnet "4"',
      'claude-sonnet-5-5',
      'grok-4.7',
    ], 'claude-sonnet-4-6')).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-4-5'])
  })

  // 2026-12-14 星芒账号 Claude 分组列着的 16 个（xm /api/pricing）。原来试满 7 个，连保存后的自检一次 9 条扣钱的对话。
  it('tries only the newest model of each family, so the account group of sixteen costs three tries', () => {
    const group = [
      'claude-haiku-5-5', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-haiku-4-5',
      'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-fable-5', 'claude-opus-4-6', 'claude-opus-4-8',
      'claude-opus-4-7', 'claude-sonnet-5', 'claude-opus-4-5-20251101',
    ]
    expect(claudeDesktopModelCandidates(group, 'claude-opus-5-5')).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'])
  })

  it('still offers the newest of the picked family when the picked one is an older version', () => {
    expect(claudeDesktopModelCandidates(['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5'], 'claude-opus-5'))
      .toEqual(['claude-opus-5-5', 'claude-sonnet-5'])
  })

  it('counts a dated snapshot as the same family as the plain name', () => {
    expect(claudeDesktopModelCandidates(['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5', 'claude-opus-5-5'], 'claude-opus-5-5'))
      .toEqual(['claude-sonnet-4-5-20250929'])
  })

  it('keeps at most seven others so the menu holds eight models with the picked one', () => {
    const models = ['claude-opus-5-5', ...Array.from({ length: 10 }, (_value, index) => `claude-tier${index}-4-${index}`)]
    const candidates = claudeDesktopModelCandidates(models, 'claude-opus-5-5')
    expect(candidates).toEqual(['claude-tier9-4-9', 'claude-tier8-4-8', 'claude-tier7-4-7', 'claude-tier6-4-6', 'claude-tier5-4-5', 'claude-tier4-4-4', 'claude-tier3-4-3'])
  })

  it('has nothing to try when the account lists no other Claude model', () => {
    expect(claudeDesktopModelCandidates(['claude-opus-5-5', 'gpt-6-astra'], 'claude-opus-5-5')).toEqual([])
    expect(claudeDesktopModelCandidates([], 'claude-opus-5-5')).toEqual([])
  })
})

describe('claudeDesktopStartupCheckModel', () => {
  it('picks a Haiku model before Sonnet and Opus, whatever the list order', () => {
    expect(claudeDesktopStartupCheckModel(['claude-opus-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5'])).toBe('claude-haiku-4-5')
    expect(claudeDesktopStartupCheckModel(['claude-opus-5-5', 'claude-sonnet-4-6'])).toBe('claude-sonnet-4-6')
    expect(claudeDesktopStartupCheckModel(['claude-fable-5', 'claude-opus-5-5'])).toBe('claude-opus-5-5')
  })

  it('takes the shortest name in a tier, the earlier one on a tie, and fine-tuned models only when nothing else is left', () => {
    expect(claudeDesktopStartupCheckModel(['claude-haiku-4-5-20251001', 'claude-haiku-4-5'])).toBe('claude-haiku-4-5')
    expect(claudeDesktopStartupCheckModel(['claude-haiku-4-6', 'claude-haiku-4-5'])).toBe('claude-haiku-4-6')
    expect(claudeDesktopStartupCheckModel(['ft:claude-haiku:ft-1', 'claude-haiku-4-5-20251001'])).toBe('claude-haiku-4-5-20251001')
    expect(claudeDesktopStartupCheckModel(['ft:claude-haiku:ft-1'])).toBe('ft:claude-haiku:ft-1')
  })

  it('falls back to the first model when no tier matches and to null for an empty list', () => {
    expect(claudeDesktopStartupCheckModel(['claude-fable-5', 'claude-mythos-1'])).toBe('claude-fable-5')
    expect(claudeDesktopStartupCheckModel([])).toBeNull()
  })
})

describe('resolveClaudeDesktopModels', () => {
  it('puts the picked model first and keeps only the others that answer', async () => {
    const tried: string[] = []
    const selection = await resolveClaudeDesktopModels('claude-sonnet-4-6', ['claude-haiku-4-5', 'claude-opus-5-5', 'claude-fable-5', 'claude-sonnet-4-6'], async (model) => {
      tried.push(model)
      if (model === 'claude-opus-5-5') throw new Error('network down')
      return model !== 'claude-fable-5'
    })
    expect(selection).toEqual({ models: ['claude-sonnet-4-6', 'claude-haiku-4-5'], rejected: ['claude-opus-5-5', 'claude-fable-5'] })
    expect(tried.sort()).toEqual(['claude-fable-5', 'claude-haiku-4-5', 'claude-opus-5-5'])
  })

  it('writes only the picked model without trying anything when there is nothing else', async () => {
    const tried: string[] = []
    const selection = await resolveClaudeDesktopModels('claude-opus-5-5', ['claude-opus-5-5', 'gpt-6-astra'], async (model) => {
      tried.push(model)
      return true
    })
    expect(selection).toEqual({ models: ['claude-opus-5-5'], rejected: [] })
    expect(tried).toEqual([])
  })

  it('tries at most three models at a time', async () => {
    let inFlight = 0
    let peak = 0
    const models = ['claude-opus-5-5', ...Array.from({ length: 7 }, (_value, index) => `claude-tier${index}-4-${index}`)]
    const selection = await resolveClaudeDesktopModels('claude-opus-5-5', models, async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight -= 1
      return true
    })
    expect(peak).toBe(3)
    expect(selection.models).toHaveLength(8)
  })
})

describe('probeClaudeDesktopModels', () => {
  it('splits the models into the ones that answer and the rest, keeping their order', async () => {
    const result = await probeClaudeDesktopModels(['claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-5'], async (model) => {
      if (model === 'claude-haiku-5') throw new Error('timeout')
      return model === 'claude-opus-5-5'
    })
    expect(result).toEqual({ passed: ['claude-opus-5-5'], rejected: ['claude-sonnet-5', 'claude-haiku-5'] })
  })
})

describe('claudeDesktopTopUpCandidates', () => {
  const offered = ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5', 'gpt-6-astra']

  it('without a record offers what a save today would try, minus what the menu already has', () => {
    expect(claudeDesktopTopUpCandidates(['claude-opus-5'], offered, null)).toEqual(['claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-5'])
    expect(claudeDesktopTopUpCandidates(['claude-opus-5', 'claude-sonnet-5'], offered, null)).toEqual(['claude-opus-5-5', 'claude-haiku-5'])
  })

  it('with a record offers only the models the key did not list last time', () => {
    expect(claudeDesktopTopUpCandidates(['claude-opus-5'], offered, ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5'])).toEqual(['claude-opus-5-5'])
    expect(claudeDesktopTopUpCandidates(['claude-opus-5'], offered, ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5'])).toEqual([])
  })

  it('never offers the default again and leaves models outside the newest picks alone', () => {
    const many = ['claude-opus-5-5', 'claude-opus-5', ...Array.from({ length: 9 }, (_value, index) => `claude-sonnet-4-${index}`)]
    expect(claudeDesktopTopUpCandidates(['claude-opus-5-5'], many, null)).toEqual(['claude-sonnet-4-8'])
  })

  it('tries nothing for a menu left to Claude Desktop or a menu that is already full', () => {
    expect(claudeDesktopTopUpCandidates([], offered, null)).toEqual([])
    const full = Array.from({ length: 12 }, (_value, index) => `claude-sonnet-4-${index}`)
    expect(claudeDesktopTopUpCandidates(full, offered, null)).toEqual([])
    expect(claudeDesktopTopUpCandidates(full.slice(0, 11), offered, null)).toEqual(['claude-opus-5-5', 'claude-sonnet-5', 'claude-haiku-5'])
  })
})
