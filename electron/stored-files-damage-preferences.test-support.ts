import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { createAvatarStore } from './adapters/account-avatar'
import { createBillingPaymentStore } from './adapters/billing-payment-store'
import { createBillingPayments, type PaymentDraft } from './adapters/billing-payments'
import { createBillingScope } from './adapters/billing-scope'
import { createInvoiceAdapter } from './adapters/invoice'
import { createInvoiceDefaultsStore } from './adapters/invoice-defaults-store'
import { createFakeChat } from './code-workbench/fake-chat.test-support'
import { createCodeWorkbench } from './code-workbench/service'
import { createCodeWorkbenchStore } from './code-workbench/store'
import { createRemoteControlStateStore, stateUnreadableMessage } from './remote-control/state-store'
import { savedAccountId } from './saved-accounts'
import { damageFile, damageSuite, knownOverwrite, type Damage } from './stored-files-damage-fixtures.test-support'

const owner = { siteId: 'xm', userId: 7 } as const
const lease = { ...owner, sessionRevision: 1 }
const time = '2026-12-26T10:00:00.000Z'
const client = {
  getActiveSiteId: () => 'solov' as const,
  getSessionRevision: () => lease.sessionRevision,
  getSessionState: () => ({
    authenticated: true,
    account: { userId: owner.userId, username: 'test', group: null, role: null, quota: null, usedQuota: null },
  }),
}

// 读取和用户主动保存分开看。只有保存之后的字节比较允许是已知失败。
function editableRecord(name: string, check: (root: string, kind: Damage, action: 'read' | 'save') => Promise<boolean>): void {
  damageSuite(name, async (root, kind) => {
    expect(await check(root, kind, 'read')).toBe(true)
  })
  knownOverwrite(`${name} after a new save`, root => check(root, 'future', 'save'))
}

