import { describe, expect, it } from 'vitest'
import type { AgentInstallFailureReason } from '../../../core/agents-contract'
import type { FirstRunInstallState } from '../../../core/first-run-contract'
import { filterTools } from '../../pages/agents/agents-state'
import { describeInstall, readInstallView } from '../../pages/first-run/install-copy'
import { agentLooks, blankSnapshot, findAgentToolId, isAgentToolId, toAgentStatus, toAgentTools } from './agents-view'

describe('agents page view', () => {
  it.each([
    ['proxy-auth', 'network', '代理需要认证'],
    ['network-login', 'network', '上网认证'],
    ['content-mismatch', 'integrity-or-trust', '下载内容不符'],
  ] as const)('keeps %s and both help actions when the other page started the install', (downloadIssue, reason, title) => {
    const status = { kind: 'failed', task: 'install', reason, downloadIssue, shortLabel: '', title: '', detail: '' } as const
    const shown = toAgentStatus(status, 'windows')
    const view = readInstallView({ phase: 'failed', retryable: true, failureKind: reason, downloadIssue, retryPage: 'agents' } as FirstRunInstallState, true)
    const home = describeInstall(view!, 'Codex', 'windows')
    expect(home.title).toContain(title)
    expect(home.actions.map(({ label }) => label)).toEqual([reason === 'network' ? '去安装' : '重试', '检测网络', '查看步骤'])
    expect(shown).toMatchObject({ title: home.title, detail: home.detail, downloadIssue })
  })

  it('keeps the update warning and exact installation on a failed retry even without a separate uninstall action', () => {
    const base = blankSnapshot('checking')
    const selected = { updateRequiresUninstall: true, uninstallTargetId: 'ab'.repeat(32), uninstallExternal: false, locationLabel: '用户文件夹\\npm' } as const
    const failed = { kind: 'failed', task: 'update', installed: true, shortLabel: '更新失败', title: '更新未完成', detail: '稍后重试' } as const
    const claude = { ...base.tools[0], id: 'claude', updateRequiresUninstall: true } as const
    const [installed] = toAgentTools({ ...base, tools: [{ ...claude, status: { kind: 'installed', version: '1', updateVersion: '2' }, ...selected }] }, {}, 'windows')
    const [retry] = toAgentTools({ ...base, tools: [{ ...claude, status: failed, ...selected }] }, {}, 'windows')
    const [incomplete] = toAgentTools({ ...base, tools: [{ ...claude, status: failed }] }, {}, 'windows')
    expect(installed).toMatchObject(selected)
    expect(retry).toMatchObject({ ...selected, canUninstall: false })
    expect(incomplete.updateRequiresUninstall).toBe(true)
    expect(incomplete.uninstallTargetId).toBeUndefined()
  })

  it('keeps the selected CLI installation and its origin together on the agent card', () => {
    const base = blankSnapshot('checking')
    const selected = { uninstallTargetId: 'ab'.repeat(32), uninstallExternal: true, locationLabel: '用户文件夹\\npm', canUninstall: true }
    const [tool] = toAgentTools({
      ...base, tools: [{ ...base.tools[0], id: 'codex', status: { kind: 'installed', version: null, updateVersion: null }, ...selected }],
    }, {}, 'windows')
    expect(tool).toMatchObject(selected)
  })

  it.each([
    ['topup', '余额不足', '去充值'], ['sign-in', '请先登录', '去登录'],
  ] as const)('uses the %s action for an account refusal on the tools page', (actionHint, title, retryLabel) => {
    const failed = { kind: 'failed', task: 'install', actionHint, shortLabel: title, title, detail: '请先处理账号。' } as const
    expect(toAgentStatus(failed, 'macos')).toMatchObject({ title, retryLabel })
  })

  it('distinguishes desktop cards from command-line tools and still finds their previous names', () => {
    const tools = toAgentTools(blankSnapshot('unknown'), {}, 'windows')
    expect(tools.map(({ shortName, name }) => shortName ?? name)).toEqual([
      'DeepSeek', 'Codex', 'Claude Code', 'Grok', 'Antigravity',
      'DeepSeek 桌面端', 'Codex 桌面端', 'Claude 桌面端', 'WorkBuddy', 'Antigravity 桌面端',
    ])
    expect(filterTools(tools, 'Claude Desktop').map(({ id }) => id)).toEqual(['claude-desktop'])
    expect(filterTools(tools, 'DeepSeek Harness').map(({ id }) => id)).toEqual(['deepseek'])
    expect(filterTools(tools, 'Codex CLI').map(({ id }) => id)).toEqual(['codex'])
    expect(filterTools(tools, 'Codex 桌面端').map(({ id }) => id)).toEqual(['codex-desktop'])
  })

  it('passes on an explicit account mismatch without guessing from the source', () => {
    const [base] = blankSnapshot('checking').tools
    const installed = { ...base, status: { kind: 'installed', version: null, updateVersion: null }, sources: ['account'], source: null } as const
    const tools = toAgentTools({
      accountLabel: '星芒账号',
      tools: [{ ...installed, id: 'codex', usesAnotherAccount: true }, { ...installed, id: 'claude' }],
    }, {}, 'windows')
    expect(tools[0].usesAnotherAccount).toBe(true)
    expect(tools[1].usesAnotherAccount).toBeUndefined()
    expect(tools.map(({ sourceId }) => sourceId)).toEqual([undefined, undefined])
  })

  it('lets a customer choose the same official source to repair a damaged configuration', () => {
    const [base] = blankSnapshot('checking').tools
    const [tool] = toAgentTools({
      accountLabel: '星芒账号',
      tools: [{ ...base, id: 'claude', status: { kind: 'installed', version: null, updateVersion: null }, source: 'official', configIssue: 'broken' }],
    }, {}, 'windows')
    expect(tool.sourceId).toBeUndefined()
    expect(tool.configIssue).toBe('broken')
  })

  it('shows every tool as unread instead of checking forever when the first read fails', () => {
    const unread = blankSnapshot('unknown').tools
    expect(unread.map(({ id }) => id)).toEqual(Object.keys(agentLooks))
    expect(unread.every(({ status }) => status.kind === 'unknown')).toBe(true)
  })

  it('keeps DeepSeek desktop separate from the command line and preserves older snapshots', () => {
    const base = blankSnapshot('checking')
    expect(base.tools.filter(({ id }) => id.startsWith('deepseek')).map(({ id }) => id)).toEqual(['deepseek', 'deepseek-desktop'])
    const cli = { ...base.tools[0], id: 'deepseek', status: { kind: 'installed', version: '0.8.2', updateVersion: null } } as const
    const desktop = { ...cli, id: 'deepseek-desktop', status: { kind: 'not-installed' }, desktopUnsupported: true } as const
    const tools = toAgentTools({ ...base, tools: [cli, desktop] }, {}, 'windows')
    expect(tools[0]).toMatchObject({ id: 'deepseek', group: 'command-line', status: { version: '0.8.2' } })
    expect(tools[1]).toMatchObject({ id: 'deepseek-desktop', name: 'DeepSeek 桌面端', group: 'desktop', sources: [], desktopUnsupported: true, canReinstall: false })
    expect(toAgentTools({ ...base, tools: [cli] }, {}, 'windows')).toEqual([tools[0]])
    expect(findAgentToolId('dsh')).toBe('deepseek')
  })

  it.each(['codex', 'codex-desktop'] as const)('keeps the existing DeepSeek setup on %s separate from selectable sources and cached models', (id) => {
    const [base] = blankSnapshot('checking').tools
    const [tool] = toAgentTools({
      accountLabel: '星芒账号',
      tools: [{
        ...base, id, status: { kind: 'installed', version: null, updateVersion: null },
        sources: ['account', 'official', 'customer-own-credential'], codexDeepSeek: true, source: null, modelId: null,
      }],
    }, { [id]: ['cached-model'] }, 'windows')
    expect(tool.sourceNotice).toBe('正在使用 DeepSeek 开放平台（自己的密钥）')
    expect(tool.sources.map((source) => source.id)).toEqual(['account', 'official', 'own-key'])
    expect(tool.sourceId).toBeUndefined()
    expect(tool.modelId).toBeUndefined()
    expect(tool.models).toEqual([])
  })

  it('does not infer the DeepSeek platform from an unknown source or a personal key', () => {
    const [base] = blankSnapshot('checking').tools
    const tools = toAgentTools({
      accountLabel: '星芒账号',
      tools: [{ ...base, id: 'codex', source: null }, { ...base, id: 'codex-desktop', source: 'customer-own-credential' }],
    }, {}, 'windows')
    for (const tool of tools) expect(tool.sourceNotice).toBeUndefined()
  })

  it('names the sources in customer words and keeps the model in use even when it is not listed', () => {
    const [base] = blankSnapshot('checking').tools.filter(({ id }) => id === 'codex')
    const [tool] = toAgentTools({
      accountLabel: '星芒账号',
      tools: [{ ...base, status: { kind: 'installed', version: '1.2.0', updateVersion: null }, sources: ['account', 'official', 'customer-own-credential'], source: 'account', modelId: 'model-b' }],
    }, { codex: ['model-a'] }, 'windows')
    expect(tool.sources).toEqual([
      { id: 'account', label: '星芒账号', detail: '使用账号余额或订阅' },
      { id: 'official', label: '官方账号', detail: 'ChatGPT 账号' },
      { id: 'own-key', label: '自有 API Key', detail: '使用指定的密钥' },
    ])
    expect(tool.models?.map(({ id }) => id)).toEqual(['model-b', 'model-a'])
    expect(tool.sourceNotice).toBeUndefined()
    expect(tool.status).toEqual({ kind: 'installed', version: '1.2.0', updateVersion: undefined })
    expect(toAgentTools({ accountLabel: '星芒账号', tools: [{ ...base, source: 'customer-own-credential' }] }, {}, 'windows')[0].sourceId).toBe('own-key')
  })

  it('tells an update or an uninstall apart from an install', () => {
    const running = { kind: 'running', step: 'install', percent: null, cancellable: false } as const
    expect(toAgentStatus({ ...running, task: 'uninstall' }, 'windows')).toMatchObject({ uninstalling: true, updating: false, uncancellable: true })
    expect(toAgentStatus({ ...running, task: 'update' }, 'windows')).toMatchObject({ uninstalling: false, updating: true })
  })

  // 同一次没装成，两页写的要是同一句、给同样的按钮。
  it.each<[AgentInstallFailureReason, Partial<FirstRunInstallState>, string, string | undefined]>([
    ['network', { failureKind: 'network' }, '网络连接中断', '重试'],
    ['elevation-declined', { failureKind: 'elevation-declined' }, '未获得 Windows 授权', '重新授权'],
    ['administrator-required', { failureKind: 'elevation-declined', retryable: false }, '需要管理员账号', '重试'],
    ['disk-space', { failureKind: 'disk-space' }, '磁盘空间不足', '重试'],
    ['antivirus-or-permission', { failureKind: 'antivirus-or-permission' }, '安装文件被安全软件拦截', '重试'],
    ['file-access', { failureKind: 'file-access' }, '无法访问安装文件', '重试'],
    ['file-busy', { failureKind: 'file-busy' }, '安装文件被占用', '重试'],
    ['permission-check', { failureKind: 'permission-check' }, '无法确认安装目录权限', '重试'],
    ['permission-timeout', { failureKind: 'permission-timeout' }, '核对安装权限超时', '重试'],
    ['runtime-timeout', { failureKind: 'runtime-timeout' }, '检查运行环境超时', '重试'],
    ['integrity-or-trust', { failureKind: 'integrity-or-trust' }, '安装文件不完整', '重试'],
    ['needs-restart', { phase: 'needs-restart' }, '需要重启电脑', undefined],
  ])('words a failed install (%s) exactly like the home page does', (reason, state, title, retryLabel) => {
    const own = { shortLabel: '安装未完成', title: '安装未完成', detail: '' }
    const shown = toAgentStatus({ kind: 'failed', task: 'install', reason, ...own }, 'windows')
    const view = readInstallView({ phase: 'failed', retryable: true, ...state } as FirstRunInstallState, false)
    const home = describeInstall(view!, 'Codex', 'windows')
    expect(shown).toMatchObject({ shortLabel: title, title: home.title, detail: home.detail })
    // 要重启的，两页都给「立即重启」，不给「重试」：没重启之前再装一遍也用不了。
    expect(home.actions.find(({ id }) => id === 'install')?.label).toBe(retryLabel)
    expect(shown).toHaveProperty('retryLabel', retryLabel)
    expect(shown).toHaveProperty('restartLabel', reason === 'needs-restart' ? '立即重启' : undefined)
    expect(home.actions.find(({ id }) => id === 'restart')?.label).toBe(reason === 'needs-restart' ? '立即重启' : undefined)
  })

  it('keeps a network timeout from a home retry distinct from a lost connection', () => {
    const card = {
      kind: 'failed', task: 'install', reason: 'network', networkTimeout: true,
      shortLabel: '安装未完成', title: '安装未完成', detail: '网络连接超时，请检查网络后重试。',
    } as const
    expect(toAgentStatus(card, 'windows')).toMatchObject({
      shortLabel: '网络连接超时', title: '网络连接超时', detail: '请检查网络后重试。', retryLabel: '重试',
    })
  })

  it('writes how much space is missing when it is known, and says update when it was one', () => {
    const own = { shortLabel: '更新未完成', title: '更新未完成', detail: '' }
    const diskSpace = { requiredBytes: 1024 ** 3, availableBytes: 640 * 1024 ** 2, volumeLabel: 'C 盘' }
    expect(toAgentStatus({ kind: 'failed', task: 'install', reason: 'disk-space', diskSpace, ...own }, 'windows')).toMatchObject({ title: 'C 盘空间不足', detail: '需要 1.0 GB，剩余 0.6 GB。' })
    expect(toAgentStatus({ kind: 'failed', task: 'update', installed: true, reason: 'network', ...own }, 'windows')).toMatchObject({ detail: '恢复连接后可继续更新。', installed: true })
    expect(toAgentStatus({ kind: 'failed', task: 'install', ...own, detail: '请重启星芒 AI 后重试。' }, 'windows')).toMatchObject({ title: '更新未完成', detail: '请重启星芒 AI 后重试。', retryLabel: '重试' })
  })

  it('hands on that an install was cut off by quitting', () => {
    expect(toAgentStatus({ kind: 'not-installed', interrupted: true }, 'windows')).toEqual({ kind: 'not-installed', interrupted: true })
    expect(toAgentStatus({ kind: 'not-installed' }, 'windows')).toEqual({ kind: 'not-installed' })
    expect(toAgentStatus({ kind: 'not-installed', needsAuthorization: true }, 'windows')).toEqual({ kind: 'not-installed', needsAuthorization: true })
  })

  it('offers the terminal only for tools that start on the home page and have one', () => {
    const tools = toAgentTools(blankSnapshot('unknown'), {}, 'windows')
    expect(tools.filter(({ canOpenInTerminal }) => canOpenInTerminal).map(({ id }) => id)).toEqual(['codex', 'claude'])
    expect(findAgentToolId('codex')).toBe('codex')
    expect(findAgentToolId('dsh')).toBe('deepseek')
    expect(findAgentToolId('grok')).toBeUndefined()
  })

  it('only accepts tools it knows', () => {
    expect(isAgentToolId('codex')).toBe(true)
    expect(isAgentToolId('toString')).toBe(false)
  })
})
