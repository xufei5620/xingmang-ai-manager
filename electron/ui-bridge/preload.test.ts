import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { uiBridgeEventChannels, uiBridgeInvokeChannels, type XingmangUiApi } from './contract'
import { uiDomainListChannel, type AnyUiDomainDefinition } from './domains/define'
import { exampleDomain, type ExampleDomainService } from './domains/example.test-support'
import * as registry from './domains/registry'

function preloadSource() {
  const file = path.join(__dirname, 'preload.ts')
  const sourceText = fs.readFileSync(file, 'utf8')
  return { sourceText, source: ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true) }
}

const uiDomainMethodsStart = 'const uiDomainMethods = {'

/** 正式的名单里没有示例领域，用例照接法加一行再跑。 */
function withExampleDomain(sourceText: string): string {
  expect(sourceText).toContain(uiDomainMethodsStart)
  return sourceText.replace(uiDomainMethodsStart, `${uiDomainMethodsStart}\n  example: ['listItems', 'addItem', 'startImport', 'getHelpText'],`)
}

function loadPreloadInSandbox(transform: (sourceText: string) => string = (sourceText) => sourceText) {
  const sourceText = transform(preloadSource().sourceText)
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

  it('lists chat projects for one tool or all tools without passing an account or a directory', async () => {
    const { api, invoke } = loadPreloadInSandbox()
    await api.chat.listProjects({ providerId: 'codex', limit: 10 })
    await api.chat.listProjects()
    expect(invoke.mock.calls).toEqual([
      ['xingmang-ui:chat.listProjects', { providerId: 'codex', limit: 10 }],
      ['xingmang-ui:chat.listProjects'],
    ])
  })

  it('forwards optional status filters and the exact answer seen by the reader', async () => {
    const { api, invoke } = loadPreloadInSandbox()
    const filters = { providerId: 'claude', query: ' 100%_ ' }
    const read = { conversationId: 'conv-1', answeredAt: '2026-12-28T10:11:12.345Z', readSessionId: 'login-1' }
    await api.chat.getConversationStatus()
    await api.chat.getConversationStatus(filters)
    await api.chat.markConversationRead(read)
    await api.chat.markConversationRead({ conversationId: 'conv-2', answeredAt: null, readSessionId: 'login-2' })
    expect(invoke.mock.calls).toEqual([
      ['xingmang-ui:chat.getConversationStatus'],
      ['xingmang-ui:chat.getConversationStatus', filters],
      ['xingmang-ui:chat.markConversationRead', read],
      ['xingmang-ui:chat.markConversationRead', { conversationId: 'conv-2', answeredAt: null, readSessionId: 'login-2' }],
    ])
  })

  it('edits a sidebar project and reselects its folder by ID only', async () => {
    const { api, invoke } = loadPreloadInSandbox()
    const projectId = 'a'.repeat(64)
    await api.chat.updateProject({ projectId, action: 'rename', displayName: '课程' })
    await api.chat.updateProject({ projectId, action: 'pin', providerId: 'codex', pinned: true })
    await api.chat.updateProject({ projectId, action: 'remove', providerId: 'claude' })
    await api.chat.reselectProjectFolder({ projectId })
    expect(invoke.mock.calls).toEqual([
      ['xingmang-ui:chat.updateProject', { projectId, action: 'rename', displayName: '课程' }],
      ['xingmang-ui:chat.updateProject', { projectId, action: 'pin', providerId: 'codex', pinned: true }],
      ['xingmang-ui:chat.updateProject', { projectId, action: 'remove', providerId: 'claude' }],
      ['xingmang-ui:chat.reselectProjectFolder', { projectId }],
    ])
  })

  it('forwards project IDs and partial tool column changes without adding folder or account fields', async () => {
    const { api, invoke } = loadPreloadInSandbox()
    const projectId = 'a'.repeat(64)
    await api.chat.createConversation({ providerId: 'codex', projectId })
    await api.chat.openProjectFolder({ folderId: 'folder-1' })
    await api.chat.openProjectFolder({ projectId })
    await api.chat.getProjectFolderStatus({ projectId })
    await api.chat.getToolColumnPreferences({ providerId: 'claude' })
    await api.chat.updateToolColumnPreferences({ providerId: 'dsh', collapsed: false })
    await api.chat.updateToolColumnPreferences({ providerId: 'codex', order: 'time' })
    expect(invoke.mock.calls).toEqual([
      ['xingmang-ui:chat.createConversation', { providerId: 'codex', projectId }],
      ['xingmang-ui:chat.openProjectFolder', { folderId: 'folder-1' }],
      ['xingmang-ui:chat.openProjectFolder', { projectId }],
      ['xingmang-ui:chat.getProjectFolderStatus', { projectId }],
      ['xingmang-ui:chat.getToolColumnPreferences', { providerId: 'claude' }],
      ['xingmang-ui:chat.updateToolColumnPreferences', { providerId: 'dsh', collapsed: false }],
      ['xingmang-ui:chat.updateToolColumnPreferences', { providerId: 'codex', order: 'time' }],
    ])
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

  it('lists exactly the methods registered for every domain', () => {
    const { source } = preloadSource()
    const listed: Record<string, string[]> = {}
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'uiDomainMethods' && node.initializer) {
        let expression: ts.Expression = node.initializer
        while (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression
        if (!ts.isObjectLiteralExpression(expression)) throw new Error('Unexpected domain method table')
        for (const property of expression.properties) {
          if (!ts.isPropertyAssignment(property) || !ts.isArrayLiteralExpression(property.initializer)) {
            throw new Error('Domain methods must be written as a literal array')
          }
          listed[property.name.getText(source)] = property.initializer.elements.map((element) => {
            if (!ts.isStringLiteral(element)) throw new Error('Domain method names must be string literals')
            return element.text
          }).sort()
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(listed).toEqual(Object.fromEntries(Object.entries<AnyUiDomainDefinition>(registry).map(([id, { methods }]) => [id, Object.keys(methods).sort()])))
  })

  it('binds every domain call and event to the sign-in it was asked for', async () => {
    const { api, invoke, listeners } = loadPreloadInSandbox(withExampleDomain)
    await api.domains.list()
    const domains = api.domains.forSession(4) as unknown as { example: ExampleDomainService }
    expect(Object.keys(domains.example)).toEqual([...Object.keys(exampleDomain.methods), 'subscribe'])
    await domains.example.listItems()
    await domains.example.addItem({ title: '甲' })
    // 换了账号以后，旧页面手里那一份带的还是原来那次登录。
    const next = api.domains.forSession(5) as unknown as { example: ExampleDomainService }
    await next.example.addItem({ title: '乙' })
    await domains.example.addItem({ title: '丙' })
    await (api.domains.forSession(null) as unknown as { example: ExampleDomainService }).example.getHelpText()
    expect(invoke.mock.calls).toEqual([
      [uiDomainListChannel],
      ['xingmang-ui:example.listItems', 4],
      ['xingmang-ui:example.addItem', 4, { title: '甲' }],
      ['xingmang-ui:example.addItem', 5, { title: '乙' }],
      ['xingmang-ui:example.addItem', 4, { title: '丙' }],
      ['xingmang-ui:example.getHelpText', null],
    ])

    const listener = vi.fn()
    const unsubscribe = domains.example.subscribe(listener)
    const deliver = listeners.get('xingmang-ui:example.event')!
    deliver({ sender: 'stripped' }, { type: 'items-changed', sessionRevision: 5, items: [] })
    expect(listener).not.toHaveBeenCalled()
    deliver({ sender: 'stripped' }, { type: 'items-changed', sessionRevision: 4, items: [] })
    expect(listener).toHaveBeenCalledExactlyOnceWith({ type: 'items-changed', sessionRevision: 4, items: [] })
    unsubscribe()
    expect(listeners.size).toBe(0)
  })
})
