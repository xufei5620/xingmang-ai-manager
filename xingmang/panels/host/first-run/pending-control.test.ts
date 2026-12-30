import { describe, expect, it, vi } from 'vitest'
import type { FirstRunInstallPhase, FirstRunPendingSendDraft, FirstRunPendingSendSnapshot, FirstRunSnapshot } from '../../../core/first-run-contract'
import type { SkillForChat } from '../../../core/index'
import { emptyChatState } from '../chat/chat-session'
import { toComposerProvider } from '../chat/provider-options'
import { createFakeProvider } from '../fake-bridge'
import { createPendingControl, hasWaitingMessage, sendsWhenReady } from './pending-control'
import { pickHomeInstall } from './use-first-run'

const draft: FirstRunPendingSendDraft = {
  providerId: 'codex', billingSourceKind: 'xingmang-account', text: '做周报', attachmentIds: [], skillIds: [], folderId: null,
  modelId: null, reasoningEffort: null, permissionMode: null, interactionMode: null, fastMode: null,
}

function pendingOf(change: Partial<FirstRunPendingSendSnapshot> = {}): FirstRunPendingSendSnapshot {
  return {
    pendingSendId: 'p1', phase: 'queued-for-install', draft, dispatchedConversationId: null, dispatchedTurnId: null, canEdit: true, canWithdraw: true,
    canRetryInstall: false, canRetryDispatch: false, failureCode: null, failureMessage: null, actionHint: 'none', restoreToComposer: false, customerMessage: '', ...change,
  }
}

function snapshotOf(phase: FirstRunInstallPhase, pendingSend = pendingOf(), installState: object = {}): FirstRunSnapshot {
  return {
    defaultTool: { effectiveProviderId: 'codex', showInstallAction: false, notice: null },
    installState: { phase, retryable: false, failureKind: null, ...installState },
    pendingSend,
  } as unknown as FirstRunSnapshot
}

const chosen = { modelId: 'codex-large', reasoningEffort: 'medium', permissionMode: 'ask', interactionMode: 'default', fastMode: null } as const

function setup(snapshot: FirstRunSnapshot, { choice, skills = [] }: { choice?: typeof chosen; skills?: readonly SkillForChat[] } = {}) {
  const ok = async (_input?: unknown) => ({ ok: true, data: pendingOf() })
  const firstRun = {
    enqueuePendingSend: vi.fn(ok),
    beginEditPendingSend: vi.fn(ok),
    commitEditPendingSend: vi.fn(ok),
    retryDispatchPendingSend: vi.fn(ok),
    retryDefaultToolInstall: vi.fn(ok),
    withdrawPendingSend: vi.fn(async (_input?: unknown) => ({ ok: true, data: { pendingSendId: 'p1', returnedDraft: draft, snapshot: pendingOf({ phase: 'withdrawn', restoreToComposer: true, customerMessage: '已撤回' }) } })),
  }
  const state = { ...emptyChatState, homeText: '做周报', homeSkills: skills, providerId: 'codex', providers: [toComposerProvider(createFakeProvider('codex'))], choices: choice ? { codex: choice } : {} }
  const chat = { getState: () => state, sendFromHome: vi.fn(async () => 'c1'), reloadCatalog: vi.fn(async () => undefined), clearHome: vi.fn(), returnToHome: vi.fn() }
  const page = { notify: vi.fn(), onOpenConversation: vi.fn(), onOpenPending: vi.fn(), onLeavePending: vi.fn() }
  const control = createPendingControl({ firstRun, chat, getSnapshot: () => snapshot, ...page } as unknown as Parameters<typeof createPendingControl>[0])
  return { firstRun, chat, page, control }
}

const refused = (code: string) => async () => ({ ok: false, error: { code, customerMessage: '说明', retryable: false } }) as never

