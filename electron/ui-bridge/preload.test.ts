import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { uiBridgeEventChannels, uiBridgeInvokeChannels, type XingmangUiApi } from './contract'

function preloadSource() {
  const file = path.join(__dirname, 'preload.ts')
  const sourceText = fs.readFileSync(file, 'utf8')
  return { sourceText, source: ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true) }
}

function loadPreloadInSandbox() {
  const { sourceText } = preloadSource()
  const compiled = ts.transpileModule(sourceText, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const invoke = vi.fn(async () => ({ ok: true, data: {} }))
  const listeners = new Map<string, (_event: unknown, payload: unknown) => void>()
  const on = vi.fn((channel: string, handler: (_event: unknown, payload: unknown) => void) => {
    listeners.set(channel, handler)
  })
  const removeListener = vi.fn((channel: string, handler: unknown) => {
    if (listeners.get(channel) === handler) listeners.delete(channel)
  })
  const exposed: Record<string, unknown> = {}

  vm.runInNewContext(compiled, {
    exports: {},
    require(name: string) {
      if (name !== 'electron') throw new Error(`Sandbox preload cannot import ${name}`)
      return {
        ipcRenderer: { invoke, on, removeListener },
        contextBridge: {
          exposeInMainWorld(key: string, api: unknown) {
            exposed[key] = api
          },
        },
      }
    },
  })

  return {
    compiled,
    invoke,
    listeners,
    on,
    removeListener,
    exposed,
    api: exposed.xingmangUi as XingmangUiApi,
  }
}

describe('1.0 UI bridge sandbox preload', () => {
  it('keeps literal channel tables aligned with contract and omits local runtime imports', () => {
    const { source, sourceText } = preloadSource()
    const tables: Record<string, Record<string, string>> = {}
    function visit(node: ts.Node): void {
      if (
        ts.isVariableDeclaration(node)
        && node.initializer
        && ['uiBridgeInvokeChannels', 'uiBridgeEventChannels'].includes(node.name.getText(source))
      ) {
        let expression: ts.Expression = node.initializer
        while (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression
        if (!ts.isObjectLiteralExpression(expression)) throw new Error('Unexpected channel table literal')
        tables[node.name.getText(source)] = Object.fromEntries(
          expression.properties.map((property) => {
            if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.initializer)) {
              throw new Error('Unexpected channel entry literal')
            }
            return [property.name.getText(source), property.initializer.text]
          }),
        )
      }
      ts.forEachChild(node, visit)
    }
    visit(source)

    expect(tables.uiBridgeInvokeChannels).toEqual(uiBridgeInvokeChannels)
    expect(tables.uiBridgeEventChannels).toEqual(uiBridgeEventChannels)

    const compiled = ts.transpileModule(sourceText, {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText
    expect(compiled).not.toMatch(/require\(["']\.\.?\//)
  })

  it('exposes only window.xingmangUi and never exposes window.xingmang or window.xingmangPlatform', () => {
    const { exposed } = loadPreloadInSandbox()
    expect(Object.keys(exposed)).toEqual(['xingmangUi'])
    expect(exposed.xingmang).toBeUndefined()
    expect(exposed.xingmangPlatform).toBeUndefined()
  })

  it('forwards invoke calls cleanly without appending empty undefined arguments', async () => {
    const { api, invoke } = loadPreloadInSandbox()
    await api.window.getState()
    await api.window.reportReady({ busy: false, work: [] })
    await api.account.getSession()
    await api.account.login({ identifier: 'u', loginPassword: 'secret-pass' })
    await api.billing.getBalance()
    await api.billing.topup.listTopupOrders()
    await api.billing.topup.listTopupOrders({ page: 1, pageSize: 20 })
    await api.billing.subscription.purchaseWithBalance({ planId: 9 })
    await api.chat.listProviders()
    await api.chat.listProviders({ includeUnverified: true })
    await api.chat.sendMessage({ conversationId: 'conv-1', clientRequestId: '6f3d1c2a-0b7e-4c55-9a0e-1d2f3a4b5c6d', text: '你好' })

    expect(invoke.mock.calls).toEqual([
      [uiBridgeInvokeChannels.windowGetState],
      [uiBridgeInvokeChannels.windowReportReady, { busy: false, work: [] }],
      [uiBridgeInvokeChannels.accountGetSession],
      [uiBridgeInvokeChannels.accountLogin, { identifier: 'u', loginPassword: 'secret-pass' }],
      [uiBridgeInvokeChannels.billingGetBalance],
      [uiBridgeInvokeChannels.billingTopupListTopupOrders],
      [uiBridgeInvokeChannels.billingTopupListTopupOrders, { page: 1, pageSize: 20 }],
      [uiBridgeInvokeChannels.billingSubscriptionPurchaseWithBalance, { planId: 9 }],
      [uiBridgeInvokeChannels.chatListProviders],
      [uiBridgeInvokeChannels.chatListProviders, { includeUnverified: true }],
      [uiBridgeInvokeChannels.chatSendMessage, { conversationId: 'conv-1', clientRequestId: '6f3d1c2a-0b7e-4c55-9a0e-1d2f3a4b5c6d', text: '你好' }],
    ])
  })

  it('subscribes to each domain event stream without leaking IpcRendererEvent and removes listeners on unsubscribe', () => {
    const { api, listeners, removeListener } = loadPreloadInSandbox()
    const accountListener = vi.fn()
    const billingListener = vi.fn()
    const chatListener = vi.fn()
    const windowListener = vi.fn()

    const unsubs = [
      api.account.subscribe(accountListener),
      api.billing.subscribe(billingListener),
      api.chat.subscribe(chatListener),
      api.window.subscribe(windowListener),
    ]

    listeners.get(uiBridgeEventChannels.accountEvent)?.({ sender: 'stripped' }, { type: 'account-scope-reset', sessionRevision: 2, lease: null })
    listeners.get(uiBridgeEventChannels.billingEvent)?.({ sender: 'stripped' }, { type: 'balance-changed', sessionRevision: 2, balance: { displayAmount: 5 } })
    listeners.get(uiBridgeEventChannels.chatEvent)?.({ sender: 'stripped' }, { type: 'turn-stopped', sessionRevision: 2, conversationId: 'c1', turnId: 't1' })
    listeners.get(uiBridgeEventChannels.windowEvent)?.({ sender: 'stripped' }, { type: 'state-changed', state: { platform: 'windows', maximized: true, theme: 'dark' } })

    expect(accountListener).toHaveBeenCalledExactlyOnceWith({ type: 'account-scope-reset', sessionRevision: 2, lease: null })
    expect(billingListener).toHaveBeenCalledExactlyOnceWith({ type: 'balance-changed', sessionRevision: 2, balance: { displayAmount: 5 } })
    expect(chatListener).toHaveBeenCalledExactlyOnceWith({ type: 'turn-stopped', sessionRevision: 2, conversationId: 'c1', turnId: 't1' })
    expect(windowListener).toHaveBeenCalledExactlyOnceWith({ type: 'state-changed', state: { platform: 'windows', maximized: true, theme: 'dark' } })

    for (const unsub of unsubs) unsub()
    expect(listeners.size).toBe(0)
    expect(removeListener).toHaveBeenCalledTimes(4)
  })
})
