import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { FirstRunSnapshot } from '../../../core/first-run-contract'
import type { InstallView } from '../../pages/first-run/types'
import { createChatSession, emptyChatState, type ChatSessionState } from '../chat/chat-session'
import { HostHome } from '../chat/HostHome'
import { toComposerProvider } from '../chat/provider-options'
import { createFakeBridge, createFakeProvider } from '../fake-bridge'
import { defaultHostHeroPreferences } from '../host-state'
import { hasPageDraft } from '../page-drafts'
import { HostPendingMessage } from './HostPendingMessage'
import { createPendingControl } from './pending-control'
import { restartComputer, type FirstRunHome } from './use-first-run'

// 静态渲染不会执行布局效果。只在检查离开提醒时填入两个输入框、接上登记和卸载。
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

function drawHome(firstRun: FirstRunHome | null): string {
  return renderToStaticMarkup(
    <HostHome chat={chat} state={state} firstRun={firstRun} platform="windows" openFeatures={new Set()} dark={false} hero={defaultHostHeroPreferences} onHeroChange={() => undefined} onOpenConversation={() => undefined} onOpenPending={() => undefined} onNotify={() => undefined} onOpenTeamwork={() => undefined} onOpenAgents={() => undefined} onOpenSkills={() => undefined} />,
  )
}

function sendButton(html: string): string {
  return /<button[^>]*composer-send[^>]*>/.exec(html)?.[0] ?? ''
}

describe('the home page during the first run', () => {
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

  function draw(home: FirstRunHome, accountScope = {}): string {
    return renderToStaticMarkup(
      <HostPendingMessage accountScope={accountScope} home={home} chat={chat} state={state} platform="windows" openFeatures={new Set()} header={{ back: { label: '首页', shortcut: 'Alt ←', onBack: () => undefined } }} onRecharge={() => undefined} onOpenConversation={() => undefined} />,
    )
  }

  it.each([
    ['做周报', '  ', false],
    ['改成月报', '', true],
    ['做周报', '按日期排序', true],
    ['改成月报', '按日期排序', true],
  ] as const)('checks the pending edit "%s" and addition "%s" only while mounted', (text, extra, dirty) => {
    const scope = {}
    editing.fields.set(waiting.draft.text, text)
    editing.fields.set('', extra)
    try {
      draw(homeOf({ status: 'queued' }, { ...waiting, phase: 'editing' }), scope)
      expect(hasPageDraft(scope)).toBe(dirty)
      expect(hasPageDraft({})).toBe(false)
    } finally {
      editing.fields.clear()
      for (const stop of editing.cleanup.splice(0)) stop()
    }
    expect(hasPageDraft(scope)).toBe(false)
  })

  it('draws the waiting message as a conversation and nothing once it is gone', () => {
    const html = draw(homeOf({ status: 'installing', stage: 'download', percent: 36 }, { ...waiting, draft: { ...waiting.draft, skillIds: ['PDF 处理'] } }))
    expect(html).toContain('做周报')
    expect(html).toContain('PDF 处理')
    expect(html).toContain('撤回')
    expect(html).toContain('补充要求')
    expect(draw(homeOf({ status: 'ready' }, { ...waiting, phase: 'dispatched' }))).toBe('')
  })
})
