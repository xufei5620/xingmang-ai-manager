import { describe, expect, it } from 'vitest'
import { composerFolders, composerProviders, composerSelections, composerSkills } from '../../fixtures/home'
import { buildComposerChips, findSendBlock, formatContextSize, resolveComposer, settleSelection } from './composer-state'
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

  it('falls back to the default effort of the new model, never to its slowest and dearest one', () => {
    const settled = settleSelection(providerById('codex'), { modelId: 'GPT-6-Luna', effortId: 'persistent', permissionId: 'ask', usedPercent: null })
    expect(settled.effortId).toBe('medium')
  })

  it('leaves the effort unchosen when the tool reports no default', () => {
    const codex = providerById('codex')
    const silent = { ...codex, models: codex.models.map((model) => ({ ...model, defaultEffortId: undefined })) }
    const settled = settleSelection(silent, { modelId: 'GPT-6-Luna', effortId: 'persistent', permissionId: 'ask', usedPercent: null })
    expect(settled.effortId).toBeUndefined()
    expect(findSendBlock(silent, settled, [])).toBeUndefined()
  })

  it('only takes a model the tool marks as its default when the saved one is gone', () => {
    const claude = providerById('claude-code')
    const gone = { modelId: 'removed-upstream', permissionId: 'ask', usedPercent: null }
    expect(settleSelection(claude, gone).modelId).toBe('Opus 5.6')
    const unmarked = { ...claude, models: claude.models.map((model) => ({ ...model, isDefault: false })) }
    const settled = settleSelection(unmarked, gone)
    expect(settled.modelId).toBeUndefined()
    expect(findSendBlock(unmarked, settled, [])).toBe('请选择模型后再发送')
  })

  it.each([
    ['deepseek-flash', 'deepseek-v4-flash'],
    ['deepseek-v4-flash', 'deepseek-flash'],
  ])('keeps %s on Flash under the name currently offered by DeepSeek', (saved, offered) => {
    const provider = { ...providerById('deepseek'), id: 'dsh', models: [
      { id: 'deepseek-v4-pro', name: 'Pro', isDefault: true, acceptsImages: false },
      { id: offered, name: 'Flash', acceptsImages: true },
    ] }
    const settled = settleSelection(provider, { modelId: saved, permissionId: 'ask', usedPercent: null })
    expect(resolveComposer(provider, settled).model?.id).toBe(offered)
    expect(findSendBlock(provider, settled, [])).toBeUndefined()
  })

  it.each([
    ['deepseek-flash', 'deepseek-v4-pro'],
    ['deepseek-v4-flash', 'deepseek-v4-pro'],
    ['deepseek-v4-pro', 'deepseek-flash'],
    ['deepseek-v4-flash-vision-exp', 'deepseek-flash'],
  ])('keeps an unavailable DeepSeek selection %s blocked across repeated menu refreshes', (saved, offered) => {
    const provider = { ...providerById('deepseek'), id: 'dsh', models: [
      { id: offered, name: offered, isDefault: true, acceptsImages: false },
    ] }
    const fresh = { permissionId: 'ask', usedPercent: null }
    expect(settleSelection(provider, fresh).modelId).toBe(offered)
    const gone = settleSelection(provider, { ...fresh, modelId: saved })
    const again = settleSelection(provider, gone)
    expect(resolveComposer(provider, again).model).toBeUndefined()
    expect(findSendBlock(provider, again, [])).toContain('选择模型')
    expect(findSendBlock(provider, settleSelection(provider, { ...again, modelId: offered }), [])).toBeUndefined()
  })

  it('falls back to asking every time wherever that mode sits in the list, and to nothing without it', () => {
    for (const provider of composerProviders) {
      const gone = { ...composerSelections[provider.id], permissionId: 'removed-upstream', usedPercent: null }
      const riskiestFirst = { ...provider, permissions: [...provider.permissions].reverse() }
      expect(settleSelection(riskiestFirst, gone).permissionId).toBe('ask')

      const withoutAsk = { ...provider, permissions: provider.permissions.filter(({ id }) => id !== 'ask') }
      const settled = settleSelection(withoutAsk, gone)
      expect(settled.permissionId).toBeUndefined()
      expect(findSendBlock(withoutAsk, settled, [])).toBe('请选择权限后再发送')
    }
  })

  it('cannot send while the permission options could not be read', () => {
    const unread = { ...providerById('codex'), permissions: [] }
    const settled = settleSelection(unread, { modelId: 'GPT-6-Luna', permissionId: 'ask', usedPercent: null })
    expect(findSendBlock(unread, settled, [])).toContain('暂时无法发送')
  })

  it('keeps what the customer chose while the options are still being read', () => {
    const codex = providerById('codex')
    const chosen = { modelId: 'GPT-6.3-Astra', effortId: 'persistent', permissionId: 'full-access', usedPercent: null }
    const reading = { ...codex, models: [], effortsByModel: {}, permissions: [] }
    const waiting = settleSelection(reading, chosen)
    expect(waiting).toMatchObject(chosen)
    expect(findSendBlock(reading, waiting, [])).toBeDefined()
    expect(settleSelection(codex, waiting)).toMatchObject(chosen)

    const onlyPermissionsMissing = settleSelection({ ...codex, permissions: [] }, { ...chosen, modelId: 'removed-upstream' })
    expect(onlyPermissionsMissing).toMatchObject({ modelId: 'GPT-6.2-Sol', permissionId: 'full-access' })
  })

  it('shows nothing for a value that is not in the list instead of showing another one', () => {
    const resolved = resolveComposer(providerById('codex'), { modelId: 'GPT-6-Luna', effortId: 'persistent', permissionId: 'removed-upstream', usedPercent: null })
    expect([resolved.effort, resolved.permission]).toEqual([undefined, undefined])
    expect(resolveComposer(providerById('codex'), { modelId: 'removed-upstream', usedPercent: null }).model).toBeUndefined()
  })

  it('shows after settling exactly what is stored', () => {
    for (const provider of composerProviders) {
      const settled = settleSelection(provider, { modelId: 'x', effortId: 'x', permissionId: 'x', fast: true, planMode: true, extraEffort: true, usedPercent: null })
      const shown = resolveComposer(provider, settled)
      expect([shown.model?.id, shown.effort?.id, shown.permission?.id]).toEqual([settled.modelId, settled.effortId, settled.permissionId])
      expect([settled.fast, settled.planMode, settled.extraEffort]).toEqual([Boolean(provider.fastMode), Boolean(provider.planModeLabel), Boolean(provider.extraEffort)])
      expect(settleSelection(provider, settled)).toEqual(settled)
    }
  })

  it('does not send images to a model that cannot read them', () => {
    const deepseek = providerById('deepseek')
    const textOnly = settleSelection(deepseek, { modelId: 'DeepSeek V4 Pro', permissionId: 'ask', usedPercent: null })
    expect(findSendBlock(deepseek, textOnly, [{ id: '1', name: '照片.jpg', icon: 'image', image: true }])).toContain('不支持图片')
    expect(findSendBlock(deepseek, textOnly, [{ id: '2', name: '说明.docx', icon: 'file-text' }])).toBeUndefined()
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
