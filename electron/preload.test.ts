import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { ipcEventChannels, ipcInvokeChannels, type XingmangApi } from './ipc-contract'
import { accelerationBonusCode } from './acceleration-contract'

function preloadSource() {
  const file = path.join(__dirname, 'preload.ts')
  const sourceText = fs.readFileSync(file, 'utf8')
  return { sourceText, source: ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true) }
}

describe('main-window sandbox preload', () => {
  it('keeps both literal channel inventories aligned with the IPC contract', () => {
    const { source, sourceText } = preloadSource()
    const tables: Record<string, Record<string, string>> = {}
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.initializer
        && ['ipcInvokeChannels', 'ipcEventChannels'].includes(node.name.getText(source))) {
        let expression: ts.Expression = node.initializer
        while (ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression
        if (!ts.isObjectLiteralExpression(expression)) throw new Error('Unexpected channel table')
        tables[node.name.getText(source)] = Object.fromEntries(expression.properties.map((property) => {
          if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.initializer)) {
            throw new Error('Unexpected channel property')
          }
          return [property.name.getText(source), property.initializer.text]
        }))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    expect(tables.ipcInvokeChannels).toEqual(ipcInvokeChannels)
    expect(tables.ipcEventChannels).toEqual(ipcEventChannels)
    const compiled = ts.transpileModule(sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    expect(compiled).not.toMatch(/require\(["']\.\//)
  })

  it('forwards the selected desktop account and preserves the argument-free key sync', async () => {
    const invoke = vi.fn(async () => ({ ready: [], failed: [] }))
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    const request = { target: 'claudeDesktop', siteId: 'solov-api', userId: 42 } as const
    await bridge!.syncManagedCliKeys(request)
    await bridge!.syncManagedCliKeys()
    expect(invoke.mock.calls).toEqual([['account:sync-managed-cli-keys', request], ['account:sync-managed-cli-keys']])
  })

  it('refreshes network location with a dedicated argument-free invocation', async () => {
    const network = { publicIp: '203.0.113.9', countryCode: 'JP' }
    const invoke = vi.fn(async () => network)
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    await expect(bridge!.refreshNetworkLocation()).resolves.toBe(network)
    expect(invoke.mock.calls).toEqual([['system:refresh-network-location']])
  })

  it('subscribes to account usage hints without invoking privileges and removes its own listener', () => {
    const handlers = new Map<string, (_event: unknown, payload: unknown) => void>()
    let bridge: XingmangApi | undefined
    const ipcRenderer = {
      invoke: vi.fn(),
      on: vi.fn((channel: string, handler: (_event: unknown, payload: unknown) => void) => { handlers.set(channel, handler) }),
      removeListener: vi.fn((channel: string, handler: unknown) => {
        if (handlers.get(channel) === handler) handlers.delete(channel)
      }),
    }
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    const listener = vi.fn()
    const unsubscribe = bridge!.onAccountUsageChanged(listener)
    handlers.get('account:usage-changed')?.({ sender: 'must-not-leak' }, { scope: 'api-account:7' })
    expect(listener.mock.calls).toEqual([[{ scope: 'api-account:7' }]])
    expect(ipcRenderer.invoke).not.toHaveBeenCalled()
    unsubscribe()
    expect(handlers.size).toBe(0)
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('account:usage-changed', expect.any(Function))
  })

  it('preserves the selected source on password recovery IPC calls', async () => {
    const invoke = vi.fn(async () => undefined)
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    await bridge!.sendPasswordResetCode('member@example.test', 'solov')
    await bridge!.resetPassword({ email: 'member@example.test', token: 'test-code' }, 'solov-api')
    expect(invoke.mock.calls).toEqual([
      ['account:send-reset-code', 'member@example.test', 'solov'],
      ['account:reset-password', { email: 'member@example.test', token: 'test-code' }, 'solov-api'],
    ])
  })

  it('forwards the account and redemption code through the sandbox without adding a duration parameter', async () => {
    const result = { status: 'redeemed', addedSeconds: 600 }
    const invoke = vi.fn(async () => result)
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    await expect(bridge!.redeemAccelerationCode('api-account:7', accelerationBonusCode)).resolves.toBe(result)
    expect(invoke.mock.calls).toEqual([['acceleration:redeem-code', 'api-account:7', accelerationBonusCode]])
  })

  // 已知31：更新页「确认重启安装」要主进程先看有没有工具在装。少转这个参数，主进程就不问、直接重启。
  it('forwards the update install options and adds no empty trailing argument', async () => {
    const invoke = vi.fn(async () => ({ accepted: true }))
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    await bridge!.installUpdate()
    await bridge!.installUpdate({ askIfInstalling: true })
    expect(invoke.mock.calls).toEqual([
      ['update:install'],
      ['update:install', { askIfInstalling: true }],
    ])
  })

  // 磁盘不够时更新页和「必须更新」那层提示上的「仍要下载」带 ignoreDiskSpace。少转这个
  // 参数，主进程照旧先查磁盘、照旧拦下，那颗按钮就永远没有效果。
  it('forwards the update download options and adds no empty trailing argument', async () => {
    const invoke = vi.fn(async () => ({ phase: 'downloading' }))
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    await bridge!.downloadUpdate()
    await bridge!.downloadUpdate({ ignoreDiskSpace: true })
    expect(invoke.mock.calls).toEqual([
      ['update:download'],
      ['update:download', { ignoreDiskSpace: true }],
    ])
  })

  // 第四个参数是用户看过冲突提示后按下的「仍然连接」。少转一个，主进程只会
  // 再拒一次同一个冲突，那颗按钮就永远没有效果。
  it('carries the conflict override across the sandbox and adds no empty trailing arguments', async () => {
    const invoke = vi.fn(async () => ({ phase: 'active' }))
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })
    await bridge!.startAcceleration('xm-account:7', 'system-proxy')
    await bridge!.startAcceleration('xm-account:7', 'system-proxy', 'jp-01')
    await bridge!.startAcceleration('xm-account:7', 'system-proxy', 'jp-01', true)
    await bridge!.startAcceleration('xm-account:7', 'tun', undefined, true)
    expect(invoke.mock.calls).toEqual([
      ['acceleration:start', 'xm-account:7', 'system-proxy'],
      ['acceleration:start', 'xm-account:7', 'system-proxy', 'jp-01'],
      ['acceleration:start', 'xm-account:7', 'system-proxy', 'jp-01', true],
      ['acceleration:start', 'xm-account:7', 'tun', undefined, true],
    ])
  })

  it('forwards addMediaToCanvasProject and subscribes/unsubscribes onAiAssetsChanged cleanly', async () => {
    const handlers = new Map<string, (_event: unknown, payload: unknown) => void>()
    const added = {
      projectId: '11111111-1111-4111-8111-111111111111',
      projectName: '分镜项目',
      created: false,
      assetId: 'b'.repeat(43),
      mediaType: 'video' as const,
    }
    const ipcRenderer = {
      invoke: vi.fn(async () => added),
      on: vi.fn((channel: string, handler: (_event: unknown, payload: unknown) => void) => { handlers.set(channel, handler) }),
      removeListener: vi.fn((channel: string, handler: unknown) => {
        if (handlers.get(channel) === handler) handlers.delete(channel)
      }),
    }
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })

    const request = { mediaType: 'video' as const, assetId: 'a'.repeat(43), projectId: added.projectId }
    await expect(bridge!.addMediaToCanvasProject(request)).resolves.toEqual(added)
    expect(ipcRenderer.invoke.mock.calls).toEqual([['canvas:add-project-media', request]])

    const listener = vi.fn()
    const unsubscribe = bridge!.onAiAssetsChanged(listener)
    handlers.get('ai-assets:changed')?.({ sender: 'stripped' }, { mediaType: 'video', reason: 'imported', assetId: added.assetId })
    expect(listener.mock.calls).toEqual([[{ mediaType: 'video', reason: 'imported', assetId: added.assetId }]])
    unsubscribe()
    expect(handlers.size).toBe(0)
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('ai-assets:changed', expect.any(Function))
  })

  it('forwards all 6 streaming media IPC methods through the sandbox without mutating arguments', async () => {
    const invoke = vi.fn(async () => ({ ok: true }))
    let bridge: XingmangApi | undefined
    const compiled = ts.transpileModule(preloadSource().sourceText, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    vm.runInNewContext(compiled, {
      exports: {},
      require: (name: string) => {
        if (name !== 'electron') throw new Error('Sandbox cannot load runtime modules')
        return { ipcRenderer: { invoke }, contextBridge: { exposeInMainWorld: (_name: string, api: XingmangApi) => { bridge = api } } }
      },
    })

    const range = { assetId: 'a'.repeat(43), start: 0, end: 1024 }
    const chunk = { sessionId: '11111111-1111-4111-8111-111111111111', position: 0, bytes: new Uint8Array([1, 2]) }
    const videoProject = { projectKey: 'proj-1', name: '短片', project: { version: 1, shots: [] } }
    await bridge!.readAiVideoClipRange(range)
    await bridge!.readVideoStudioMusicRange(range)
    await bridge!.beginVideoStudioExport()
    await bridge!.writeVideoStudioExportChunk(chunk)
    await bridge!.finishVideoStudioExport(chunk.sessionId)
    await bridge!.abortVideoStudioExport(chunk.sessionId)
    await bridge!.openVideoProjectInCanvas(videoProject)

    expect(invoke.mock.calls).toEqual([
      ['video:read-clip-range', range],
      ['video-studio:read-music-range', range],
      ['video-studio:begin-export'],
      ['video-studio:write-export-chunk', chunk],
      ['video-studio:finish-export', chunk.sessionId],
      ['video-studio:abort-export', chunk.sessionId],
      ['canvas:open-video-project', videoProject],
    ])
  })
})