describe('sending before the tool is ready', () => {
  it('queues only for the default tool that is still being prepared', () => {
    for (const phase of ['checking', 'queued', 'installing-tool', 'waiting-elevation', 'verifying'] as const) expect(sendsWhenReady(snapshotOf(phase), 'codex')).toBe(true)
    for (const phase of ['ready', 'failed', 'needs-restart', 'idle'] as const) expect(sendsWhenReady(snapshotOf(phase), 'codex')).toBe(false)
    expect(sendsWhenReady(snapshotOf('idle', undefined, { retryable: true }), 'codex')).toBe(false)
    expect(sendsWhenReady(snapshotOf('checking'), 'claude')).toBe(false)
    expect(sendsWhenReady(null, 'codex')).toBe(false)
  })

  it('hands the words over without a model or permission and clears the composer', async () => {
    const { control, firstRun, chat, page } = setup(snapshotOf('checking', pendingOf({ phase: 'none', draft: null })))
    await control.send()
    expect(firstRun.enqueuePendingSend).toHaveBeenCalledWith({ providerId: 'codex', text: '做周报' })
    expect(chat.clearHome).toHaveBeenCalledWith('做周报', [])
    expect(page.onOpenPending).toHaveBeenCalledOnce()
    expect(chat.sendFromHome).not.toHaveBeenCalled()
  })

  it('hands the chosen skills over with the words, and gives them back with the words', async () => {
    const skills = [{ id: 'PDF 处理', name: 'PDF 处理', summary: '' }]
    const { control, firstRun, chat } = setup(snapshotOf('verifying'), { skills })
    await control.send()
    expect(firstRun.enqueuePendingSend).toHaveBeenCalledWith({ providerId: 'codex', text: '做周报', skillIds: ['PDF 处理'] })
    expect(chat.clearHome).toHaveBeenCalledWith('做周报', skills)
    const queued = { ...draft, skillIds: ['PDF 处理'] }
    firstRun.withdrawPendingSend.mockResolvedValue({ ok: true, data: { pendingSendId: 'p1', returnedDraft: queued, snapshot: pendingOf({ phase: 'withdrawn' }) } })
    await control.withdraw()
    expect(chat.returnToHome).toHaveBeenLastCalledWith('做周报', null, ['PDF 处理'])
    await control.takeReturned(pendingOf({ pendingSendId: 'p2', phase: 'withdrawn', restoreToComposer: true, draft: queued }))
    expect(chat.returnToHome).toHaveBeenLastCalledWith('做周报', null, ['PDF 处理'])
  })

  it('sends normally when the tool turned out to be ready', async () => {
    const { control, firstRun, chat, page } = setup(snapshotOf('checking'), { choice: chosen })
    firstRun.enqueuePendingSend.mockImplementation(refused('TOOL_ALREADY_READY'))
    await control.send()
    expect(chat.sendFromHome).toHaveBeenCalledOnce()
    expect(page.onOpenConversation).toHaveBeenCalledWith('c1')
    expect(page.notify).not.toHaveBeenCalled()
  })

  it('does not send with a missing permission when the tool turned out to be ready', async () => {
    const { control, firstRun, chat, page } = setup(snapshotOf('checking'))
    firstRun.enqueuePendingSend.mockImplementation(refused('TOOL_ALREADY_READY'))
    await control.send()
    expect(chat.sendFromHome).not.toHaveBeenCalled()
    expect(page.notify).toHaveBeenCalledOnce()
  })

  it('keeps the words and shows the waiting message when one is already waiting', async () => {
    const { control, firstRun, chat, page } = setup(snapshotOf('checking'))
    firstRun.enqueuePendingSend.mockImplementation(refused('PENDING_SEND_SLOT_OCCUPIED'))
    await control.send()
    expect(chat.clearHome).not.toHaveBeenCalled()
    expect(page.onOpenPending).toHaveBeenCalledOnce()
  })
})

