import { describe, expect, it } from 'vitest'
import { connectionCheckView, connectionLayerLabels, rewritableKeyProviders } from './connection-check'
import { providerIds, type AppConfigSummary, type ConnectionCheckLayer, type ConnectionCheckResult, type ExternalClientCheckResult, type ProviderConfigSummary, type ProviderId } from '../../../../electron/ipc-contract'
import type { SourceMarkerStorage } from './source-marker'
import { activeProviderIds } from '../../../../electron/catalog'

function memoryStorage(): SourceMarkerStorage {
  const values = new Map<string, string>()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
  }
}

function accountProviderConfig(): ProviderConfigSummary {
  return {
    exists: true,
    hasApiKey: true,
    matchesRelay: true,
    configurationOwnership: 'account',
    baseUrl: 'https://xm.solov.cc/v1',
    actualBaseUrl: 'https://xm.solov.cc/v1',
    model: 'fixture-model',
    apiKeyPreview: 'sk-***',
    dataDirectory: 'C:\\fixture',
    dataDirectoryExists: true,
    files: [],
    updatedAt: null,
  }
}

function config(overrides: Partial<Record<ProviderId, Partial<ProviderConfigSummary>>> = {}): AppConfigSummary {
  const providers = {} as AppConfigSummary['providers']
  for (const provider of providerIds) providers[provider] = { ...accountProviderConfig(), ...overrides[provider] }
  return { workspace: 'C:\\fixture', providers }
}

function result(overrides: Partial<ConnectionCheckResult> = {}): ConnectionCheckResult {
  return {
    provider: 'claude',
    siteId: 'solov',
    ok: false,
    layer: 'credential',
    summary: '密钥被拒绝（HTTP 401）',
    nextStep: '到「账号」页重新登录',
    endpoint: 'https://xm.solov.cc/v1/messages',
    model: 'claude-opus-5',
    detail: null,
    status: 401,
    durationMs: 12,
    checkedAt: '2026-09-18T12:00:00.000Z',
    ...overrides,
  }
}

const layers: ConnectionCheckLayer[] = [
  'unconfigured', 'config', 'network', 'credential', 'quota', 'group', 'model', 'protocol', 'service', 'unknown',
]

describe('connectionCheckView', () => {
  it('shows a success without an endpoint or a follow-up button', () => {
    const view = connectionCheckView(result({
      ok: true,
      layer: 'network',
      summary: '连接正常',
      evidence: '已用 claude-opus-5 发送一次最小请求',
    }))
    expect(view.tone).toBe('ok')
    expect(view.statusLabel).toBe('正常')
    expect(view.target).toBeNull()
    expect(view.endpoint).toBeNull()
    expect(view.body).toContain('claude-opus-5')
  })

  it('repeats what the main process actually did rather than guessing per tool', () => {
    const view = connectionCheckView(result({
      ok: true,
      provider: 'codex',
      layer: 'network',
      summary: '连接正常',
      evidence: '已核对当前账号的可用模型清单，gpt-6-astra 在其中',
    }))
    expect(view.body).toBe('已核对当前账号的可用模型清单，gpt-6-astra 在其中')
  })

  it('sends each failure layer to the page that can fix it', () => {
    expect(connectionCheckView(result({ layer: 'credential' })).target).toBe('account')
    expect(connectionCheckView(result({ layer: 'quota' })).target).toBe('account')
    expect(connectionCheckView(result({ layer: 'group' })).target).toBe('account')
    expect(connectionCheckView(result({ layer: 'model' })).target).toBe('home')
    expect(connectionCheckView(result({ layer: 'config' })).target).toBe('home')
    expect(connectionCheckView(result({ layer: 'unconfigured' })).target).toBe('home')
    expect(connectionCheckView(result({ layer: 'network' })).target).toBe('settings')
    // 网络那一层落在设置的「网络」组，不再停在第一组「外观」。
    expect(connectionCheckView(result({ layer: 'network' })).section).toBe('network')
    expect(connectionCheckView(result({ layer: 'credential' })).section).toBeNull()
    expect(connectionCheckView(result({ layer: 'protocol' })).target).toBe('feedback')
    expect(connectionCheckView(result({ layer: 'unknown' })).target).toBe('feedback')
    // 「反馈与客服」有两个页签：这两层要找客服，落在「留言反馈」，不停在运行日志。
    expect(connectionCheckView(result({ layer: 'protocol' })).section).toBe('form')
    expect(connectionCheckView(result({ layer: 'unknown' })).section).toBe('form')
  })

  it('offers nothing to fix when the service itself is down', () => {
    // 盲点 1：维护期间用户这边没有能做的事，「去处理」与「重新写入密钥」都只会
    // 把人送去改没坏的东西。
    const view = connectionCheckView(result({ layer: 'service', summary: '服务暂时不可用（HTTP 503），可能正在维护或线路繁忙', nextStep: '您无需做任何改动，密钥和配置均无需调整，请稍后重新自检', status: 503 }), { canRewriteKey: true })
    expect(view.target).toBeNull()
    expect(view.action).toBeNull()
    expect(view.tone).toBe('warn')
    expect(view.statusLabel).toBe('服务端')
  })

  // 一个只装了 Claude Code 的用户按下「测试连接」，另外几个工具必须读成
  // 「还没配」，不是几条红色失败。
  it('shows a tool that was never set up as unconfigured rather than a failure', () => {
    const view = connectionCheckView(result({
      provider: 'grok',
      layer: 'unconfigured',
      summary: '还没有给 Grok CLI 写入星芒配置',
      nextStep: '请在首页为该工具写入星芒密钥，完成后再进行自检',
      endpoint: null,
      detail: '不该出现',
    }))
    expect(view.tone).toBe('neutral')
    expect(view.statusLabel).toBe('未配置')
    expect(view.title).toBe('还没有给 Grok CLI 写入星芒配置')
    expect(view.endpoint).toBeNull()
    expect(view.detail).toBeNull()
  })

  it('treats an incomplete local config as a warning rather than a failure', () => {
    expect(connectionCheckView(result({ layer: 'config' })).tone).toBe('warn')
    expect(connectionCheckView(result({ layer: 'group' })).tone).toBe('bad')
  })

  it('labels every failure with its layer and follows with the next step', () => {
    for (const layer of layers) {
      const view = connectionCheckView(result({ layer }))
      expect(view.statusLabel).toBe(connectionLayerLabels[layer])
      expect(view.title).toBe('密钥被拒绝（HTTP 401）')
      expect(view.body).toBe('到「账号」页重新登录')
    }
  })

  it('never surfaces the site id', () => {
    for (const layer of layers) {
      const view = connectionCheckView(result({ layer, siteId: 'solov-api' }))
      expect(`${view.title} ${view.body} ${view.statusLabel}`).not.toContain('solov')
    }
  })

  it('renders an external client result the same way, minus the rewrite button', () => {
    // 外部客户端的结论少了 provider、多了 tool 与 installed；结果条只认结论本身
    // （ConnectionProbeReport），所以两条路共用这一段渲染。
    const external: ExternalClientCheckResult = {
      tool: 'workbuddy', siteId: 'solov', installed: true,
      ok: false, layer: 'credential', summary: '密钥被拒绝（HTTP 401）',
      nextStep: '到「账号」页重新登录', endpoint: 'https://xm.solov.cc/v1/models',
      model: 'gpt-5.4', detail: null, status: 401, durationMs: 9,
      checkedAt: '2026-09-22T12:00:00.000Z',
    }

    // 客户端的密钥是用户自己选的，本软件不替他重签，所以这颗按钮给不出来。
    const view = connectionCheckView(external, { canRewriteKey: false })
    expect(view).toMatchObject({ tone: 'bad', statusLabel: connectionLayerLabels.credential, action: null, target: 'account' })
    expect(view.body).toBe('到「账号」页重新登录')
  })
})

