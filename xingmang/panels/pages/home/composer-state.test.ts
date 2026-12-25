import { describe, expect, it } from 'vitest'
import { composerFolders, composerProviders, composerSelections, composerSkills } from '../../fixtures/home'
import { buildComposerChips, formatContextSize, resolveComposer } from './composer-state'
import type { ComposerProvider } from './types'

function providerById(id: string): ComposerProvider {
  const provider = composerProviders.find((candidate) => candidate.id === id)
  if (!provider) throw new Error(`missing provider ${id}`)
  return provider
}

describe('composer selection', () => {
  it('resolves every sample provider to a model, an effort and a permission', () => {
    for (const provider of composerProviders) {
      const selection = composerSelections[provider.id]
      if (!selection) throw new Error(`missing selection ${provider.id}`)
      const resolved = resolveComposer(provider, selection)
      expect(resolved.model?.id).toBe(selection.modelId)
      expect(resolved.effort?.id).toBe(selection.effortId)
      expect(resolved.permission?.id).toBe('ask')
    }
  })

  it('drops to the highest effort the new model supports', () => {
    const resolved = resolveComposer(providerById('codex'), { modelId: 'GPT-6-Luna', effortId: 'persistent', permissionId: 'ask', usedPercent: null })
    expect(resolved.effort?.id).toBe('max')
  })

  it('never falls back to full access when the saved permission no longer exists', () => {
    for (const provider of composerProviders) {
      const { permission } = resolveComposer(provider, { modelId: '', permissionId: 'removed-upstream', usedPercent: null })
      expect(permission?.risky).not.toBe(true)
    }
  })

  it('writes context sizes the way the official tools do', () => {
    expect([256, 272, 1000, 1500].map(formatContextSize)).toEqual(['256K', '272K', '1M', '1.5M'])
  })
})

describe('composer chips', () => {
  const nothing = { folders: composerFolders, folderId: null, attachments: [], skills: composerSkills, chosenSkillIds: [], desktopControl: 'off', planMode: false } as const

  it('shows nothing for a plain conversation', () => {
    expect(buildComposerChips(nothing)).toEqual([])
  })

  it('lists desktop control, folder, files, skills and plan mode in that order', () => {
    const chips = buildComposerChips({
      ...nothing,
      desktopControl: 'on',
      folderId: 'pottery',
      attachments: [{ id: '1', name: '照片.jpg', icon: 'image', image: true }],
      chosenSkillIds: ['web', 'uninstalled'],
      planMode: true,
    })
    expect(chips.map(({ label }) => label)).toEqual(['电脑操控', '陶艺课预约', '照片.jpg', '网页制作', '计划模式'])
    expect(new Set(chips.map(({ key }) => key)).size).toBe(chips.length)
  })
})