describe('changing the waiting message', () => {
  it('puts the original words back when editing is cancelled during the install', async () => {
    const { control, firstRun } = setup(snapshotOf('installing-tool', pendingOf({ phase: 'editing', canEdit: false })))
    await control.cancelEdit()
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledWith({ pendingSendId: 'p1', text: '做周报' })
  })

  it('never commits on cancel once the tool is ready, because that would send and charge', async () => {
    const { control, firstRun, chat } = setup(snapshotOf('ready', pendingOf({ phase: 'editing', canEdit: false })))
    await control.cancelEdit()
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
    expect(chat.returnToHome).toHaveBeenCalledWith('做周报', null, [])
  })

  it('does not restore an older permission when cancelling an edit during configuration', async () => {
    const pending = pendingOf({ phase: 'editing', canEdit: false, draft: { ...draft, permissionMode: 'full-access' } })
    const { control, firstRun } = setup(snapshotOf('verifying', pending, { step: 'configure' }), { choice: chosen })
    await control.cancelEdit()
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledWith(expect.objectContaining({ text: '做周报', permissionMode: 'ask' }))
  })

  it('waits for another retry when the permission changes while the addition is saved', async () => {
    const pending = pendingOf({ phase: 'paused-on-install-failed', draft: { ...draft, permissionMode: 'auto' } })
    const { control, firstRun, chat, page } = setup(snapshotOf('failed', pending, { actionHint: 'configure-tool' }), { choice: chosen })
    Object.assign(chat.getState().choices, { codex: { ...chosen, permissionMode: 'auto' } })
    firstRun.commitEditPendingSend.mockImplementationOnce(async () => {
      Object.assign(chat.getState().choices, { codex: chosen })
      return { ok: true, data: pendingOf() }
    })
    control.setAddition('补上一句')
    await control.retrySetupWithAddition(control.readAddition())
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledOnce()
    expect(firstRun.retryDefaultToolInstall).not.toHaveBeenCalled()
    expect(page.notify).toHaveBeenCalledWith(expect.stringContaining('权限'))
  })

  it('returns the words once although both the event and the answer say so', async () => {
    const { control, firstRun, chat } = setup(snapshotOf('checking'))
    const withdrawing = control.withdraw()
    await control.takeReturned(pendingOf({ phase: 'withdrawn', restoreToComposer: true }))
    await withdrawing
    expect(chat.returnToHome).toHaveBeenCalledOnce()
    expect(firstRun.withdrawPendingSend).toHaveBeenCalledOnce()
  })

  it('returns local additions with the authoritative draft once even if withdrawal is reported twice', async () => {
    const { control, firstRun, chat } = setup(snapshotOf('ready', pendingOf({ phase: 'dispatch-failed', failureCode: 'INSUFFICIENT_BALANCE' })))
    const saved = { ...draft, text: '更新后的周报', folderId: 'folder', skillIds: ['PDF'] }
    const returned = pendingOf({ phase: 'withdrawn', restoreToComposer: true, draft: saved })
    firstRun.withdrawPendingSend.mockResolvedValue({ ok: true, data: { pendingSendId: 'p1', returnedDraft: saved, snapshot: returned } })
    const addition = '日期\n' + '要点'.repeat(480)
    await Promise.all([control.withdraw(addition), control.withdraw(addition), control.takeReturned(returned)])
    expect(chat.returnToHome).toHaveBeenCalledExactlyOnceWith('更新后的周报\n' + addition, 'folder', ['PDF'])
    expect(firstRun.withdrawPendingSend).toHaveBeenCalledOnce()
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()
    expect(chat.clearHome).not.toHaveBeenCalled()
  })

  it('acknowledges a message the main process gave back, once', async () => {
    const { control, firstRun, chat, page } = setup(snapshotOf('ready'))
    const given = pendingOf({ phase: 'withdrawn', restoreToComposer: true, customerMessage: '已切换' })
    await control.takeReturned(given)
    await control.takeReturned(given)
    expect(chat.returnToHome).toHaveBeenCalledOnce()
    expect(firstRun.withdrawPendingSend).toHaveBeenCalledOnce()
    expect(page.notify).toHaveBeenCalledWith('已切换')
  })

  it('does not save when the main process refuses to start editing', async () => {
    const { control, firstRun } = setup(snapshotOf('checking'))
    firstRun.beginEditPendingSend.mockImplementation(refused('PENDING_SEND_INVALID_STATE'))
    expect(await control.append('加一张图')).toBe(false)
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
  })

  it('does not send because an option changed while the tool is ready', async () => {
    const { control, firstRun } = setup(snapshotOf('ready', pendingOf({ phase: 'dispatch-failed', failureCode: 'INSUFFICIENT_BALANCE' })), { choice: chosen })
    await control.changeOptions()
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
  })
})

