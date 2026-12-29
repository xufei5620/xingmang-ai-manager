import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { InstallAccountGateError } from './install-account-gate'
import { InstallCancelledError } from './install-cancellation'
import { installReasonCodes, installStepCodes, installTargetCodes } from './install-failure-codes'
import { createRelayEndpointRoutingSnapshot } from './relay-sites'
import { RemoteFeatureOffError, toolInstallOffMessage } from './remote-features'
import {
  addUsageEvent,
  buildUsageStatsPath,
  createInstallFailureObserver,
  emptyUsageStatsState,
  isMainProcessStall,
  parseUsageCounters,
  parseUsageStatsState,
  resolveUsageOs,
  resolveUsageUpdateState,
  serializeUsageStatsState,
  shouldSendUsageStats,
  subtractUsageCounters,
  usageAccountKind,
  usageArgumentChannels,
  usageCounterCap,
  usageCounterMaxAgeMs,
  usageEventForOperation,
  usageEventForUpdate,
  usageFailureCategory,
  usageRouteChoice,
  usageStatsDay,
  usageStatsOrigins,
  usageToolInventory,
  withoutExpiredCounters,
  type UsageStatsCounters,
  type UsageOperation,
  type UsageCounterEvent,
  type UsageStatsSnapshot,
} from './usage-stats'

// The workflow decodes the same sample (scripts/update-feed-stats.test.cjs), so a code
// renamed on one side only turns one of the two tests red.
const sharedSample = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'fixtures', 'usage-stats-path.txt'), 'utf8').trim()

function snapshot(overrides: Partial<UsageStatsSnapshot> = {}): UsageStatsSnapshot {
  return {
    appVersion: '0.2.22',
    os: 'w11',
    arch: 'x64',
    account: 'xm',
    route: { preference: 'auto', line: 'direct' },
    autoUpdate: true,
    update: { state: 'downloaded', version: '0.2.23' },
    tools: {
      clis: { claude: '2.1.310', codex: null },
      gemini: true,
      desktops: { codexDesktop: false, claudeDesktop: true, opencode: false },
    },
    ...overrides,
  }
}

function countersOf(...events: UsageCounterEvent[]): UsageStatsCounters {
  return events.reduce<UsageStatsCounters>((counters, event) => addUsageEvent(counters, event), {})
}

const sampleCounters = countersOf(
  { kind: 'install', target: 'claude', category: 'network' },
  { kind: 'install', target: 'claude', category: 'network' },
  { kind: 'install', target: 'node', category: 'machine' },
  { kind: 'update', step: 'download', category: 'network' },
  { kind: 'hang', hang: 'stall' },
  { kind: 'hang', hang: 'stall' },
  { kind: 'hang', hang: 'stall' },
  { kind: 'hang', hang: 'unresponsive' },
)

