import { expect, it } from 'vitest'
import { bundlePercent, bundleSummary, setupMembers, preparation, setupRow, setupState, summarize } from './model'

it('retains installed and partial labels without claiming an unreadable configuration belongs to the user', () => {
  const unknown = { configUnknown: true, preserveConfig: true, canConnect: false }
  const cli = { codex: { ...unknown, installed: true } }
  const installed = { device: { installed: true, canConnect: true } }
  const missing = { device: { installed: false, canInstall: true } }
  const ids = ['codexDesktop'] as const
  expect(summarize(cli, { codexDesktop: installed }, ids)).toMatchObject({ codex: 'installed', codexDesktop: 'installed' })
  expect(bundleSummary(setupMembers('codex', cli, { codexDesktop: installed }, ids)))
    .toMatchObject({ state: 'installed', label: '已安装', choices: [] })
  expect(bundleSummary(setupMembers('codex', cli, { codexDesktop: missing }, ids)))
    .toMatchObject({ label: '命令行已安装', button: '补装桌面端', hint: undefined, choices: ['codexDesktop'] })
  const absent = { codex: { ...missing.device, ...unknown } }
  expect(bundleSummary(setupMembers('codex', absent, { codexDesktop: installed }, ids)))
    .toMatchObject({ label: '桌面端已安装', button: '补装命令行', hint: undefined, choices: ['codex'] })
  expect(bundleSummary(setupMembers('codex', { codex: { pending: true } }, { codexDesktop: missing }, ids)))
    .toMatchObject({ state: 'checking', choices: [] })
  expect(preparation('codexDesktop', setupRow('codexDesktop', cli, { codexDesktop: missing }, ids), true)).not.toContain('接入')
})

it('reports the CLI and desktop separately without sending text or device metadata', () => {
  const cli = { codex: { installed: false, canInstall: true, codexDesktopStatus: 'ready' as const },
    claude: { installed: true, canConnect: true, detail: 'private' }, grok: { installed: true, preserveConfig: true } }
  const apps = { codexDesktop: { device: { installed: true, canConnect: true, version: 'private' } } }
  expect(summarize(cli, apps, ['codexDesktop'])).toEqual({
    codex: 'missing', claude: 'connect', antigravity: 'checking', grok: 'preserved',
    codexDesktop: 'ready', claudeDesktop: 'unsupported', antigravityDesktop: 'unsupported',
  })
  expect(setupRow('codexDesktop', cli, apps, ['codexDesktop']).canConnect).toBe(false)
  expect(setupState({ pending: true, progress: { label: 'test' } })).toBe('busy')
  expect(setupState({ installed: true, notice: { text: 'private', error: true } })).toBe('error')
  expect(setupState({ preserveConfig: true, installed: true, configured: true })).toBe('preserved')
})

it('describes optional dependencies without offering to change preserved settings', () => {
  const row = { installed: false, canInstall: true, needsNode: true, preserveConfig: true }
  const text = preparation('claude', row, true)
  expect(text).toContain('先安装 Node.js')
  expect(text).toContain('Git')
  expect(text).not.toContain('接入')
  expect(preparation('claude', row, false)).not.toContain('Git')
  expect(preparation('codexDesktop', { canInstall: true }, true)).not.toContain('Node.js')
  expect(preparation('codex', { canConnect: true }, true)).not.toContain('安装')
})