describe('sending again', () => {
  const failed = (failureCode: string, change: Partial<FirstRunPendingSendSnapshot> = {}) => pendingOf({ phase: 'dispatch-failed', failureCode, ...change })

  it('keeps additions local after a failure until the customer explicitly retries the whole message', async () => {
    const { control, firstRun } = setup(snapshotOf('ready', failed('NETWORK_ERROR')))
    expect(await control.append('加上日期')).toBe(false)
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()

    await control.resend('加上日期')
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledExactlyOnceWith({ pendingSendId: 'p1', text: '做周报\n加上日期' })
    expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()
  })

  it('does not bypass a missing model or permission when retrying with extra words', async () => {
    for (const code of ['MODEL_UNAVAILABLE', 'PERMISSION_MODE_REQUIRED']) {
      const { control, firstRun, page } = setup(snapshotOf('ready', failed(code)))
      await control.resend('加上日期')
      expect(page.notify).toHaveBeenCalledOnce()
      expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
      expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()
    }
  })

  it('does not commit additions while an earlier dispatch is still unconfirmed', async () => {
    const { control, firstRun } = setup(snapshotOf('ready', failed('DISPATCH_UNCONFIRMED', { canEdit: false })))
    expect(await control.append('加上日期')).toBe(false)
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()
  })

  it('still appends to the single waiting message while the tool is being installed', async () => {
    const { control, firstRun } = setup(snapshotOf('installing-tool'))
    expect(await control.append('加上日期')).toBe(true)
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledExactlyOnceWith({ pendingSendId: 'p1', text: '做周报\n加上日期' })
    expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()
  })

  it('keeps the addition local if saving it fails and never starts setup for a different message', async () => {
    const snapshot = snapshotOf('failed', pendingOf({ phase: 'paused-on-install-failed' }), { actionHint: 'configure-tool' })
    const { firstRun, control } = setup(snapshot)
    firstRun.commitEditPendingSend.mockImplementationOnce(refused('SERVER_ERROR'))
    expect(await control.retrySetupWithAddition('补一句')).toBe(false)
    expect(firstRun.retryDefaultToolInstall).not.toHaveBeenCalled()
    firstRun.commitEditPendingSend.mockImplementationOnce(async () => {
      Object.assign(snapshot, { pendingSend: pendingOf({ pendingSendId: 'p2' }) })
      return { ok: true, data: pendingOf() }
    })
    expect(await control.retrySetupWithAddition('补一句')).toBe(true)
    expect(firstRun.retryDefaultToolInstall).not.toHaveBeenCalled()
  })

  it('stops a setup retry when the previously selected permission is no longer visible', async () => {
    const pending = pendingOf({ phase: 'paused-on-install-failed', draft: { ...draft, permissionMode: 'full-access' } })
    const { control, firstRun, page } = setup(snapshotOf('failed', pending, { actionHint: 'configure-tool' }))
    await control.install()
    expect(firstRun.retryDefaultToolInstall).not.toHaveBeenCalled()
    expect(page.notify).toHaveBeenCalledWith(expect.stringContaining('权限'))
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
  })

  it('does not accept a more permissive home default on behalf of a waiting message', async () => {
    const pending = pendingOf({ phase: 'paused-on-install-failed', draft: { ...draft, permissionMode: 'ask' } })
    const { control, firstRun, chat, page } = setup(snapshotOf('failed', pending, { actionHint: 'configure-tool' }), { choice: chosen })
    Object.assign(chat.getState().choices, { codex: { ...chosen, permissionMode: 'full-access' } })
    await control.install()
    expect(firstRun.retryDefaultToolInstall).not.toHaveBeenCalled()
    expect(page.notify).toHaveBeenCalledWith(expect.stringContaining('权限'))
  })

  it('keeps later typing if the first save takes time and never clears a different message', async () => {
    const snapshot = snapshotOf('failed', pendingOf({ phase: 'editing' }), { actionHint: 'configure-tool' })
    const { control, firstRun } = setup(snapshot)
    control.setAddition('第一句')
    const saving = control.saveEdit('改好了')
    control.setAddition('第二句')
    await saving
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledExactlyOnceWith({ pendingSendId: 'p1', text: '改好了\n第一句' })
    expect(control.readAddition()).toBe('第二句')
    Object.assign(snapshot, { pendingSend: pendingOf({ pendingSendId: 'p2' }) })
    expect(control.readAddition()).toBe('')
  })

  it('carries the permission the customer chose', async () => {
    const { control, firstRun } = setup(snapshotOf('ready', failed('PERMISSION_MODE_REQUIRED')), { choice: chosen })
    await control.resend()
    expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'codex-large', permissionMode: 'ask' }))
  })

  it('asks for the permission instead of sending without one', async () => {
    const { control, firstRun, page } = setup(snapshotOf('ready', failed('PERMISSION_MODE_REQUIRED')))
    await control.resend()
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
    expect(page.notify).toHaveBeenCalledOnce()
  })

  it('retries the same message when nothing changed', async () => {
    const same = { ...draft, modelId: 'codex-large', reasoningEffort: 'medium', permissionMode: 'ask', interactionMode: 'default' } as const
    const { control, firstRun } = setup(snapshotOf('ready', failed('NETWORK_ERROR', { draft: same })), { choice: chosen })
    await control.resend()
    expect(firstRun.retryDispatchPendingSend).toHaveBeenCalledWith({ pendingSendId: 'p1' })
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
  })

  it('only checks an unconfirmed message and never makes a new one of it', async () => {
    const { control, firstRun } = setup(snapshotOf('ready', failed('DISPATCH_UNCONFIRMED', { canEdit: false })), { choice: chosen })
    await control.recheck()
    await control.resend()
    expect(firstRun.retryDispatchPendingSend).toHaveBeenCalledTimes(2)
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
  })
})

