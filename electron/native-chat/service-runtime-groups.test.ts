import { describe, expect, it, vi } from 'vitest'
import type { ManagedCliGroupCandidate } from '../managed-cli-groups'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createNativeChatAccountModels } from './service-runtime-groups'

const xm: UiAccountLease = { siteId: 'xm', userId: 4, sessionRevision: 6 }
const legacy: UiAccountLease = { ...xm, siteId: 'api' }

function fixture(lease = xm) {
  const state: { lease: UiAccountLease | null } = { lease: { ...lease } }
  const groups: ManagedCliGroupCandidate[] = [
    { name: 'GPT' }, { name: 'Plus' }, { name: 'Claude-MAX' }, { name: '文字' }, { name: '图像' },
  ]
  const models = new Map([
    ['GPT', ['gpt-test']],
    ['Plus', ['gpt-mapped', 'gpt-mapped', 'gpt-image-1', 'bad\nname']],
    ['Claude-MAX', ['claude-test']],
    ['文字', ['deepseek-flash', 'deepseek-v4-pro']],
  ])
  const accountService = {
    getActiveSiteId: () => lease.siteId === 'xm' ? 'solov' as const : 'solov-api' as const,
    listUsableGroups: vi.fn(async () => groups),
    listGroupModels: vi.fn(async (group: string) => models.get(group) ?? []),
    getSubscriptionSelf: vi.fn(async () => ({ activeSubscriptions: [{ status: 'active', groupName: 'Plus' }] })),
    provisionCliKey: vi.fn(),
  }
  const deps = {
    accountService,
    currentLease: () => state.lease,
    getAccountGroupHints: vi.fn(async () => ({ codex: ['Plus'] })),
  }
  return { ...createNativeChatAccountModels(deps), state, models, deps, groups, accountService }
}

