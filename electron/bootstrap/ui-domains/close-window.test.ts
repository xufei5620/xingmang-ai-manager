import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { askUiCloseChoice, dismissUiCloseChoice } from '../../platform/close-choice-bridge'
import { buildChatReplyQuitPrompt, buildUnfinishedRestartWorkPrompt } from '../../quit-blocking-tasks'
import { createRendererRelease, rendererReleaseDelayMs, rendererReleaseRecheckMs } from '../../renderer-release'
import { closeWindowDomain } from '../../ui-bridge/domains/close-window'
import { createWindowLifecycle } from '../../window-lifecycle'
import type { UiCloseAskedEvent, UiCloseWindowEvent } from '../../ui-bridge/core/close-window-contract'
import { closePromptShownBudgetMs, createCloseWindowRuntime } from './close-window'

function fixture(state: { minimized?: boolean; crashed?: boolean } = {}) {
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, isCrashed: () => state.crashed === true })
  const window = { webContents: contents, isDestroyed: () => false, isMinimized: () => state.minimized === true, isVisible: () => true }
  const showMainWindow = vi.fn()
  const runtime = createCloseWindowRuntime({ mainWindow: () => window as unknown as BrowserWindow, showMainWindow })
  const events: UiCloseWindowEvent[] = []
  runtime.service.subscribe((event) => events.push(event))
  const lastAsked = () => events.filter((event): event is UiCloseAskedEvent => event.type === 'close-asked').at(-1)!
  return { contents, runtime, events, showMainWindow, lastAsked }
}