describe('usage stats path', () => {
  it('counts completed Appx deployments separately from overall install failures', () => {
    const results = countersOf(
      { kind: 'appx', target: 'codexDesktop', outcome: 'ok' },
      { kind: 'appx', target: 'codexDesktop', outcome: 'busy' },
      { kind: 'appx', target: 'codexDesktop', outcome: 'ok' },
      { kind: 'appx', target: 'claudeDesktop', outcome: 'disk-full' },
    )
    expect(results).toEqual({ 'a~cdx~ok': 2, 'a~cdx~busy': 1, 'a~cd~disk': 1 })
    expect(buildUsageStatsPath('20261027', snapshot(), { ...sampleCounters, ...results }))
      .toBe(sharedSample + '?a=cdx~busy~1_cdx~ok~2_cd~disk~1')
    expect(buildUsageStatsPath('20261027', snapshot(), { ...sampleCounters, ...results, 'j~cx~dl~cut': 1 }))
      .toBe(sharedSample + '?j=cx~dl~cut~1&a=cdx~busy~1_cdx~ok~2_cd~disk~1')
  })

  it('admits only Appx target and outcome codes, including when reading local counters', () => {
    const counters = {
      'a~cd~perm': 500, 'a~cd~ok': 0, 'a~cc~ok': 1, 'a~cdx~node': 2, 'a~cd~cancel': 3,
      'a~cdx~busy': 2.5, 'a~cdx~0x80073D02': 1, 'a~cd~ok&other=value': 1,
    }
    expect(parseUsageCounters(counters)).toEqual({ 'a~cd~perm': 99 })
    expect(buildUsageStatsPath('20261027', snapshot(), { ...sampleCounters, ...counters }))
      .toBe(sharedSample + '?a=cd~perm~99')
  })

  it('builds the shared sample the workflow decodes', () => {
    expect(buildUsageStatsPath('20261027', snapshot(), sampleCounters)).toBe(sharedSample)
  })

  it('keeps exit times out of the daily counters and request', () => {
    const legacy = buildUsageStatsPath('20261027', snapshot(), { 'h~e': 1 })
    fc.assert(fc.property(fc.array(fc.integer()), (exitTimes) => {
      const counts = countersOf({ kind: 'hang', hang: 'unexpectedExit', exitTimes })
      expect(counts).toEqual({ 'h~e': 1 })
      expect(buildUsageStatsPath('20261027', snapshot(), counts)).toBe(legacy)
    }))
  })

  it('only ever sends to the two fixed origins over https', () => {
    expect(usageStatsOrigins).toEqual(['https://updatesnew.shenfengwl.fun', 'https://xm-direct.solov.cc'])
  })

  it('turns anything outside the closed vocabulary into a placeholder instead of free text', () => {
    const built = buildUsageStatsPath('20261027', snapshot({
      appVersion: 'C:\\Users\\yoyo\\星芒',
      os: 'Windows 11 Pro',
      arch: 'mips',
      route: null,
      tools: { clis: { claude: 'sk-abc/../../etc', codex: '', grok: '1.0.70' }, gemini: null, desktops: {} },
      update: { state: 'install-failed', version: '0.2.23 ; rm -rf' },
    }), { 'i~cc~net': 3, 'C:\\secret': 5, 'h~w': 1.5 })
    expect(built).toBe('/xingmang-manager/stats/v1/d-20261027/a-x/o-x/c-x/k-xm/r-x/u-1/s-ff~x'
      + '/t-cc~v_cx~v_gk~1.0.70_gm~x_cdx~x_cd~x_wb~x_oc~x/i-cc~net~3/f-0/h-0')
    expect(built).toMatch(/^[A-Za-z0-9/._~-]+$/)
  })

  it('writes nothing counted and nothing detected as such, and refuses a malformed day', () => {
    expect(buildUsageStatsPath('20261027', snapshot({
      account: 'none',
      autoUpdate: false,
      update: { state: 'current' },
      route: { preference: 'primary', line: 'primary' },
      tools: { clis: {}, gemini: null, desktops: {} },
    }), {})).toBe('/xingmang-manager/stats/v1/d-20261027/a-0.2.22/o-w11/c-x64/k-no/r-m1/u-0/s-ok'
      + '/t-cc~x_cx~x_gk~x_gm~x_cdx~x_cd~x_wb~x_oc~x/i-0/f-0/h-0')
    expect(buildUsageStatsPath('2026-10-27', snapshot(), {})).toBeNull()
  })

  it('keeps the path short even with every counter at its cap', () => {
    let counters: UsageStatsCounters = {}
    const targets = ['claude', 'codex', 'grok', 'codexDesktop', 'claudeDesktop', 'workbuddy', 'opencode', 'node', 'git', 'python'] as const
    const categories = ['machine', 'certificate', 'network', 'source', 'other'] as const
    for (let round = 0; round < 120; round += 1) {
      for (const target of targets) for (const category of categories) counters = addUsageEvent(counters, { kind: 'install', target, category })
    }
    expect(Object.values(counters).every((count) => count === usageCounterCap)).toBe(true)
    const built = buildUsageStatsPath('20261027', snapshot(), counters)
    expect(built).not.toBeNull()
    expect(built!.length).toBeLessThanOrEqual(1500)
  })
})