describe('native chat account model discovery', () => {
  it('uses usable mapped groups, reads real offered models without credentials and refreshes the decision on send', async () => {
    const f = fixture()
    expect(await f.listAccountModels(xm, 'codex')).toEqual(['gpt-mapped'])
    expect(await f.listAccountModels(xm, 'claude')).toEqual(['claude-test'])
    expect(await f.resolveGroup({ providerId: 'codex', lease: xm, modelId: 'gpt-mapped' })).toBe('Plus')
    f.groups.splice(1, 1)
    expect(await f.resolveGroup({ providerId: 'codex', lease: xm, modelId: 'gpt-mapped' })).toBeNull()
    expect(await f.resolveGroup({ providerId: 'codex', lease: xm, modelId: 'gpt-test' })).toBe('GPT')
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(f.accountService.getSubscriptionSelf).not.toHaveBeenCalled()
  })

  it('allows DeepSeek in the actual group offering it and refuses an ambiguous charge', async () => {
    const f = fixture()
    const input = { providerId: 'dsh' as const, lease: xm, modelId: 'deepseek-flash' }
    expect(await f.listAccountModels(xm, 'dsh')).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(await f.resolveGroup(input)).toBe('文字')
    f.models.set('Plus', ['deepseek-flash'])
    expect(await f.listAccountModels(xm, 'dsh')).toEqual(['deepseek-v4-pro'])
    expect(await f.resolveGroup(input)).toBeNull()
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('offers no DeepSeek model and names no payer while DeepSeek is switched off, and leaves the others alone', async () => {
    const f = fixture()
    let off = true
    const models = createNativeChatAccountModels({ ...f.deps, isDeepSeekOff: async () => off })
    expect(await models.listAccountModels(xm, 'dsh')).toEqual([])
    expect(await models.resolveGroup({ providerId: 'dsh', lease: xm, modelId: 'deepseek-flash' })).toBeNull()
    expect(f.accountService.listUsableGroups).not.toHaveBeenCalled()
    expect(await models.listAccountModels(xm, 'claude')).toEqual(['claude-test'])
    off = false
    expect(await models.listAccountModels(xm, 'dsh')).toContain('deepseek-flash')
  })

  it('counts both Flash names once per group without guessing between two payers', async () => {
    const f = fixture()
    const oldId = 'deepseek-v4-flash'
    const id = 'deepseek-flash'
    const lookup = (modelId: string) => f.resolveGroup({ providerId: 'dsh', lease: xm, modelId })
    f.models.set('文字', ['deepseek-v4-pro', oldId, oldId, 'deepseek-v4-flash-other'])
    expect(await f.listAccountModels(xm, 'dsh')).toEqual([oldId, 'deepseek-v4-pro'])
    expect(await lookup(oldId)).toBe('文字')
    f.models.set('文字', [oldId, id])
    expect(await f.listAccountModels(xm, 'dsh')).toEqual([id])
    f.models.set('文字', [oldId])
    f.models.set('Plus', [id])
    expect(await f.listAccountModels(xm, 'dsh')).toEqual([])
    expect(await lookup(id)).toBeNull()
    expect(await lookup(oldId)).toBeNull()
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('uses the subscribed group and its own Flash spelling across aliases', async () => {
    const f = fixture(legacy)
    const modelId = 'deepseek-v4-flash'
    f.models.set('Plus', [modelId])
    expect(await f.listAccountModels(legacy, 'dsh')).toEqual([modelId, 'deepseek-v4-pro'])
    expect(await f.resolveGroup({ lease: legacy, providerId: 'dsh', modelId })).toBe('Plus')
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('requires exactly one payer for unbound history even with one active subscription across two Flash aliases', async () => {
    const f = fixture(legacy)
    const modelId = 'deepseek-v4-flash'
    const request = { lease: legacy, providerId: 'dsh' as const, modelId, requireSingleDeepSeekGroup: true }
    f.models.set('Plus', [modelId])
    expect(await f.resolveGroup(request)).toBeNull()
    f.models.set('文字', ['deepseek-v4-pro'])
    expect(await f.resolveGroup(request)).toBe('Plus')
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('does not guess the default group if the recognized group is missing', async () => {
    const f = fixture()
    f.groups.splice(0, f.groups.length, { name: 'default' })
    f.models.set('default', ['gpt-test'])
    expect(await f.listAccountModels(xm, 'codex')).toEqual([])
    expect(f.accountService.listGroupModels).not.toHaveBeenCalled()
  })

  it('never provisions a key to discover models on the legacy backend', async () => {
    const f = fixture(legacy)
    const source = createNativeChatAccountModels({
      ...f.deps, accountService: { ...f.accountService, listGroupModels: undefined },
    })
    expect(await source.listAccountModels(legacy, 'codex')).toEqual([])
    expect(await source.resolveGroup({ lease: legacy, providerId: 'claude', modelId: 'claude-test' })).toBeNull()
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
    expect(f.accountService.listUsableGroups).not.toHaveBeenCalled()
  })

  it('never interprets a malformed model response as a matching DeepSeek offer', async () => {
    const f = fixture()
    f.groups.splice(1)
    f.accountService.listGroupModels.mockImplementation(async () => JSON.parse('"deepseek-flash"'))
    await expect(f.resolveGroup({ lease: xm, providerId: 'dsh', modelId: 'deepseek-flash' }))
      .rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_FAILED' })
    expect(f.accountService.provisionCliKey).not.toHaveBeenCalled()
  })

  it('discards invalidated lease objects and sanitizes active site reader errors', async () => {
    const f = fixture()
    const mutable = { ...xm }
    f.state.lease = mutable
    f.accountService.listGroupModels.mockImplementationOnce(async () => {
      mutable.sessionRevision++
      return ['claude-test']
    })
    await expect(f.listAccountModels(mutable, 'claude')).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
    f.accountService.getActiveSiteId = () => { throw new Error('private backend details') }
    await expect(f.listAccountModels(mutable, 'claude')).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
  })

  it('honors subscription routing when read-only group models are available in the legacy realm', async () => {
    const f = fixture(legacy)
    f.accountService.listUsableGroups.mockResolvedValue([
      { name: 'Codex_pro', platform: 'openai' }, { name: 'Plus', platform: 'openai' },
    ])
    expect(await f.listAccountModels(legacy, 'codex')).toEqual(['gpt-mapped'])
    expect(f.accountService.getSubscriptionSelf).toHaveBeenCalledTimes(1)
    expect(f.deps.getAccountGroupHints).not.toHaveBeenCalled()
  })

  it('rejects a different backend and discards late group and model reads after an ABA login', async () => {
    const f = fixture()
    f.state.lease = legacy
    await expect(f.listAccountModels(legacy, 'codex')).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
    expect(f.accountService.listUsableGroups).not.toHaveBeenCalled()
    f.state.lease = xm
    f.accountService.listUsableGroups.mockImplementationOnce(async () => {
      f.state.lease = { ...xm, sessionRevision: 7 }
      return f.groups
    })
    await expect(f.listAccountModels(xm, 'codex')).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
    expect(f.accountService.listGroupModels).not.toHaveBeenCalled()
    f.state.lease = xm
    f.accountService.listGroupModels.mockImplementationOnce(async () => {
      f.state.lease = { ...xm, sessionRevision: 8 }
      throw new Error('private data')
    })
    await expect(f.listAccountModels(xm, 'claude')).rejects.toMatchObject({ code: 'ACCOUNT_SWITCHED' })
  })
})