export function registerPreferenceTests(): void {
  async function saveWorkspace(root: string) {
    const file = path.join(root, 'code-workbench', 'v1', 'xm', 'user-7', 'workspace.json')
    const store = createCodeWorkbenchStore(root)
    const project = (id: string) => ({
      projectId: id, path: path.join(root, id), lastUsedAt: time, conversations: [], layout: null, viewedChangeIds: [],
    })
    const previous = project('previous')
    const latest = project('latest')
    await store.write(owner, { projects: [previous], tasks: [] })
    const firstSave = await readFile(file)
    await store.write(owner, { projects: [latest], tasks: [] })
    expect((await createCodeWorkbenchStore(root).read(owner)).projects).toEqual([latest])
    expect(await readFile(file + '.previous')).toEqual(firstSave)
    return { file, previous, latest, project }
  }

  damageSuite('code workbench backup when the current list is unreadable', async (root, kind) => {
    const { file, previous, latest } = await saveWorkspace(root)
    const bytes = await damageFile(file + '.previous', kind)
    expect((await createCodeWorkbenchStore(root).read(owner)).projects).toEqual([latest])
    await damageFile(file, 'truncated')
    const reopening = createCodeWorkbenchStore(root).read(owner)
    if (kind === 'future') await expect(reopening).rejects.toThrow('来自更新的版本')
    else expect((await reopening).projects).toEqual(kind === 'unknown' ? [previous] : [])
    expect(await readFile(file + '.previous')).toEqual(bytes)
  })

  knownOverwrite('code workbench backup rotation', async root => {
    const { file, project } = await saveWorkspace(root)
    const bytes = await damageFile(file + '.previous', 'future')
    const store = createCodeWorkbenchStore(root)
    const data = await store.read(owner)
    await store.write(owner, { ...data, projects: [...data.projects, project('additional')] })
    return (await readFile(file + '.previous')).equals(bytes)
  })

  damageSuite('code workbench projects and previous save', async (root, kind) => {
    const { file, project } = await saveWorkspace(root)
    const previous = await readFile(file + '.previous')
    const damaged = await damageFile(file, kind)
    const runtime = createCodeWorkbench({
      store: createCodeWorkbenchStore(root), chat: createFakeChat().chat, homeDirectory: root,
      captureAccount: () => ({ lease, isCurrent: () => true }),
      chooseFolder: async () => path.join(root, 'added'), isFolder: () => true, openFolder: async () => undefined,
      readChanges: async () => ({ status: 'ready', files: [], truncated: false }),
      createId: () => 'added', now: () => new Date(time), setTimer: () => () => undefined, onError: vi.fn(),
    })
    try {
      const workspace = await runtime.service.getWorkspace()
      expect(await readFile(file)).toEqual(damaged)
      if (kind === 'future') {
        const refused = { ok: false, error: { code: 'READ_FAILED', customerMessage: '读取失败，请重试。', retryable: true } }
        expect(workspace).toEqual(refused)
        expect(await runtime.service.addProject()).toEqual(refused)
        expect(await readFile(file)).toEqual(damaged)
      } else {
        const name = kind === 'unknown' ? 'latest' : 'previous'
        expect(workspace).toMatchObject({ ok: true, data: { projects: [{ name }] } })
        if (kind !== 'unknown') {
          expect(await runtime.service.addProject()).toMatchObject({ ok: true, data: { project: { name: 'added' } } })
          expect(await readFile(`${file}.damaged`)).toEqual(damaged)
          expect((await createCodeWorkbenchStore(root).read(owner)).projects).toEqual([project('previous'), project('added')])
        }
      }
      expect(await readFile(`${file}.previous`)).toEqual(previous)
    } finally {
      runtime.dispose()
    }
  })

  editableRecord('pending payment confirmation', async (root, kind, action) => {
    const directory = path.join(root, 'billing-payments')
    const file = path.join(directory, 'xm-7.json')
    const draft: PaymentDraft = {
      kind: 'topup', methodType: 'alipay', methodName: '支付宝', payable: { amount: 70, currency: 'CNY' },
      topupAmount: 10, creditedUsd: 10, planId: null, planTitle: null,
    }
    const original = { ...draft, tradeNo: 'original', createdAt: time, expiresAt: null, acknowledged: false }
    const store = createBillingPaymentStore(directory)
    await store.write(owner, [original])
    expect(await store.read(owner)).toEqual([original])
    const damaged = await damageFile(file, kind)
    const scope = createBillingScope(client, () => undefined, { run: operation => operation() })
    const readStatus = vi.fn(async (_tradeNo: string) => 'pending' as const)
    const onStoreError = vi.fn()
    const payments = createBillingPayments({
      store: createBillingPaymentStore(directory), scope, readStatus, onStoreError, now: () => Date.parse(time),
      hasBalancePurchase: async () => false, onPaid: vi.fn(),
    })
    try {
      const current = await payments.service.getCurrent()
      if (kind === 'unknown') {
        expect(current).toMatchObject({ ok: true, data: { tradeNo: 'original', stage: 'confirming', canReopen: false } })
        expect(readStatus).toHaveBeenCalledExactlyOnceWith('original')
      } else {
        expect(current).toEqual({ ok: true, data: null })
        expect(readStatus).not.toHaveBeenCalled()
      }
      if (action === 'save') {
        expect(await readFile(file)).toEqual(damaged)
        await payments.assertCanStart(lease)
        await payments.begin(lease, 'next', null, draft, async () => undefined)
        expect(await payments.service.getCurrent()).toMatchObject({ ok: true, data: { tradeNo: 'next', stage: 'waiting' } })
      }
      expect(onStoreError).not.toHaveBeenCalled()
      return (await readFile(file)).equals(damaged)
    } finally {
      payments.dispose()
      scope.dispose()
    }
  })

  editableRecord('invoice defaults', async (root, kind, action) => {
    const directory = path.join(root, 'invoice-defaults')
    const file = path.join(directory, 'xm-7.json')
    const saved = { profileId: 'profile-2', email: 'invoice@example.test', type: 'ordinary' } as const
    const initial = createInvoiceDefaultsStore(directory)
    await initial.update(owner, saved)
    expect(await initial.read(owner)).toEqual(saved)
    const damaged = await damageFile(file, kind)
    const defaults = createInvoiceDefaultsStore(directory)
    expect(await defaults.read(owner)).toEqual(kind === 'unknown' ? saved : { profileId: null, email: null, type: 'ordinary' })
    if (action === 'save') {
      expect(await readFile(file)).toEqual(damaged)
      const invoice = createInvoiceAdapter({
        client, defaults, assertReady: () => undefined, save: async () => null,
        fetch: async () => { throw new Error('Unexpected network call') },
        authorize: async () => { throw new Error('Unexpected authorization') },
      })
      try {
        const email = 'changed@example.test'
        expect(await invoice.service.updateDefaults({ email })).toMatchObject({ ok: true, data: { email } })
      } finally {
        invoice.dispose()
      }
    }
    return (await readFile(file)).equals(damaged)
  })

  editableRecord('local account avatar', async (root, kind, action) => {
    const directory = path.join(root, 'avatars')
    const account = { userId: owner.userId, origin: 'https://avatar.example.test' }
    const id = savedAccountId(account.origin, account.userId)
    const file = path.join(directory, `${id}.json`)
    const options = { directory, allowedOrigins: [account.origin], recompress: () => null }
    const initial = createAvatarStore(options)
    const avatar = { kind: 'preset', id: 'owl' } as const
    await initial.write(account, avatar)
    expect(await initial.read(id)).toEqual(avatar)
    const damaged = await damageFile(file, kind)
    const store = createAvatarStore(options)
    if (kind === 'unknown') expect(await store.read(id)).toEqual(avatar)
    else await expect(store.read(id)).rejects.toMatchObject({ code: 'UNREADABLE', message: '头像读取失败，可重新设置' })
    if (action === 'save') {
      expect(await readFile(file)).toEqual(damaged)
      const next = { kind: 'preset', id: 'crane' } as const
      expect(await store.write(account, next)).toEqual(next)
    }
    return (await readFile(file)).equals(damaged)
  })

  damageSuite('phone remote control preferences', async (root, kind) => {
    const directory = path.join(root, 'remote-control')
    const file = path.join(directory, 'state.json')
    const account = 'xm:7'
    const preferences = { notifyOnRequest: false, notifyOnComplete: true, viewOnly: true, autoStart: false }
    await createRemoteControlStateStore(directory).update(state => { state.accounts[account].preferences = preferences }, account)
    expect((await createRemoteControlStateStore(directory).read()).accounts[account].preferences).toEqual(preferences)
    const damaged = await damageFile(file, kind)
    const reopened = createRemoteControlStateStore(directory)
    if (kind === 'unknown') {
      expect((await reopened.read()).accounts[account].preferences).toEqual(preferences)
    } else {
      await expect(reopened.read()).rejects.toThrow(stateUnreadableMessage)
      await expect(reopened.update(state => {
        state.accounts[account].preferences = { ...preferences, viewOnly: false }
      }, account)).rejects.toThrow(stateUnreadableMessage)
    }
    expect(await readFile(file)).toEqual(damaged)
  })
}