describe('usage stats counters and state', () => {
  it('subtracts what was sent and keeps what arrived meanwhile', () => {
    expect(subtractUsageCounters({ 'h~w': 3, 'h~s': 1, 'i~cc~net': 2 }, { 'h~w': 2, 'h~s': 1 })).toEqual({ 'h~w': 1, 'i~cc~net': 2 })
  })

  it('reads back only known keys with positive whole counts, capped', () => {
    expect(parseUsageCounters({ 'h~w': 2, 'h~s': 500, 'i~cc~net': 0, 'i~zz~net': 1, 'f~dl~net': 1.5, 'f~chk~oth': '3', 'h~e': -1 })).toEqual({ 'h~w': 2, 'h~s': usageCounterCap })
    expect(parseUsageCounters(['h~w'])).toEqual({})
    expect(parseUsageCounters(null)).toEqual({})
  })

  it('round-trips the local state and treats anything unexpected as a fresh start', () => {
    const state = { lastSentDay: '20261026', attemptDay: '20261027', attempts: 2, counters: { 'h~w': 1 }, countersSince: 1_700_000_000_000 }
    expect(parseUsageStatsState(serializeUsageStatsState(state))).toEqual(state)
    expect(parseUsageStatsState('{')).toEqual(emptyUsageStatsState())
    expect(parseUsageStatsState(JSON.stringify({ ...state, version: 2 }))).toEqual(emptyUsageStatsState())
    expect(parseUsageStatsState(JSON.stringify({ version: 1, lastSentDay: '../../x', attempts: 40, counters: {}, countersSince: 5 }))).toEqual({
      lastSentDay: null, attemptDay: null, attempts: 3, counters: {}, countersSince: null,
    })
  })

  it('drops a batch of counters older than a week', () => {
    const since = Date.parse('2026-10-01T00:00:00Z')
    const state = { ...emptyUsageStatsState(), counters: { 'h~w': 1 }, countersSince: since }
    expect(withoutExpiredCounters(state, since + usageCounterMaxAgeMs)).toBe(state)
    expect(withoutExpiredCounters(state, since + usageCounterMaxAgeMs + 1)).toEqual({ ...state, counters: {}, countersSince: null })
  })

  it('splits days by UTC, as Cloudflare does', () => {
    expect(usageStatsDay(new Date('2026-10-27T07:59:00+08:00'))).toBe('20261026')
    expect(usageStatsDay(new Date('2026-10-27T08:00:00+08:00'))).toBe('20261027')
  })
})

describe('usage stats switch', () => {
  const packaged = { packaged: true, localBuild: false, env: {} }

  it('is on unless the customer turned it off, and only in a packaged release', () => {
    expect(shouldSendUsageStats({ ...packaged, preference: undefined })).toBe(true)
    expect(shouldSendUsageStats({ ...packaged, preference: true })).toBe(true)
    expect(shouldSendUsageStats({ ...packaged, preference: false })).toBe(false)
    expect(shouldSendUsageStats({ ...packaged, packaged: false, preference: true })).toBe(false)
    expect(shouldSendUsageStats({ ...packaged, localBuild: true, preference: true })).toBe(false)
    expect(shouldSendUsageStats({ ...packaged, env: { CI: 'true' }, preference: true })).toBe(false)
    expect(shouldSendUsageStats({ ...packaged, env: { XINGMANG_DISABLE_USAGE_STATS: '1' }, preference: true })).toBe(false)
  })
})

describe('usage stats snapshot pieces', () => {
  it('names the operating system without its build or edition', () => {
    expect(resolveUsageOs({ platform: 'win32', release: '10.0.19045' })).toBe('w10')
    expect(resolveUsageOs({ platform: 'win32', release: '10.0.22631' })).toBe('w11')
    expect(resolveUsageOs({ platform: 'win32', release: '6.1.7601' })).toBe('wx')
    expect(resolveUsageOs({ platform: 'darwin', release: '24.1.0', systemVersion: '15.1' })).toBe('m15')
    expect(resolveUsageOs({ platform: 'darwin', release: '24.1.0', systemVersion: '' })).toBe('mx')
    expect(resolveUsageOs({ platform: 'linux', release: '6.8.0' })).toBe('lx')
    expect(resolveUsageOs({ platform: 'freebsd', release: '14.0' })).toBe('x')
  })

  it('tells only which kind of account is signed in', () => {
    expect(usageAccountKind('solov', true)).toBe('xm')
    expect(usageAccountKind('solov-api', true)).toBe('api')
    expect(usageAccountKind('solov', false)).toBe('none')
  })

  it('reports the line preference and the line in use', () => {
    const routing = createRelayEndpointRoutingSnapshot({ solov: 'auto', 'solov-api': 'primary' }, () => ({ solov: { line: 'direct', settled: true } }))
    expect(usageRouteChoice(routing, 'solov')).toEqual({ preference: 'auto', line: 'direct' })
    expect(usageRouteChoice(routing, 'solov-api')).toEqual({ preference: 'primary', line: 'primary' })
  })

  it('tells a downloaded update still waiting from one that was tried and did not take', () => {
    const none = { downloadedVersion: null, attemptedVersion: null }
    expect(resolveUsageUpdateState(none, '0.2.22')).toEqual({ state: 'current' })
    expect(resolveUsageUpdateState({ downloadedVersion: '0.2.23', attemptedVersion: null }, '0.2.22')).toEqual({ state: 'downloaded', version: '0.2.23' })
    expect(resolveUsageUpdateState({ downloadedVersion: '0.2.23', attemptedVersion: '0.2.23' }, '0.2.22')).toEqual({ state: 'install-failed', version: '0.2.23' })
    expect(resolveUsageUpdateState({ downloadedVersion: '0.2.23', attemptedVersion: null, quitAttemptedVersion: '0.2.23' }, '0.2.22')).toEqual({ state: 'install-failed', version: '0.2.23' })
    expect(resolveUsageUpdateState({ downloadedVersion: '0.2.23', attemptedVersion: '0.2.21', backgroundInstall: { version: '0.2.23' } }, '0.2.22')).toEqual({ state: 'install-failed', version: '0.2.23' })
    // Installed already, or an older record left behind.
    expect(resolveUsageUpdateState({ downloadedVersion: '0.2.23', attemptedVersion: '0.2.23' }, '0.2.23')).toEqual({ state: 'current' })
    expect(resolveUsageUpdateState({ downloadedVersion: '0.2.21', attemptedVersion: null }, '0.2.22')).toEqual({ state: 'current' })
  })

  it('takes tools from the last detection and counts a failed probe as not detected', () => {
    expect(usageToolInventory({
      clis: {
        claude: { installed: true, version: '2.1.310' },
        codex: { installed: false, version: null },
        grok: { installed: false, version: null, detectionFailed: true },
        gemini: { installed: true, version: '0.9.0' },
      },
      desktopApps: { codex: { installed: true, version: null } },
    }, [
      { tool: 'workbuddy', installed: true, detectionError: null },
      { tool: 'opencode', installed: false, detectionError: '读不到安装位置' },
      { tool: 'somethingElse', installed: true },
    ])).toEqual({
      clis: { claude: '2.1.310', codex: null },
      gemini: true,
      desktops: { codexDesktop: true, workbuddy: true },
    })
    expect(usageToolInventory(null, null)).toEqual({ clis: {}, gemini: null, desktops: {} })
  })
})

