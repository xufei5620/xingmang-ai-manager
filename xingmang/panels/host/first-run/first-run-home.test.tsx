import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { FirstRunInstallState, FirstRunSnapshot } from '../../../core/first-run-contract'
import { readInstallView } from '../../pages/first-run/install-copy'
import { InstallMark } from '../../pages/first-run/InstallMark'
import type { InstallView } from '../../pages/first-run/types'
import { createChatSession, emptyChatState, type ChatSessionState } from '../chat/chat-session'
import { HostHome } from '../chat/HostHome'
import { emptyChoice, toComposerProvider } from '../chat/provider-options'
import { createFakeBridge, createFakeProvider } from '../fake-bridge'
import { defaultHostHeroPreferences } from '../host-state'
import { hasPageDraft } from '../page-drafts'
import { HostPendingMessage } from './HostPendingMessage'
import { createPendingControl } from './pending-control'
import { markUnfinishedInstall, restartComputer, type FirstRunHome } from './use-first-run'

// 静态渲染不会执行布局效果。只在检查离开提醒时填入改原话的那个输入框、接上登记和卸载。
const editing = vi.hoisted(() => ({
  fields: new Map<string, string>(),
  cleanup: [] as Array<() => void>,
}))

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>()
  return {
    ...react,
    useState(initial: unknown) {
      return react.useState(typeof initial === 'string' ? editing.fields.get(initial) ?? initial : initial)
    },
    useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      if (!editing.fields.size) return react.useLayoutEffect(effect, deps)
      const stop = effect()
      if (stop) editing.cleanup.push(stop)
    },
  }
})

const { bridge } = createFakeBridge()
const chat = createChatSession({ chat: bridge.chat, createId: () => 'id', now: () => new Date(0), notify: () => undefined })
const missing = toComposerProvider(createFakeProvider('codex', { availability: 'not-installed', models: [], permissionSupport: { supported: false } }))
const state: ChatSessionState = { ...emptyChatState, catalog: 'ready', providers: [missing], providerId: 'codex', homeText: '做周报' }

function homeOf(install: InstallView, pendingSend: object = { phase: 'none', draft: null }): FirstRunHome {
  const phase = install.status === 'ready' ? 'ready' : install.status === 'missing' ? 'idle' : 'installing-tool'
  const snapshot = {
    defaultTool: { effectiveProviderId: 'codex', showInstallAction: false, notice: null }, installState: { phase, retryable: false }, pendingSend, upgradeNotice: { visible: false },
  } as unknown as FirstRunSnapshot
  const control = createPendingControl({ firstRun: {} as never, chat, getSnapshot: () => snapshot, notify() {}, onOpenConversation() {}, onOpenPending() {}, onLeavePending() {} })
  return { snapshot, control, target: { id: 'codex', name: 'Codex', logo: 'openai' }, notice: install, install, actions: { onInstall: () => undefined }, balance: undefined }
}

const waiting = {
  pendingSendId: 'p1', phase: 'queued-for-install', canEdit: true, dispatchedConversationId: null, failureCode: null, actionHint: 'none',
  draft: { providerId: 'codex', text: '做周报', attachmentIds: [], skillIds: [], folderId: null },
}

function drawHome(firstRun: FirstRunHome | null, current = state): string {
  return renderToStaticMarkup(
    <HostHome chat={chat} state={current} firstRun={firstRun} platform="windows" openFeatures={new Set()} dark={false} hero={defaultHostHeroPreferences} onHeroChange={() => undefined} onOpenConversation={() => undefined} onOpenPending={() => undefined} onNotify={() => undefined} onOpenTeamwork={() => undefined} onOpenAgents={() => undefined} onOpenSkills={() => undefined} />,
  )
}

function sendButton(html: string): string {
  return /<button[^>]*composer-send[^>]*>/.exec(html)?.[0] ?? ''
}

function drawPending(home: FirstRunHome, accountScope = {}): string {
  return renderToStaticMarkup(
    <HostPendingMessage accountScope={accountScope} home={home} chat={chat} state={state} platform="windows" openFeatures={new Set()} header={{ back: { label: '首页', shortcut: 'Alt ←', onBack: () => undefined } }} onRecharge={() => undefined} onOpenConversation={() => undefined} />,
  )
}

function preparing(patch: Partial<FirstRunInstallState>): FirstRunHome {
  const home = homeOf({ status: 'queued' }, { ...waiting, phase: patch.phase === 'failed' ? 'paused-on-install-failed' : 'queued-for-install' })
  const installState = { ...home.snapshot.installState, providerId: 'codex', ...patch }
  const install = readInstallView(installState, false)!
  return { ...home, snapshot: { ...home.snapshot, installState }, install, notice: install }
}