describe('rewritableKeyProviders', () => {
  // 主进程的配置里仍带着已下线的 Gemini CLI（也是当前账号写的），界面不再替它重写 Key。
  it('names the tools whose configuration came from the current account, never the retired Gemini CLI', () => {
    const rewritable = rewritableKeyProviders(config(), memoryStorage())
    expect(rewritable).toEqual([...activeProviderIds])
    expect(rewritable).not.toContain('gemini')
  })

  // 覆盖用户自己填的密钥就是把他的配置弄丢了，而重写流程本来也会跳过这些工具，
  // 所以按钮不该出现在它们身上。
  it('leaves out an official account and a hand-written key', () => {
    const storage = memoryStorage()
    const owned = rewritableKeyProviders(
      config({
        grok: { configurationOwnership: 'manual' },
        codex: { codexAuthMode: 'chatgpt' },
      }),
      storage,
    )
    expect(owned).toContain('claude')
    expect(owned).not.toContain('grok')
    expect(owned).not.toContain('codex')
  })

  it('gives nothing while the configuration has not been read yet', () => {
    expect(rewritableKeyProviders(null, memoryStorage())).toEqual([])
  })
})

describe('connectionCheckView rewrite action', () => {
  // 密钥和分组这两层的下一步就是重签一把 Key 写回去，所以按钮就地做这件事，
  // 不再把用户送到账号页（账号页上并没有「写入 Key」这颗按钮）。
  it('offers the rewrite in place of a jump for the key and group layers', () => {
    for (const layer of ['credential', 'group'] as ConnectionCheckLayer[]) {
      const view = connectionCheckView(result({ layer }), { canRewriteKey: true })
      expect(view.action).toBe('rewrite-key')
      expect(view.target).toBeNull()
      // 按钮跟首页工具卡上那颗一样叫「重新写入密钥」（第 10 批）。
      expect(view.body).toContain('重新写入密钥')
      // 文案以「当前账号」为主语，但不再让用户先跑一趟账号页。
      expect(view.body).toContain('当前账号')
      expect(view.body).not.toContain('「账号」页')
    }
  })

  it('keeps the jump for every other layer, rewritable or not', () => {
    // service 除外：服务在维护时没有可以跳去处理的页面（见上面那条）。
    for (const layer of layers.filter((entry) => entry !== 'credential' && entry !== 'group' && entry !== 'service')) {
      const view = connectionCheckView(result({ layer }), { canRewriteKey: true })
      expect(view.action).toBeNull()
      expect(view.target).not.toBeNull()
    }
  })

  it('keeps the jump when this tool is not the current account\u2019s to rewrite', () => {
    const view = connectionCheckView(result({ layer: 'credential' }))
    expect(view.action).toBeNull()
    expect(view.target).toBe('account')
    expect(view.body).toBe('到「账号」页重新登录')
  })

  it('never surfaces the site id in the rewrite wording', () => {
    const view = connectionCheckView(result({ layer: 'group', siteId: 'solov-api' }), { canRewriteKey: true })
    expect(`${view.title} ${view.body}`).not.toContain('solov')
  })
})

it('does not invent a paid request when a successful report did not specify its evidence', () => {
  expect(connectionCheckView(result({ ok: true, evidence: undefined })).body).toBe('自检通过，未提供具体的验证方式。')
})