describe('close window domain', () => {
  let active: ReturnType<typeof fixture>
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { active.runtime.dispose?.(); vi.useRealTimers() })

  it('returns what the customer chose, and never remembers a cancel', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    const cases = [
      { choice: 'background', remember: true, expected: { decision: 'hide', remember: true } },
      { choice: 'quit', remember: false, expected: { decision: 'quit', remember: false } },
      { choice: 'cancel', remember: true, expected: { decision: 'cancel', remember: false } },
    ] as const
    for (const { choice, remember, expected } of cases) {
      const asked = askUiCloseChoice({ runningTaskCount: 2 })
      const { requestId, runningTaskCount } = lastAsked()
      expect(runningTaskCount).toBe(2)
      expect(await runtime.service.confirmShown({ requestId })).toMatchObject({ ok: true })
      // 客户想多久都行，画出来以后不再计时。
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await runtime.service.answer({ requestId, choice, remember })).toMatchObject({ ok: true })
      expect(await asked).toEqual(expected)
      expect(await runtime.service.answer({ requestId, choice, remember })).toMatchObject({ ok: false, error: { code: 'EXPIRED' } })
    }
  })

  it('hands the question back when the page never shows it, so the window can still be closed', async () => {
    active = fixture()
    const asked = askUiCloseChoice({ runningTaskCount: 0 })
    const { requestId } = active.lastAsked()
    await vi.advanceTimersByTimeAsync(closePromptShownBudgetMs)
    expect(await asked).toBeNull()
    expect(active.events.at(-1)).toEqual({ type: 'close-withdrawn', requestId })
    expect(await active.runtime.service.confirmShown({ requestId })).toMatchObject({ ok: false, error: { code: 'EXPIRED' } })
  })

  it.each(['render-process-gone', 'did-start-loading'])('hands the question back on %s after it was shown', async (reason) => {
    active = fixture()
    const asked = askUiCloseChoice({ runningTaskCount: 0 })
    await active.runtime.service.confirmShown({ requestId: active.lastAsked().requestId })
    active.contents.emit(reason)
    expect(await asked).toBeNull()
    expect(active.contents.eventNames()).toEqual([])
  })

  it('does not ask a crashed page, and brings a minimized window back first', async () => {
    active = fixture({ crashed: true })
    expect(await askUiCloseChoice({ runningTaskCount: 0 })).toBeNull()
    active.runtime.dispose?.()
    active = fixture({ minimized: true })
    void askUiCloseChoice({ runningTaskCount: 0 })
    expect(active.showMainWindow).toHaveBeenCalledOnce()
  })

  it('counts an unanswered question as a cancel when the app is already quitting', async () => {
    active = fixture()
    const leave = [() => active.runtime.prepareToQuit?.(), dismissUiCloseChoice]
    for (const quit of leave) {
      const asked = askUiCloseChoice({ runningTaskCount: 0 })
      quit()
      expect(await asked).toEqual({ decision: 'cancel' })
      expect(active.events.at(-1)?.type).toBe('close-withdrawn')
    }
  })

  it('asks about boards that are not stored apart from the running tasks, and forgets them once they are', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    expect(await runtime.service.reportUnsaved({ boardCount: 2 })).toMatchObject({ ok: true })
    expect(runtime.activeWork?.()).toEqual([{ label: '画布', count: 2, mayCost: false, unsaved: true }])
    // 主进程把各领域报的都加在一起了：1 个任务，2 个画布。
    void askUiCloseChoice({ runningTaskCount: 3 })
    expect(lastAsked()).toMatchObject({ runningTaskCount: 1, unsavedBoardCount: 2 })
    await runtime.service.reportUnsaved({ boardCount: 0 })
    expect(runtime.activeWork?.()).toEqual([expect.objectContaining({ count: 0 })])
    dismissUiCloseChoice()
    expect(active.contents.eventNames()).toEqual([])
  })

  it.each(['render-process-gone', 'did-navigate'])('does not ask about boards that went with the page on %s', async (reason) => {
    active = fixture()
    await active.runtime.service.reportUnsaved({ boardCount: 1 })
    active.contents.emit(reason)
    expect(active.runtime.activeWork?.()).toEqual([expect.objectContaining({ count: 0 })])
    expect(active.contents.eventNames()).toEqual([])
  })

  it.each([['nickname', '昵称'], ['instructions', '自定义指令'], ['both', '昵称和自定义指令']] as const)('names unsaved settings on close and quit without counting %s as a task', async (settingsDraft, label) => {
    active = fixture()
    const { runtime, lastAsked, contents } = active
    const report = { boardCount: 1, mailDraft: true, supportDraft: 'text', settingsDraft } as const
    await runtime.service.reportUnsaved(report)
    const work = runtime.activeWork?.()
    const prompt = buildChatReplyQuitPrompt([], work)
    expect(prompt?.message).toContain(label)
    expect(prompt?.buttons).toEqual(['继续编辑', '仍然退出'])
    expect(buildUnfinishedRestartWorkPrompt([], work)?.detail).toContain(label)
    const answer = askUiCloseChoice({ runningTaskCount: 5, quitWarning: '安装会中断。' })
    expect(lastAsked()).toMatchObject({ runningTaskCount: 1, unsavedBoardCount: 1, supportDraft: 'text' })
    expect(lastAsked().settingsDraftWarning).toContain(label)
    expect(lastAsked().quitWarning).toContain('邮件')
    expect(lastAsked().quitWarning).toContain('安装会中断。')
    await runtime.service.answer({ requestId: lastAsked().requestId, choice: 'background', remember: false })
    expect(await answer).toMatchObject({ decision: 'hide' })
    expect(buildChatReplyQuitPrompt([], runtime.activeWork?.())?.message).toContain(label)
    contents.emit('did-navigate')
    expect(buildChatReplyQuitPrompt([], runtime.activeWork?.())).toBeNull()
  })

  it('accepts only the known settings draft flags, never the contents', () => {
    active = fixture()
    const parse = closeWindowDomain.methods.reportUnsaved.input
    if (typeof parse !== 'function') throw new Error('missing validator')
    for (const settingsDraft of ['nickname', 'instructions', 'both']) {
      const report = { boardCount: 0, settingsDraft }
      expect(parse(report)).toEqual(report)
    }
    for (const settingsDraft of ['my draft', 1, null, { text: 'private' }, ['nickname']]) {
      expect(() => parse({ boardCount: 0, settingsDraft })).toThrow()
    }
  })

  it('asks again only for a newly affected setting and ignores the previous answer', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    const name = { boardCount: 0, settingsDraft: 'nickname' } as const
    await runtime.service.reportUnsaved(name)
    const answer = askUiCloseChoice({ runningTaskCount: 1 })
    const first = { requestId: lastAsked().requestId, choice: 'quit', remember: false } as const
    await runtime.service.reportUnsaved({ ...name, settingsDraft: 'both' })
    await runtime.service.answer(first)
    expect(lastAsked().requestId).not.toBe(first.requestId)
    expect(lastAsked().settingsDraftWarning).toContain('昵称和自定义指令')
    expect(await runtime.service.answer(first)).toMatchObject({ ok: false })
    await runtime.service.reportUnsaved(name)
    await runtime.service.answer({ ...first, requestId: lastAsked().requestId })
    expect(await answer).toMatchObject({ decision: 'quit' })
  })

  it('resumes the settings editor on cancelled native quit and window close but never on hide or after saving', async () => {
    active = fixture()
    const { runtime, events } = active
    const draft = { boardCount: 0, settingsDraft: 'instructions' } as const
    await runtime.service.reportUnsaved(draft)
    const confirmQuit = vi.fn(async () => 'cancel' as const)
    let hide = true
    const lifecycle = createWindowLifecycle({
      readPreference: () => hide ? 'tray' : 'ask',
      trayAvailable: () => true,
      requestCloseDecision: async () => 'cancel',
      confirmQuit, prepareToQuit: async () => {}, flushWindowState: async () => {},
      show: vi.fn(), hide: vi.fn(), quit: vi.fn(), onError: vi.fn(),
    })
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(events).toEqual([])
    expect(await lifecycle.requestQuit()).toBe('cancelled')
    expect(events.map(({ type }) => type)).toEqual(['resume-settings-draft'])
    hide = false
    expect(await lifecycle.requestClose()).toBe('cancelled')
    expect(events.map(({ type }) => type)).toEqual(['resume-settings-draft', 'resume-settings-draft'])
    await runtime.service.reportUnsaved({ boardCount: 0 })
    expect(await lifecycle.requestQuit()).toBe('cancelled')
    expect(events).toHaveLength(2)
    expect(buildChatReplyQuitPrompt([], runtime.activeWork?.())).toBeNull()
    lifecycle.dispose()
  })

  it('accepts only a flag for unsaved mail and warns on quit and restart without counting it as a running task', async () => {
    active = fixture()
    const { runtime, lastAsked, contents } = active
    const parse = closeWindowDomain.methods.reportUnsaved.input
    if (typeof parse !== 'function') throw new Error('missing validator')
    const value = { boardCount: 1, supportDraft: 'text', mailDraft: true }
    expect(parse(value)).toEqual(value)
    for (const mailDraft of ['private', 1, {}, null]) expect(() => parse({ boardCount: 0, mailDraft })).toThrow()
    await runtime.service.reportUnsaved(parse(value))
    const work = runtime.activeWork?.()
    expect(buildChatReplyQuitPrompt([], work)?.message).toContain('邮件')
    expect(buildUnfinishedRestartWorkPrompt([], work)?.detail).toContain('邮件')
    const asked = askUiCloseChoice({ runningTaskCount: 4, quitWarning: '安装会中断。' })
    expect(lastAsked()).toMatchObject({ runningTaskCount: 1, supportDraft: 'text', unsavedBoardCount: 1 })
    expect(lastAsked().quitWarning).toContain('安装会中断。')
    expect(lastAsked().quitWarning).toContain('邮件')
    await runtime.service.answer({ requestId: lastAsked().requestId, choice: 'background', remember: false })
    expect(await asked).toMatchObject({ decision: 'hide' })
    expect(buildChatReplyQuitPrompt([], runtime.activeWork?.())?.message).toContain('邮件')
    contents.emit('did-navigate')
    expect(buildChatReplyQuitPrompt([], runtime.activeWork?.())).toBeNull()
  })

  it('asks again if unsaved mail appeared after the close prompt opened', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    const pending = askUiCloseChoice({ runningTaskCount: 0 })
    const first = lastAsked()
    await runtime.service.reportUnsaved({ boardCount: 0, mailDraft: true })
    await runtime.service.answer({ requestId: first.requestId, choice: 'quit', remember: false })
    expect(lastAsked().requestId).not.toBe(first.requestId)
    expect(lastAsked().quitWarning).toContain('邮件')
    await runtime.service.answer({ requestId: lastAsked().requestId, choice: 'cancel', remember: false })
    expect(await pending).toMatchObject({ decision: 'cancel' })
    await runtime.service.reportUnsaved({ boardCount: 0 })
    expect(buildUnfinishedRestartWorkPrompt([], runtime.activeWork?.())).toBeNull()
  })

  it('keeps a pending support screenshot in the tray and warns before quitting or restarting', async () => {
    active = fixture()
    const { runtime, lastAsked, contents } = active
    await runtime.service.reportUnsaved({ boardCount: 0, supportDraft: 'screenshot' })
    const work = runtime.activeWork?.().filter(({ count }) => count > 0)
    expect(work).toEqual([{ label: '客服截图', count: 1, mayCost: false, unsaved: true }])
    expect(buildChatReplyQuitPrompt([], work)?.message).toContain('客服截图')
    expect(buildUnfinishedRestartWorkPrompt([], work)?.detail).toContain('客服截图')
    const release = vi.fn(() => true)
    const tray = createRendererRelease({
      hiddenInTray: () => true,
      mainBlocker: () => runtime.activeWork?.().some(({ count }) => count > 0) ? 'working' : null,
      release,
      reload: vi.fn(),
      log: vi.fn(),
    })
    tray.reportActivity(false)
    tray.noteHidden()
    await vi.advanceTimersByTimeAsync(rendererReleaseDelayMs)
    expect(release).not.toHaveBeenCalled()
    expect(runtime.activeWork?.().filter(({ count }) => count > 0)).toEqual(work)
    void askUiCloseChoice({ runningTaskCount: 1 })
    expect(lastAsked()).toMatchObject({ runningTaskCount: 0, unsavedBoardCount: 0, supportDraft: 'screenshot' })
    dismissUiCloseChoice()
    await runtime.service.reportUnsaved({ boardCount: 0 })
    expect(runtime.activeWork?.().some(({ count }) => count > 0)).toBe(false)
    await vi.advanceTimersByTimeAsync(rendererReleaseRecheckMs)
    expect(release).toHaveBeenCalledOnce()
    tray.dispose()
    expect(contents.eventNames()).toEqual([])
  })

  it('asks again about a screenshot that arrived while deciding to quit and ignores the first answer on replay', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    await runtime.service.reportUnsaved({ boardCount: 1 })
    const quitWarning = '正在进行的任务可能已扣费。安装会中断，下次需要重新下载并安装。'
    const decision = askUiCloseChoice({ runningTaskCount: 3, quitWarning })
    expect(lastAsked().quitWarning).toBe(quitWarning)
    const { requestId } = lastAsked()
    await runtime.service.confirmShown({ requestId })
    await runtime.service.reportUnsaved({ boardCount: 1, supportDraft: 'screenshot' })
    const quit = { requestId, choice: 'quit', remember: true } as const
    await runtime.service.answer(quit)
    const warning = lastAsked()
    expect(warning).toMatchObject({ supportDraft: 'screenshot', runningTaskCount: 2, unsavedBoardCount: 1 })
    expect(warning.quitWarning).toBe(quitWarning)
    expect(warning.requestId).not.toBe(requestId)
    expect(await runtime.service.answer(quit)).toMatchObject({ ok: false, error: { code: 'EXPIRED' } })
    await runtime.service.confirmShown({ requestId: warning.requestId })
    await runtime.service.answer({ requestId: warning.requestId, choice: 'cancel', remember: false })
    expect(await decision).toEqual({ decision: 'cancel', remember: false })
    expect(runtime.activeWork?.()).toContainEqual({ label: '客服截图', count: 1, mayCost: false, unsaved: true })
  })

  it('asks about a new image even when unsaved text was shown, then accepts one informed quit', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    await runtime.service.reportUnsaved({ boardCount: 0, supportDraft: 'text' })
    const decision = askUiCloseChoice({ runningTaskCount: 1 })
    const { requestId } = lastAsked()
    await runtime.service.reportUnsaved({ boardCount: 0, supportDraft: 'both' })
    await runtime.service.answer({ requestId, choice: 'quit', remember: false })
    expect(lastAsked()).toMatchObject({ supportDraft: 'both', runningTaskCount: 0 })
    await runtime.service.reportUnsaved({ boardCount: 0, supportDraft: 'screenshot' })
    await runtime.service.answer({ requestId: lastAsked().requestId, choice: 'quit', remember: true })
    expect(await decision).toEqual({ decision: 'quit', remember: true })
    expect(active.events).toHaveLength(2)
  })

  it('never blocks hiding, cancelling or quitting with only saved text', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    for (const choice of ['background', 'cancel', 'quit'] as const) {
      await runtime.service.reportUnsaved({ boardCount: 0 })
      const decision = askUiCloseChoice({ runningTaskCount: 0 })
      const { requestId } = lastAsked()
      await runtime.service.reportUnsaved({ boardCount: 0, supportDraft: choice === 'quit' ? 'text' : 'screenshot' })
      if (choice === 'quit') await runtime.service.reportUnsaved({ boardCount: 0 })
      await runtime.service.answer({ requestId, choice, remember: false })
      expect(await decision).toEqual({ decision: choice === 'background' ? 'hide' : choice, remember: false })
    }
    expect(active.events).toHaveLength(3)
  })

  it('hands back an unshown second question even when the initial question was acknowledged', async () => {
    active = fixture()
    const { runtime, lastAsked } = active
    const decision = askUiCloseChoice({ runningTaskCount: 0 })
    const { requestId } = lastAsked()
    await runtime.service.confirmShown({ requestId })
    await vi.advanceTimersByTimeAsync(closePromptShownBudgetMs)
    await runtime.service.reportUnsaved({ boardCount: 0, supportDraft: 'screenshot' })
    await runtime.service.answer({ requestId, choice: 'quit', remember: false })
    expect(await runtime.service.confirmShown({ requestId })).toMatchObject({ ok: false })
    await vi.advanceTimersByTimeAsync(closePromptShownBudgetMs)
    expect(await decision).toBeNull()
    expect(active.events.at(-1)).toEqual({ type: 'close-withdrawn', requestId: lastAsked().requestId })
  })

  it('keeps support drafts distinct from boards and running tasks and clears them on reload', async () => {
    active = fixture()
    const { runtime, lastAsked, contents } = active
    await runtime.service.reportUnsaved({ boardCount: 2, supportDraft: 'both' })
    const work = runtime.activeWork?.() ?? []
    const prompt = buildUnfinishedRestartWorkPrompt([], work)
    expect(prompt?.detail).toContain('2 个画布')
    expect(prompt?.detail).toContain('客服截图')
    expect(prompt?.detail).toContain('文字')
    void askUiCloseChoice({ runningTaskCount: 1 + work.reduce((total, item) => total + item.count, 0) })
    expect(lastAsked()).toMatchObject({ runningTaskCount: 1, unsavedBoardCount: 2, supportDraft: 'both' })
    dismissUiCloseChoice()
    contents.emit('did-navigate')
    expect(runtime.activeWork?.().some(({ count }) => count > 0)).toBe(false)
  })

  it('accepts only the state of a support draft, never its content', () => {
    active = fixture()
    const parse = closeWindowDomain.methods.reportUnsaved.input
    if (typeof parse !== 'function') throw new Error('missing validator')
    expect(parse({ boardCount: 0 })).toEqual({ boardCount: 0 })
    for (const supportDraft of ['text', 'screenshot', 'both']) {
      expect(parse({ boardCount: 0, supportDraft })).toEqual({ boardCount: 0, supportDraft })
    }
    for (const invalid of [{ supportDraft: 'other' }, { screenshot: 'private' }, { supportDraft: {} }, { boardCount: -1 }]) {
      expect(() => parse({ boardCount: 0, ...invalid })).toThrow()
    }
  })

  it('leaves the native question in place once the new interface is gone', async () => {
    active = fixture()
    const asked = askUiCloseChoice({ runningTaskCount: 0 })
    active.runtime.dispose?.()
    expect(await asked).toEqual({ decision: 'cancel' })
    expect(await askUiCloseChoice({ runningTaskCount: 0 })).toBeNull()
  })
})