describe('installing from the home page', () => {
  it.each([true, false])('opens the pending message without committing a hidden addition on home retry (retryable=%s)', async (retryable) => {
    const pending = pendingOf({ phase: 'paused-on-install-failed' })
    const { control, firstRun, page } = setup(snapshotOf('failed', pending, { actionHint: 'configure-tool', retryable }))
    const addition = ' 补上日期\n再列出要点 '
    control.setAddition(addition)
    await control.install()
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.commitEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.retryDefaultToolInstall).not.toHaveBeenCalled()
    expect(firstRun.retryDispatchPendingSend).not.toHaveBeenCalled()
    expect(page.onOpenPending).toHaveBeenCalledOnce()
    expect(page.notify).toHaveBeenCalledWith(expect.stringContaining('补充要求'))
    expect(control.readAddition()).toBe(addition)

    await control.retrySetupWithAddition(control.readAddition())
    expect(firstRun.commitEditPendingSend).toHaveBeenCalledExactlyOnceWith({ pendingSendId: 'p1', text: '做周报\n补上日期\n再列出要点' })
    expect(firstRun.retryDefaultToolInstall).toHaveBeenCalledExactlyOnceWith({})
    expect(control.readAddition()).toBe('')
  })

  it.each(['', '  \n  '])('resumes the waiting message from home with no extra words (%j)', async (text) => {
    const pending = pendingOf({ phase: 'paused-on-install-failed' })
    const { control, firstRun, page } = setup(snapshotOf('failed', pending, { actionHint: 'configure-tool' }))
    control.setAddition(text)
    await control.install()
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.retryDefaultToolInstall).toHaveBeenCalledExactlyOnceWith({})
    expect(page.onOpenPending).not.toHaveBeenCalled()
  })

  it('does not reuse the pending addition when installing a different tool', async () => {
    const pending = pendingOf({ phase: 'paused-on-install-failed' })
    const { control, firstRun, page } = setup(snapshotOf('failed', pending, { actionHint: 'configure-tool' }))
    control.setAddition('补上日期')
    await control.install('claude')
    expect(firstRun.beginEditPendingSend).not.toHaveBeenCalled()
    expect(firstRun.retryDefaultToolInstall).toHaveBeenCalledExactlyOnceWith({ providerId: 'claude' })
    expect(control.readAddition()).toBe('补上日期')
    expect(page.onOpenPending).not.toHaveBeenCalled()
  })

  it('confirms the authorization only after the customer was told about it', async () => {
    const waiting = setup(snapshotOf('waiting-elevation'))
    await waiting.control.install()
    expect(waiting.firstRun.retryDefaultToolInstall).toHaveBeenCalledWith({ elevationConfirmed: true })
    await waiting.control.install('claude')
    expect(waiting.firstRun.retryDefaultToolInstall).toHaveBeenLastCalledWith({ providerId: 'claude' })
  })

  it('offers to install another tool the customer picked, and says nothing for a ready one', () => {
    const home = { snapshot: snapshotOf('installing-tool'), target: { id: 'codex', name: 'Codex', logo: 'openai' }, notice: { status: 'queued' } } as const
    const claude = createFakeProvider('claude')
    expect(pickHomeInstall(home, toComposerProvider(createFakeProvider('codex')))?.view.status).toBe('queued')
    expect(pickHomeInstall(home, toComposerProvider(claude))).toBeUndefined()
    expect(pickHomeInstall(home, toComposerProvider({ ...claude, availability: 'not-installed' }))).toMatchObject({ view: { status: 'missing' }, providerId: 'claude' })
  })

  it('says how far another tool has got instead of offering to install it again', () => {
    const { installState } = snapshotOf('installing-tool')
    const claude = toComposerProvider({ ...createFakeProvider('claude'), availability: 'not-installed' })
    const other = { ...installState, providerId: 'claude', step: 'download', progressPercent: 40 } as const
    const home = { snapshot: { ...snapshotOf('ready'), otherInstalls: [other] }, target: { id: 'codex', name: 'Codex', logo: 'openai' }, notice: undefined } as const
    expect(pickHomeInstall(home, claude)).toMatchObject({ view: { status: 'installing', stage: 'download', percent: 40 }, providerId: 'claude' })
    const cutOff = { ...other, phase: 'idle', interrupted: true } as const
    expect(pickHomeInstall({ ...home, snapshot: { ...home.snapshot, otherInstalls: [cutOff] } }, claude)?.view).toEqual({ status: 'missing', interrupted: true })
  })

  it('stops showing a message that was sent or taken back', () => {
    expect(hasWaitingMessage(pendingOf())).toBe(true)
    expect(hasWaitingMessage(pendingOf({ phase: 'dispatched' }))).toBe(false)
    expect(hasWaitingMessage(undefined)).toBe(false)
  })
})