function failedInstall(error: unknown) {
  return usageEventForOperation({ channel: 'cli:install', args: ['claude'], failed: true, durationMs: 1, error })
}

describe('anonymous install failure details', () => {
  const { parseInstallDetails } = createRequire(__filename)('../scripts/update-feed-stats.cjs') as {
    parseInstallDetails(query: string): { label: string; count: number }[]
  }

  it('decodes every permitted code with the actual daily report and excludes cancellation', () => {
    for (const target of Object.values(installTargetCodes)) {
      for (const step of Object.values(installStepCodes)) {
        for (const reason of Object.values(installReasonCodes)) {
          const query = '?j=' + target + '~' + step + '~' + reason + '~1'
          expect(parseInstallDetails(query)).toHaveLength(reason === installReasonCodes.cancelled ? 0 : 1)
        }
      }
    }
  })

  it('reports classic Antigravity CLI and desktop failures separately without changing the legacy path', () => {
    const channel = 'antigravity:install'
    const events = ['cli', 'desktop'].map((target) => {
      // Mirror ipc.ts: channels outside the allowlist lose the target before classification.
      const args = [target, 'ignored']
      return usageEventForOperation({
        channel, args: usageArgumentChannels.has(channel) ? args.slice(0, 1) : [],
        failed: true, durationMs: 1, error: new Error('ENOSPC C:\\Users\\test-person\\x'),
      })
    })
    expect(events).toEqual(['antigravity', 'antigravityDesktop'].map((target) => ({
      kind: 'install', target, category: 'machine', detail: { step: 'install', reason: 'disk-full' },
    })))
    const counts = countersOf(...events.filter((event) => event !== null))
    expect(counts).toEqual({ 'j~ag~in~disk': 1, 'j~agd~in~disk': 1 })
    const request = buildUsageStatsPath('20261027', snapshot(), { ...sampleCounters, ...counts })
    expect(request).toBe(sharedSample + '?j=agd~in~disk~1_ag~in~disk~1')
    expect(parseInstallDetails(request!.slice(sharedSample.length))).toEqual([
      { label: 'Antigravity 桌面端 · 安装 · 磁盘空间不足', count: 1 },
      { label: 'Antigravity · 安装 · 磁盘空间不足', count: 1 },
    ])
  })

  it('ignores missing or unknown classic Antigravity targets, cancellations and successes', () => {
    const failed = { channel: 'antigravity:install', failed: true, durationMs: 1, error: new Error('ENOSPC') }
    for (const args of [[], ['unknown'], ['antigravity'], ['constructor'], [['cli']], [{ target: 'desktop' }]]) {
      expect(usageEventForOperation({ ...failed, args })).toBeNull()
    }
    expect(usageEventForOperation({ ...failed, args: ['cli'], error: new InstallCancelledError() })).toBeNull()
    expect(usageEventForOperation({ ...failed, args: ['desktop'], failed: false })).toBeNull()
  })

  it('maps only known panel tool IDs and passes codes alone to the existing observer', () => {
    const operations: UsageOperation[] = []
    const record = createInstallFailureObserver((operation) => operations.push(operation))
    for (const id of ['codex-desktop', 'claude-desktop', 'antigravity', 'antigravity-desktop', 'deepseek', 'dsh', 'grok', 'claude', 'codex', 'workbuddy']) {
      record(id, new Error('EACCES C:\\Users\\test-person\\x'), 'configure')
    }
    record('constructor', new Error('ENOSPC'))
    record('unknown-tool', new Error('ENOSPC'))
    record('codex', new InstallCancelledError())
    expect(operations.map(usageEventForOperation)).toEqual([
      'codexDesktop', 'claudeDesktop', 'antigravity', 'antigravityDesktop', 'deepseek', 'deepseek', 'grok', 'claude', 'codex', 'workbuddy',
    ].map((target) => ({ kind: 'install', target, category: 'machine', detail: { step: 'configure', reason: 'permission' } })))
    expect(JSON.stringify(operations)).not.toMatch(/Users|test-person|EACCES/)
    const counts = countersOf(...operations.map((operation) => usageEventForOperation(operation)!))
    expect(counts['j~ds~cf~perm']).toBe(2)
    expect(buildUsageStatsPath('20261027', snapshot(), counts)?.split('?')[0]).not.toMatch(/(?:ds|ag|agd)~/)
    expect(() => createInstallFailureObserver(() => { throw new Error('unavailable') })('codex', 'EPERM')).not.toThrow()
  })

  it.each([
    new InstallAccountGateError('login'),
    new InstallAccountGateError('recharge'),
    new RemoteFeatureOffError(toolInstallOffMessage('Codex CLI')),
  ])('does not count a business refusal on classic or either 1.0 path (%#)', (error) => {
    const operations: UsageOperation[] = []
    const record = createInstallFailureObserver(event => operations.push(event))
    for (const failure of [error, new Error('安装未开始', { cause: error })]) {
      expect(failedInstall(failure)).toBeNull()
      record('dsh', failure, 'runtime')
      record('codex', failure, 'runtime', 'install')
      record('codex', failure, 'runtime', 'update')
    }
    expect(operations).toEqual([])
  })

  it('distinguishes tool updates for problem reports while preserving the daily install counters', () => {
    const operations: UsageOperation[] = []
    const record = createInstallFailureObserver((operation) => operations.push(operation))
    const error = new Error('read ECONNRESET')
    record('codex', error, 'download', 'install')
    record('codex', error, 'download', 'update')
    record('codex', new InstallCancelledError(), 'download', 'update')
    const events = operations.map(usageEventForOperation)
    const install = { kind: 'install', target: 'codex', category: 'network', detail: { step: 'download', reason: 'interrupted' } }
    expect(events).toStrictEqual([install, { ...install, toolUpdate: true }])
    const counts = countersOf(...events.filter((event) => event !== null))
    expect(counts).toEqual({ 'i~cx~net': 2, 'j~cx~dl~cut': 2 })
    const legacy = buildUsageStatsPath('20261027', snapshot(), { 'i~cx~net': 2 })
    expect(buildUsageStatsPath('20261027', snapshot(), counts)).toBe(legacy + '?j=cx~dl~cut~2')
  })

  it('keeps legacy counters and the URL bound even when the local store contains all breakdowns', () => {
    const counters: Record<string, number> = { 'h~e': 99, 'h~w': 99, 'h~pf': 99, 'h~ps': 99, 'h~s': 99 }
    for (const target of ['cdx', 'cc', 'cx', 'gk', 'cd', 'wb', 'oc', 'nd', 'gt', 'py']) {
      for (const category of ['mac', 'crt', 'net', 'src', 'oth']) counters['i~' + target + '~' + category] = 99
      for (const step of ['ck', 'dl', 'vf', 'in', 'cf', 'op']) {
        for (const reason of ['net', 'cut', 'perm', 'blk', 'disk', 'hash', 'node', 'os', 'time', 'busy', 'unk']) {
          counters['j~' + target + '~' + step + '~' + reason] = 99
        }
      }
    }
    for (const step of ['chk', 'dl', 'ins']) {
      for (const category of ['mac', 'crt', 'net', 'src', 'oth']) counters['f~' + step + '~' + category] = 99
    }
    const parsed = parseUsageCounters(counters)
    const suffix = 'a'.repeat(30)
    const appVersion = '123456.123456.123456-' + suffix
    const cli = '123456.123456.123456.123456-' + suffix
    const longest = snapshot({
      appVersion, account: 'api', arch: 'arm64', update: { state: 'install-failed', version: appVersion },
      tools: { clis: { claude: cli, codex: cli, grok: cli }, gemini: null, desktops: {} },
    })
    const result = buildUsageStatsPath('20261027', longest, parsed)!
    expect(result).toContain('/h-e~99_pf~99_ps~99_s~99_w~99?j=')
    expect(result.split('?j=')[1].split('_')).toHaveLength(Object.keys(parsed).filter((key) => key.startsWith('j~')).length)
    expect(result).toContain('py~src~99')
    expect(result.length).toBeLessThanOrEqual(1500)
    const full = { ...parsed, 'a~cd~ok': 1, 'a~cdx~ok': 1 }
    const exact = buildUsageStatsPath('20261027', longest, full)
    expect(exact).toBe(result + '&a=cdx~ok~1_cd~ok~1')
    expect(exact).toHaveLength(1500)
    // Dropping just one outcome would bias the reported rate.
    expect(buildUsageStatsPath('20261027', longest, { ...full, 'a~cd~ok': 10 })).toBe(result)
  })

  it.each([
    ['npm ERR! code ENOTFOUND', 'download', 'unreachable'],
    ['connect ECONNREFUSED', 'download', 'unreachable'],
    ['read ECONNRESET', 'download', 'interrupted'],
    ['连接提前结束，安装包没下完', 'download', 'interrupted'],
    ['npm ERR! code EPERM', 'install', 'permission'],
    ['EACCES: permission denied', 'install', 'permission'],
    ['安装文件已被安全软件拦截', 'install', 'blocked'],
    ['杀毒软件已将安装文件隔离', 'install', 'blocked'],
    ['安装包下载不完整', 'download', 'interrupted'],
    ['Codex 桌面端需要 macOS 15.0 或更高版本，本机无法安装。', 'check', 'unsupported-os'],
    ['下载的安装包不是官方原版，已删除，未安装。', 'verify', 'integrity'],
    ['Claude Desktop 下载失败，请检查网络后重试。', 'download', 'unreachable'],
    ['下载长时间未完成，已超时中止', 'download', 'timeout'],
    ['npm 官方源：下载长时间未完成，已超时中止；国内 npm 镜像：与下载源的连接已中断（错误码 ETIMEDOUT、ECONNRESET）。', 'download', 'interrupted'],
    ['ENOSPC: no space left on device', 'install', 'disk-full'],
    ['npm ERR! code EINTEGRITY', 'verify', 'integrity'],
    ['未检测到 npm，请先安装 Node.js', 'check', 'missing-node'],
    ['本机的 Windows 版本过旧，无法安装 Codex 桌面端。', 'check', 'unsupported-os'],
    ['npm ERR! code ETIMEDOUT', 'download', 'timeout'],
    ['EBUSY: resource busy or locked', 'install', 'busy'],
    ['Claude Code 正在安装中', 'install', 'busy'],
    ['Node.js 安装完成后仍未检测到可用的 npm，请重启本程序后再试', 'check', 'missing-node'],
    ['安装包下载失败：EINTEGRITY', 'verify', 'integrity'],
    ['镜像源：下载安装包时网络不通；官方源：Windows Installer 安装失败（错误 1603）。', 'install', 'unknown'],
    ['Python 3.12 自动安装失败：winget：命令执行失败（退出码 -1978335215）：winget.exe；Python 官方安装包：Python 安装包下载失败：HTTP 503', 'download', 'unreachable'],
    ['Windows 正在安装其他程序（错误 1618），Node.js 尚未安装。', 'install', 'busy'],
    ['Windows Installer 拒绝了机器级安装（错误 1925）', 'install', 'permission'],
    ['msiexec exited with code 1625', 'install', 'blocked'],
    ['msiexec 退出码 1633', 'check', 'unsupported-os'],
    ['winget.exe 退出码 -1978335215', 'verify', 'integrity'],
    ['winget 0x8A150105', 'install', 'disk-full'],
    ['winget 0x8A15010F', 'install', 'blocked'],
    ['Windows Installer 错误 1620', 'verify', 'integrity'],
    ['写入配置失败：EACCES', 'configure', 'permission'],
    ['打开工具失败：EPERM', 'launch', 'permission'],
    ['Windows Installer 安装失败（错误 1603）。请检查系统安装权限', 'install', 'unknown'],
    ['unrecognised error in C:\\Users\\1618\\program', 'install', 'unknown'],
  ])('identifies the step and reason for %s', (message, step, reason) => {
    expect(failedInstall(new Error(message))).toMatchObject({ kind: 'install', detail: { step, reason } })
  })

  it.each([
    { message: '命令执行失败', stderr: 'DeepSeek Harness 安装目录权限核对超时' },
    { message: '安装未完成', cause: { stderr: 'DeepSeek Harness 运行环境版本检查超时' } },
  ])('keeps a local check timeout in command output out of download counts (%#)', error => {
    const detail = { step: 'install', reason: 'timeout' }
    const operations: UsageOperation[] = []
    createInstallFailureObserver(event => operations.push(event))('dsh', error, 'runtime')
    expect(operations).toMatchObject([{ target: 'deepseek', detail }])
    expect(failedInstall(error)).toMatchObject({ detail })
  })

  it('prefers the final failure over an earlier source and reads bounded nested installer diagnostics', () => {
    expect(failedInstall(new Error('Windows 正在安装其他程序（错误 1618）', { cause: new Error('ETIMEDOUT') })))
      .toMatchObject({ detail: { step: 'install', reason: 'busy' } })
    expect(failedInstall(new Error('fetch failed', { cause: { code: 'ECONNRESET' } })))
      .toMatchObject({ detail: { step: 'download', reason: 'interrupted' } })
    expect(failedInstall({ message: '命令执行失败', stderr: 'npm error code ENOSPC' }))
      .toMatchObject({ detail: { step: 'install', reason: 'disk-full' } })
    expect(failedInstall({ exitCode: 0x8a150102 })).toMatchObject({ detail: { step: 'install', reason: 'busy' } })
    expect(failedInstall({ message: 'Windows Installer 安装失败（错误 1603）', cause: new Error('ENOTFOUND') }))
      .toMatchObject({ detail: { step: 'install', reason: 'unknown' } })
    expect(failedInstall({ message: '网络请求失败', cause: { code: 'ETIMEDOUT' } })).toMatchObject({ detail: { reason: 'timeout' } })
    expect(failedInstall({ message: '安装失败', storeExitCode: -1978334964 })).toBeNull()
    expect(failedInstall({ message: '安装失败', originalError: { official: new Error('read ECONNRESET') } }))
      .toMatchObject({ detail: { step: 'download', reason: 'interrupted' } })
    expect(failedInstall({ message: '安装失败', reason: 'unsupported' })).toMatchObject({ detail: { step: 'check', reason: 'unsupported-os' } })
    const loop: { cause?: unknown } = {}
    loop.cause = loop
    expect(failedInstall(loop)).toMatchObject({ detail: { reason: 'unknown' } })
  })

  it('keeps a structured code when output is long and distinguishes redirected requests from user cancellation', () => {
    expect(failedInstall({ message: 'x'.repeat(50000), code: 'EPERM' })).toMatchObject({ detail: { reason: 'permission' } })
    expect(failedInstall('Redirect was cancelled')).toMatchObject({ detail: { reason: 'unreachable' } })
    expect(failedInstall({ code: 'TIMED_OUT', message: '命令执行时间过长，已中止' })).toMatchObject({ detail: { reason: 'timeout' } })
    expect(failedInstall({ code: '0x80070642' })).toBeNull()
  })

  it.each([new InstallCancelledError(), '安装已取消。', '已取消管理员授权，Node.js 尚未安装', { exitCode: 1602 }, 'winget 0x8A15010C'])(
    'excludes a cancellation from both counts (%s)', (error) => {
      expect(failedInstall(error)).toBeNull()
    })

  it('preserves the old path and counts only closed codes, including after restart', () => {
    const event = failedInstall(new Error('read ECONNRESET'))!
    const counts = countersOf(event, event)
    expect(counts).toEqual({ 'i~cc~net': 2, 'j~cc~dl~cut': 2 })
    expect(parseUsageCounters({ ...counts, 'j~cc~dl~private': 1, 'j~cc~other~net': 1, 'j~name~dl~cut': 1 })).toEqual(counts)
    expect(parseUsageCounters({ 'j~cc~in~cancel': 1 })).toEqual({})
    const legacy = buildUsageStatsPath('20261027', snapshot(), { 'i~cc~net': 2 })
    expect(buildUsageStatsPath('20261027', snapshot(), counts)).toBe(legacy + '?j=cc~dl~cut~2')
    expect(subtractUsageCounters(addUsageEvent(counts, event), counts)).toEqual(countersOf(event))
  })

  it('never incorporates arbitrary error text into counters or the request', () => {
    fc.assert(fc.property(fc.string(), (input) => {
      const error = { message: 'npm ERR! code EACCES', stderr: 'path C:\\Users\\test-user\\' + input }
      const counts = countersOf(failedInstall(error)!)
      expect(counts).toEqual({ 'i~cc~mac': 1, 'j~cc~in~perm': 1 })
      expect(buildUsageStatsPath('20261027', snapshot(), counts)).toBe(
        buildUsageStatsPath('20261027', snapshot(), { 'i~cc~mac': 1 }) + '?j=cc~in~perm~1',
      )
    }))
  })
})