it('collects only the supported tools of the selected agent and links only missing configuration', () => {
  const absent = { installed: false, canInstall: true }
  const present = { installed: true, configured: true }
  const cli = { codex: absent, grok: absent, claude: present, antigravity: absent }
  const desktops = { codexDesktop: { device: absent }, claudeDesktop: { device: absent }, antigravity: { hidden: true } }
  const ids = ['codexDesktop', 'claudeDesktop', 'antigravity'] as const
  const group = (id: keyof typeof cli) => bundleSummary(setupMembers(id, cli, desktops, ids))
  expect(group('codex')).toMatchObject({ state: 'missing', choices: ['codex', 'codexDesktop'] })
  expect(group('claude')).toMatchObject({ state: 'partial', choices: ['claudeDesktop'] })
  expect(group('antigravity').choices).toEqual(['antigravity'])
  expect(group('grok').choices).toEqual(['grok'])
  expect(bundleSummary(setupMembers('codex', cli, desktops, [])).choices).toEqual(['codex'])
  const app = { codexDesktop: { device: { installed: true, canConnect: true } } }
  const ready = { codex: { ...present, codexDesktopStatus: 'ready' as const } }
  expect(bundleSummary(setupMembers('codex', ready, app, ids))).toMatchObject({ state: 'ready', choices: [] })
  expect(bundleSummary(setupMembers('codex', { codex: present }, app, ids))).toMatchObject({
    state: 'installed', choices: [],
  })
})

it('never authorizes a partial plan from unresolved inventory or marks a protected pair as connected', () => {
  const missing = { installed: false, canInstall: true }
  const cli = { codex: missing }
  const when = (row: Parameters<typeof setupMembers>[2]['codexDesktop']) =>
    bundleSummary(setupMembers('codex', cli, { codexDesktop: row }, ['codexDesktop']))
  expect(when({ pending: true })).toMatchObject({ state: 'checking', choices: [] })
  expect(when({ error: '未确认安装状态' })).toMatchObject({ state: 'error', choices: [] })
  const existing = { installed: true, configured: true }
  const protectedApp = { codexDesktop: { device: { ...existing, preserveConfig: true } } }
  expect(bundleSummary(setupMembers('codex', { codex: existing }, protectedApp, ['codexDesktop'])))
    .toMatchObject({ state: 'preserved', choices: [] })
  const partial = { codexDesktop: { device: missing, notice: { error: true, text: '网络错误' } } }
  expect(bundleSummary(setupMembers('codex', { codex: existing }, partial, ['codexDesktop'])))
    .toMatchObject({ state: 'error', choices: ['codexDesktop'] })
})

it('keeps a single progress scale through both installs and the final configuration', () => {
  expect(bundlePercent({ index: 0, total: 3 })).toBeUndefined()
  expect(bundlePercent({ index: 0, total: 3 }, 45)).toBe(15)
  expect(bundlePercent({ index: 1, total: 3 }, 64)).toBe(55)
  expect(bundlePercent({ index: 2, total: 3 })).toBe(67)
  expect(bundlePercent({ index: 2, total: 3 }, 100)).toBe(99)
  expect(bundlePercent(undefined, 64)).toBe(64)
})

it('identifies only the missing member for returning users, in either installation order', () => {
  const missing = { installed: false, canInstall: true }
  const ready = { installed: true, configured: true }
  const previous = { installed: true, preserveConfig: true }
  const needLink = { installed: true, canConnect: true }
  for (const id of ['codex','claude','antigravity'] as const) {
    const companion = id === 'antigravity' ? 'antigravityDesktop' : id === 'codex' ? 'codexDesktop' : 'claudeDesktop'
    const pair = (one: typeof missing | typeof ready | typeof previous | typeof needLink,
      two: typeof missing | typeof ready | typeof previous | typeof needLink) =>
      bundleSummary([{ id, row:one }, { id:companion, row:two }])
    expect(pair(ready, missing)).toMatchObject({
      label:'命令行已安装', button:'补装桌面端', choices:[companion],
    })
    expect(pair(missing, ready)).toMatchObject({
      label:'桌面端已安装', button:'补装命令行', choices:[id],
    })
    expect(pair(previous, missing)).toMatchObject({ hint:'保留已有账号及配置', choices:[companion] })
    expect(pair(missing, previous)).toMatchObject({ hint:'保留已有账号及配置', choices:[id] })
    expect(pair(ready, ready)).toMatchObject({ state:'ready', choices:[] })
    expect(pair(ready, needLink)).toMatchObject({ state:'connect', button:'连接星芒', choices:[companion] })
    expect(pair(previous, previous)).toMatchObject({ state:'preserved', choices:[] })
  }
})