describe('the home page during the first run', () => {
  it('keeps the account reason on the tool selector when the catalog goes offline', () => {
    const home = homeOf({ status: 'failed', failure: 'unknown', actionHint: 'topup', percent: null })
    const installState = { ...home.snapshot.installState, phase: 'failed', providerId: 'codex', actionHint: 'topup' } as const
    const shown = markUnfinishedInstall({ snapshot: { ...home.snapshot, installState } }, { ...missing, unavailable: true })
    expect(shown.stateLabel).toBe('余额不足')
  })

  it('stays as it was while the guide is not connected', () => {
    const html = drawHome(null)
    expect(sendButton(html)).toContain('disabled')
    expect(html).toContain('Codex 未安装')
    expect(html).not.toContain('正在安装')
  })

  it('lets the customer send while the tool is still being installed', () => {
    const html = drawHome(homeOf({ status: 'installing', stage: 'download', percent: 36 }))
    expect(sendButton(html)).not.toContain('disabled')
    expect(html).toContain('正在安装 Codex')
    expect(html).not.toContain('Codex 未安装')
  })

  it('keeps the message waiting while the installed tool is being configured', () => {
    const home = preparing({ phase: 'verifying', step: 'configure' })
    expect(markUnfinishedInstall(home, missing)).toEqual({ ...missing, stateLabel: '正在配置' })
    const bar = drawHome(home)
    expect(sendButton(bar)).not.toContain('disabled')
    const card = drawPending(home)
    for (const html of [bar, card, renderToStaticMarkup(<InstallMark name="Codex" view={home.install} />)]) {
      expect(html).toContain('正在配置')
      expect(html).not.toMatch(/正在安装|已就绪|正在发送/)
    }
    expect(card).toContain('完成后自动发送')
  })

  it('does not promise automatic dispatch while the customer is editing the paused text', () => {
    const home = preparing({ phase: 'failed', actionHint: 'configure-tool', failureKind: 'unknown', retryable: true, customerMessage: '请重试配置。' })
    const pendingSend = { ...home.snapshot.pendingSend, phase: 'editing' } as const
    const html = drawPending({ ...home, snapshot: { ...home.snapshot, pendingSend } })
    expect(html).toContain('修改内容')
    expect(html).not.toContain('成功后自动发送')
  })

  it('keeps the save requirement visible while configuration is running during an edit', () => {
    const home = preparing({ phase: 'verifying', step: 'configure' })
    const pendingSend = { ...home.snapshot.pendingSend, phase: 'editing' } as const
    const html = drawPending({ ...home, snapshot: { ...home.snapshot, pendingSend } })
    expect(html).toContain('保存后')
    expect(html).not.toContain('完成后自动发送')
  })

  it('offers a catalog recheck instead of another installation after setup', () => {
    const home = preparing({ phase: 'failed', catalogUnavailable: true, actionHint: 'configure-tool', failureKind: 'unknown', retryable: false, customerMessage: '暂时未能读取模型列表。' })
    for (const html of [drawHome(home), drawPending(home), renderToStaticMarkup(<InstallMark name="Codex" view={home.install} />)]) {
      expect(html).toContain('模型列表')
      expect(html).not.toMatch(/安装未完成|配置未完成|已就绪/)
    }
    expect(drawHome(home)).toContain('重新检测')
    expect(drawHome(home)).toContain('检测成功后自动发送等待中的消息')
  })

  it('keeps sending blocked even if the tool list already has models for the unconfigured tool', () => {
    const home = preparing({ phase: 'failed', actionHint: 'configure-tool', failureKind: 'unknown', retryable: true })
    const installed = toComposerProvider(createFakeProvider('codex'))
    const choices = { codex: { ...emptyChoice, modelId: installed.models[0].id, permissionMode: 'ask' as const } }
    const current = { ...state, providers: [installed], choices }
    expect(sendButton(drawHome(null, current))).not.toContain('disabled')
    const html = drawHome(home, current)
    expect(sendButton(html)).toContain('Codex 配置未完成')
    expect(sendButton(html)).toContain('disabled')
  })

  it.each([
    [true, '重试配置', '请稍后重试。'],
    [false, '重新检测', '请先检查文件夹权限。'],
  ] as const)('explains a configuration failure on the home page, waiting card and sidebar (retryable=%s)', (retryable, label, customerMessage) => {
    const home = preparing({ phase: 'failed', actionHint: 'configure-tool', failureKind: 'unknown', retryable, customerMessage })
    const bar = drawHome(home)
    const card = drawPending(home)
    for (const html of [bar, card, renderToStaticMarkup(<InstallMark name="Codex" view={home.install} />)]) {
      expect(html).toContain('Codex 配置未完成')
      expect(html).not.toMatch(/未安装|安装未完成|已就绪|服务暂时不可用/)
    }
    for (const html of [bar, card]) {
      expect(html).toContain(customerMessage.slice(0, -1))
      expect(html).toContain(`>${label}</button>`)
    }
    expect(sendButton(bar)).toContain('Codex 配置未完成')
    expect(sendButton(bar)).toContain('disabled')
    expect(card).toContain('未发送')
    expect(card).toContain('成功后自动发送')
    expect(bar).toContain(retryable ? '配置成功后自动发送等待中的消息' : '检测成功后自动发送等待中的消息')
  })

  it('asks for review when the pending message has an unsubmitted addition and explains how it is sent on the card', () => {
    const home = preparing({ phase: 'failed', actionHint: 'configure-tool', retryable: true })
    home.control.setAddition('再加一项未定的要求')
    const bar = drawHome(home)
    expect(bar).toContain('请先核对补充要求')
    expect(bar).not.toContain('再加一项未定的要求')
    expect(bar).toContain('请先核对补充要求，配置成功后自动发送等待中的消息')
    expect(drawPending(home)).toContain('配置成功后自动发送这条消息和补充要求')
  })

  it('does not promise automatic dispatch on home for an absent, edited, failed or unrelated message', () => {
    const home = preparing({ phase: 'failed', actionHint: 'configure-tool', retryable: true })
    for (const phase of ['none', 'editing', 'dispatch-failed', 'dispatched', 'withdrawn'] as const) {
      const pendingSend = { ...home.snapshot.pendingSend, phase }
      expect(drawHome({ ...home, snapshot: { ...home.snapshot, pendingSend } })).not.toContain('成功后自动发送')
    }
    const claude = toComposerProvider(createFakeProvider('claude', { availability: 'not-installed' }))
    const otherInstalls = [{ ...home.snapshot.installState, providerId: 'claude' }]
    const html = drawHome({ ...home, snapshot: { ...home.snapshot, otherInstalls } }, { ...state, providerId: 'claude', providers: [missing, claude] })
    expect(html).toContain('重试配置')
    expect(html).not.toContain('成功后自动发送')
  })

  it('offers a manual resend with configuration and keeps the addition field after a dispatch failure', () => {
    const html = drawPending(homeOf({ status: 'ready' }, { ...waiting, phase: 'dispatch-failed', failureCode: 'TOOL_NOT_CONFIGURED' }))
    for (const text of ['配置未完成', '先重新配置', '重新发送', '补充要求', '做周报']) expect(html).toContain(text)
    expect(html).not.toMatch(/服务暂时不可用|已就绪|正在发送/)
  })

  it('says only once that the picked tool is not installed, in the line that can install it', () => {
    const html = drawHome(homeOf({ status: 'missing' }))
    expect(html).toContain('本机尚未安装 Codex')
    expect(html).not.toContain('Codex 未安装</div>')
  })

  it('shows the way back to a message that is still waiting', () => {
    expect(drawHome(homeOf({ status: 'queued' }, waiting))).toContain('有一条消息等待发送')
  })

  it('offers a button for restarting the computer only when the app can do it', () => {
    const html = drawHome(homeOf({ status: 'restart' }))
    expect(html).toContain('需要重启电脑')
    expect(html).not.toContain('立即重启')
    const home = homeOf({ status: 'restart' })
    expect(drawHome({ ...home, actions: { ...home.actions, onRestart: () => undefined } })).toContain('立即重启')
  })

  it('says why the computer did not restart, and nothing when the customer said no', async () => {
    const said: string[] = []
    const notify = (text: string) => { said.push(text) }
    await restartComputer({ restartComputer: async () => ({ ok: true, data: { restarting: false } }) }, notify)
    expect(said).toEqual([])
    await restartComputer({ restartComputer: async () => ({ ok: false, error: { code: 'RESTART_FAILED', customerMessage: '没能重启电脑，请从系统菜单里重启', retryable: true } }) }, notify)
    await restartComputer({ restartComputer: async () => { throw new Error('closed') } }, notify)
    expect(said).toEqual(['没能重启电脑，请从系统菜单里重启', '没能重启电脑，请从系统菜单里重启'])
  })

  it.each([
    ['做周报', '  ', false],
    ['改成月报', '', true],
    ['做周报', '按日期排序', true],
    ['改成月报', '按日期排序', true],
  ] as const)('checks the pending edit "%s" and addition "%s" only while mounted', (text, extra, dirty) => {
    const scope = {}
    editing.fields.set(waiting.draft.text, text)
    const home = homeOf({ status: 'queued' }, { ...waiting, phase: 'editing' })
    home.control.setAddition(extra)
    try {
      drawPending(home, scope)
      expect(hasPageDraft(scope)).toBe(dirty)
      expect(hasPageDraft({})).toBe(false)
    } finally {
      editing.fields.clear()
      for (const stop of editing.cleanup.splice(0)) stop()
    }
    expect(hasPageDraft(scope)).toBe(false)
  })

  it('draws the waiting message as a conversation and nothing once it is gone', () => {
    const html = drawPending(homeOf({ status: 'installing', stage: 'download', percent: 36 }, { ...waiting, draft: { ...waiting.draft, skillIds: ['PDF 处理'] } }))
    expect(html).toContain('做周报')
    expect(html).toContain('PDF 处理')
    expect(html).toContain('撤回')
    expect(html).toContain('补充要求')
    expect(drawPending(homeOf({ status: 'ready' }, { ...waiting, phase: 'dispatched' }))).toBe('')
  })
})
