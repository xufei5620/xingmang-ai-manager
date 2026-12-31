import { describe, expect, it } from 'vitest'
import { InstallAccountGateError } from '../install-account-gate'
import { installationQueueWaitingMessage } from '../installation-queue-copy'
import { classifyInstallFailure } from '../first-run/install-failure'
import type { AgentInstallStep } from '../ui-bridge/core/agents-contract'
import { customerSentence, describeInstallFailure, keepForward, phaseChange, progressChange } from './install-progress'

const codex = { kind: 'cli', provider: 'codex' } as const

describe('install progress', () => {
  it.each([
    ['HTTP 407', 'proxy-auth', '代理需要认证'],
    ['unexpected redirect', 'network-login', '上网认证'],
    ['EINTEGRITY', 'content-mismatch', '下载内容不符'],
  ])('keeps the download issue on agent installs and updates (%s)', (raw, downloadIssue, explanation) => {
    for (const task of ['install', 'update'] as const) {
      const failure = describeInstallFailure(new Error(raw + ' private'), task, codex)
      expect(failure).toMatchObject({ downloadIssue, detail: expect.stringContaining(explanation) })
      expect(failure.detail).not.toMatch(/private|EINTEGRITY|407|已清理/)
    }
  })

  it('keeps desktop verification cancellable until the installer takes over', () => {
    expect(phaseChange('queued')).toEqual({ kind: 'waiting', step: 'download', percent: null })
    expect(phaseChange('checking')).toEqual({ kind: 'running', step: 'download', percent: null })
    expect(phaseChange('downloading', 38.6)).toEqual({ kind: 'running', step: 'download', percent: 39 })
    expect(phaseChange('verifying')).toEqual({ kind: 'running', step: 'install', percent: null })
    expect(phaseChange('installing')).toEqual({ kind: 'running', step: 'install', percent: null, cancellable: false })
  })

  it('hides cancellation through the system download and restores it for the official fallback', () => {
    const target = { kind: 'external', tool: 'claudeDesktop' } as const
    const change = (cancellable: boolean, percent: number | null) => progressChange(target, 'external-clients:install-progress', {
      tool: target.tool, phase: 'downloading', switchedToOfficial: percent !== null, percent, cancellable,
    })
    expect(change(false, null)).toEqual({ kind: 'running', step: 'install', percent: null, cancellable: false })
    expect(keepForward('install', change(true, 0)!)).toMatchObject({ step: 'official-download', percent: 0, cancellable: true })
    expect(keepForward('install', change(true, 42)!)).toMatchObject({ step: 'official-download', percent: 42, cancellable: true })
  })

  it('reports real Claude Desktop fallback progress only on the official download', () => {
    const target = { kind: 'external', tool: 'claudeDesktop' } as const
    const afterSwitch = (percent: number | null, switchedToOfficial = true) => keepForward('install', progressChange(
      target, 'external-clients:install-progress', { tool: target.tool, phase: 'downloading', percent, switchedToOfficial },
    )!)
    expect(afterSwitch(42)).toMatchObject({ step: 'official-download', percent: 42 })
    expect(afterSwitch(null)).toMatchObject({ step: 'install', percent: null })
    expect(afterSwitch(42, false)).toMatchObject({ step: 'install', percent: null })
    expect(keepForward('official-download', { step: 'install', percent: null }).step).toBe('install')
  })

  it('turns each installer\'s own words into the four steps', () => {
    expect(progressChange(codex, 'runtime:node-install-progress', { phase: 'downloading', percent: 41.6 })).toEqual({ kind: 'running', step: 'runtime', percent: 42 })
    expect(progressChange(codex, 'cli:install-progress', { provider: 'codex', state: 'started', message: installationQueueWaitingMessage })).toMatchObject({ kind: 'waiting' })
    expect(progressChange(codex, 'cli:install-progress', { provider: 'codex', stage: 'download', message: '' })).toEqual({ kind: 'running', step: 'download', percent: null })
    expect(progressChange(codex, 'cli:install-progress', { provider: 'codex', stage: 'verify', message: '' })).toMatchObject({ step: 'install' })
    expect(progressChange({ kind: 'codex-desktop' }, 'desktop:codex-install-progress', { phase: 'installing', percent: 80 })).toMatchObject({ step: 'install', cancellable: false })
    const agy = { kind: 'antigravity', target: 'cli' } as const
    expect(progressChange(agy, 'antigravity:install-progress', { target: 'cli', phase: 'downloading', percent: 5 })).toEqual({ kind: 'running', step: 'download', percent: 5 })
    expect(progressChange(agy, 'antigravity:install-progress', { target: 'cli', phase: 'installing' })).toMatchObject({ step: 'install', cancellable: false })
  })

  // 真的 Codex 安装就是这个顺序：查版本、装运行环境、下载、写入，第一个源不行时再换源下载一遍。
  it('never goes back a step when an installer starts over with another source', () => {
    const said = [
      ['cli:install-progress', { provider: 'codex', stage: 'version' }],
      ['runtime:node-install-progress', { phase: 'downloading', percent: 40 }],
      ['runtime:node-install-progress', { phase: 'complete', percent: 100 }],
      ['cli:install-progress', { provider: 'codex', stage: 'download' }],
      ['cli:install-progress', { provider: 'codex', stage: 'verify' }],
      ['cli:install-progress', { provider: 'codex', stage: 'switch-route' }],
      ['cli:install-progress', { provider: 'codex', stage: 'download', percent: 12 }],
      ['runtime:git-install-progress', { phase: 'downloading', percent: 80 }],
      ['cli:install-progress', { provider: 'codex', stage: 'final-check' }],
    ] as const
    let step: AgentInstallStep = 'runtime'
    const shown = said.map(([channel, payload]) => {
      const change = keepForward(step, progressChange(codex, channel, payload)!)
      step = change.step!
      return [change.step, change.percent]
    })
    expect(shown).toEqual([
      ['runtime', null], ['runtime', 40], ['runtime', null], ['download', null], ['install', null],
      ['install', null], ['install', null], ['install', null], ['install', null],
    ])
  })

  it('keeps the counted downloads of DeepSeek and writes no number for the steps that have none', () => {
    const deepseek = { kind: 'deepseek' } as const
    expect(progressChange(deepseek, 'harness:install-progress', { phase: 'downloading', percent: null })).toEqual({ kind: 'running', step: 'download', percent: null })
    expect(progressChange(deepseek, 'harness:install-progress', { phase: 'downloading', percent: 37 })).toEqual({ kind: 'running', step: 'download', percent: 37 })
    expect(progressChange(deepseek, 'harness:install-progress', { phase: 'verifying', percent: null })).toEqual({ kind: 'running', step: 'install', percent: null })
    expect(progressChange(codex, 'harness:install-progress', { phase: 'downloading', percent: 37 })).toBeNull()
  })

  it('ignores progress of another tool and raw installer output', () => {
    expect(progressChange(codex, 'cli:install-progress', { provider: 'claude', stage: 'download' })).toBeNull()
    expect(progressChange(codex, 'cli:install-progress', { provider: 'codex', stage: 'raw-output', message: 'npm http fetch' })).toBeNull()
    expect(progressChange({ kind: 'external', tool: 'workbuddy' }, 'external-clients:install-progress', { tool: 'claudeDesktop', phase: 'downloading' })).toBeNull()
    expect(progressChange(codex, 'cli:install-progress', 'text')).toBeNull()
  })

  it.each([
    [new Error('CERT_HAS_EXPIRED'), '系统时间'],
    [new TypeError('fetch failed', { cause: { code: 'CERT_NOT_YET_VALID' } }), '系统时间'],
    [new Error('SELF_SIGNED_CERT_IN_CHAIN'), '网络'],
    [new Error('npm 官方源：安全证书未通过校验'), '网络'],
  ] as const)('keeps certificate advice on both install pages (%#)', (error, nextStep) => {
    const home = classifyInstallFailure(error)
    const agents = describeInstallFailure(error, 'install', codex)
    expect(home).toEqual({ restart: false, kind: 'unknown', message: agents.detail })
    expect(agents.detail).toContain('证书')
    expect(agents.detail).toContain(nextStep)
    expect(agents.detail).not.toMatch(/网络连接中断|安装文件不完整|CERT_/)
    expect(agents.reason).toBeUndefined()
  })

  it('names the reasons a customer can act on', () => {
    expect(describeInstallFailure(new InstallAccountGateError('recharge'), 'install', codex).title).toBe('余额不足')
    expect(describeInstallFailure(new Error('getaddrinfo ENOTFOUND registry.npmjs.org'), 'update', codex)).toMatchObject({ reason: 'network', title: '更新未完成' })
  })

  it.each([
    ['C 盘空间不足，只剩 640 MB，请先清理 C 盘再试', 'disk-space'],
    ['DeepSeek Harness 安装失败：国内 npm 镜像：下载源出错；npm 官方源：下载源出错（错误码 E503）。', 'network'],
    ['DeepSeek Harness 安装失败：国内 npm 镜像：下载源出错；npm 官方源：下载源出错（错误码 E429）。', 'network'],
    ['已取消管理员授权，未安装 Node.js', 'elevation-declined'],
    ['此 Windows 账号没有管理员权限，请使用管理员账号登录', 'administrator-required'],
    ['EPERM: operation not permitted, rename', 'file-access'],
    ['请重启电脑后再安装', 'needs-restart'],
  ])('sorts %s the way the home page does', (raw, reason) => {
    expect(describeInstallFailure(new Error(raw), 'install', codex)).toMatchObject({ kind: 'failed', task: 'install', reason })
    const home = classifyInstallFailure(new Error(raw))
    expect(home.restart ? 'needs-restart' : home.retryable === false ? 'administrator-required' : home.kind).toBe(reason)
  })

  it('keeps what an installer says itself about something the home page never does', () => {
    const running = new Error('WorkBuddy 正在运行，文件被占用，请先关闭它再试')
    const kept = describeInstallFailure(running, 'install', { kind: 'external', tool: 'workbuddy' })
    expect(kept).toMatchObject({ title: '安装未完成', detail: running.message })
    expect(kept.reason).toBeUndefined()
    expect(describeInstallFailure(new Error('EPERM: rename'), 'install', { kind: 'external', tool: 'workbuddy' }).reason).toBe('file-access')
    expect(describeInstallFailure(new Error('Codex 正在运行，文件被占用，请先关闭它再试'), 'update', codex)).toMatchObject({ title: '更新未完成', detail: 'Codex 正在运行，文件被占用，请先关闭它再试' })
  })

  it.each([
    ['EBUSY: rename C:\\Users\\private', 'file-busy', '占用'],
    ['EPERM: rename C:\\Users\\private', 'file-access', '访问'],
    ['无法确认 DeepSeek Harness 安装目录权限', 'permission-check', '权限'],
    ['DeepSeek Harness 安装目录权限核对超时', 'permission-timeout', '超时'],
    ['DeepSeek Harness 运行环境版本检查超时', 'runtime-timeout', '运行环境'],
  ])('keeps the local DeepSeek failure on both pages without guessing a cause (%#)', (raw, reason, word) => {
    const error = new Error(raw)
    const failure = describeInstallFailure(error, 'install', { kind: 'deepseek' })
    expect(failure.reason).toBe(reason)
    expect(classifyInstallFailure(error)).toEqual({ restart: false, kind: reason })
    expect(failure.detail).toContain(word)
    expect(failure.detail).not.toMatch(/安全软件|网络|private|EPERM|EBUSY/)
  })

  it('never puts English, technical words, or local paths on screen', () => {
    for (const raw of ['EPERM: operation not permitted', 'npm 官方源：校验失败', '无法写入 C:\\Users\\zhang\\AppData', '无法写入 /Users/zhang/tools', '下载失败（错误码 ECONNRESET）', '请访问 https://example.com 重试']) {
      const failure = describeInstallFailure(new Error(raw), 'install', codex)
      expect(JSON.stringify(failure), raw).not.toMatch(/EPERM|npm|zhang|ECONN|https/)
      expect(customerSentence(new Error(raw), '请重试')).toBe('请重试')
    }
  })
})