describe('usage stats events', () => {
  it('reduces an error to one of five categories', () => {
    expect(usageFailureCategory(new Error('npm ERR! code ENOSPC: no space left on device, write C:\\Users\\yoyo\\a'))).toBe('machine')
    expect(usageFailureCategory(new Error('npm ERR! code ECONNRESET'))).toBe('network')
    expect(usageFailureCategory(new Error('npm ERR! code CERT_HAS_EXPIRED'))).toBe('certificate')
    expect(usageFailureCategory(new Error('npm ERR! code E503'))).toBe('source')
    expect(usageFailureCategory(new Error('something nobody has seen before'))).toBe('other')
    expect(usageFailureCategory(undefined)).toBe('other')
  })

  it('counts failed installs by target, never a cancel or a success', () => {
    const failed = { args: [], durationMs: 1000, failed: true, error: new Error('npm ERR! code ETIMEDOUT') }
    const detail = { step: 'download', reason: 'timeout' }
    expect(usageEventForOperation({ ...failed, channel: 'cli:install', args: ['claude'] })).toEqual({ kind: 'install', target: 'claude', category: 'network', detail })
    expect(usageEventForOperation({ ...failed, channel: 'external-clients:install', args: ['workbuddy'] })).toEqual({ kind: 'install', target: 'workbuddy', category: 'network', detail })
    expect(usageEventForOperation({ ...failed, channel: 'runtime:install-node' })).toEqual({ kind: 'install', target: 'node', category: 'network', detail })
    expect(usageEventForOperation({ ...failed, channel: 'desktop:install-codex' })).toEqual({ kind: 'install', target: 'codexDesktop', category: 'network', detail })
    // The retired Gemini CLI, a cancel, a success, and channels that install nothing.
    expect(usageEventForOperation({ ...failed, channel: 'cli:install', args: ['gemini'] })).toBeNull()
    expect(usageEventForOperation({ ...failed, channel: 'cli:install', args: ['claude'], error: new InstallCancelledError() })).toBeNull()
    expect(usageEventForOperation({ ...failed, channel: 'cli:install', args: ['claude'], failed: false, error: undefined })).toBeNull()
    expect(usageEventForOperation({ ...failed, channel: 'config:save' })).toBeNull()
  })

  it('counts a payment page that did not open or took ten seconds or more', () => {
    const payment = { channel: 'account:create-topup-payment', args: [], error: undefined }
    expect(usageEventForOperation({ ...payment, durationMs: 300, failed: true })).toEqual({ kind: 'hang', hang: 'paymentFailed' })
    expect(usageEventForOperation({ ...payment, channel: 'account:create-subscription-payment', durationMs: 10_000, failed: false })).toEqual({ kind: 'hang', hang: 'paymentSlow' })
    expect(usageEventForOperation({ ...payment, durationMs: 9_999, failed: false })).toBeNull()
  })

  it('counts an update failure once, when it first appears, and skips the quiet automatic checks', () => {
    const download = { error: { code: 'UPDATE_DOWNLOAD_FAILED', message: 'net::ERR_CONNECTION_RESET' }, failedStep: 'download' as const }
    expect(usageEventForUpdate(null, download)).toEqual({ kind: 'update', step: 'download', category: 'network' })
    expect(usageEventForUpdate(download, { ...download })).toBeNull()
    expect(usageEventForUpdate(null, { error: { code: 'UPDATE_DOWNLOAD_STALLED', message: '下载没有进展' }, failedStep: 'download' })).toEqual({ kind: 'update', step: 'download', category: 'network' })
    expect(usageEventForUpdate(null, { error: { code: 'UPDATE_CHECK_FAILED', message: 'x', automatic: true }, failedStep: 'check' })).toBeNull()
    expect(usageEventForUpdate(null, { error: { code: 'UPDATE_CHECK_FAILED', message: 'x' }, failedStep: 'check' })).toEqual({ kind: 'update', step: 'check', category: 'other' })
    expect(usageEventForUpdate(null, { error: { code: 'UPDATE_PREVIOUS_AUTO_INSTALL_FAILED', message: 'x' }, failedStep: 'install' })).toBeNull()
    expect(usageEventForUpdate(null, { error: null })).toBeNull()
  })

  it('treats a two to thirty second late tick as a stall and a longer gap as sleep', () => {
    expect(isMainProcessStall(1000, 2999)).toBe(false)
    expect(isMainProcessStall(1000, 3000)).toBe(true)
    expect(isMainProcessStall(1000, 30_999)).toBe(true)
    expect(isMainProcessStall(1000, 31_000)).toBe(false)
  })
})
