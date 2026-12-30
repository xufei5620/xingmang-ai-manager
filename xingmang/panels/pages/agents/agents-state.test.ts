import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { agentMoreTools, agentTools, withStatus } from '../../fixtures/agents'
import { announceProgress, describeProgress, describeStatus, filterMoreTools, filterTools, installStepsFor, missingToolIds, requiresManualInstall, sameUninstallTarget, sameUpdateTarget, spaceAfter, updateTargetId } from './agents-state'

describe('agents state', () => {
  const claudeUpdate = { ...agentTools[2], status: { kind: 'installed', version: '1.0', updateVersion: '2.0' }, updateRequiresUninstall: true } as const

  it('requires a complete target for both managed and external updates, including failed retries', () => {
    const selected = { ...claudeUpdate, uninstallTargetId: 'a'.repeat(64), uninstallExternal: false }
    const retry = { ...selected, canUninstall: false, status: { kind: 'failed', retryLabel: '重试', shortLabel: '更新失败', title: '更新未完成', detail: '请重试' } } as const
    expect(sameUpdateTarget(selected, retry)).toBe(false)
    expect(sameUpdateTarget(retry, { ...retry, status: { ...retry.status, needsAccount: true } })).toBe(false)
    for (const tool of [selected, retry, { ...selected, uninstallExternal: true }]) {
      expect(updateTargetId(tool)).toBe(selected.uninstallTargetId)
      expect(sameUpdateTarget(tool, { ...tool, modelId: 'other' })).toBe(true)
      for (const change of [
        { uninstallTargetId: undefined }, { uninstallTargetId: 'invalid' }, { uninstallExternal: undefined },
        { locationLabel: undefined }, { locationLabel: '   ' }, { updateRequiresUninstall: undefined },
      ]) {
        expect(sameUpdateTarget(tool, { ...tool, ...change })).toBe(false)
        expect(updateTargetId({ ...tool, ...change })).toBeUndefined()
      }
    }
  })

  it('never transfers update consent to another target, location or origin with random inputs', () => {
    fc.assert(fc.property(fc.string(), fc.string(), fc.boolean(), (id, path, external) => {
      const tool = { ...claudeUpdate, uninstallTargetId: id, uninstallExternal: external, locationLabel: path }
      expect(sameUpdateTarget(tool, { ...tool, uninstallTargetId: id + 'b' })).toBe(false)
      expect(sameUpdateTarget(tool, { ...tool, uninstallExternal: !external })).toBe(false)
      expect(sameUpdateTarget(tool, { ...tool, locationLabel: path + 'other' })).toBe(false)
    }))
  })

  it('never treats a failed update that requires removal as a missing tool during bulk installation', () => {
    const status = { kind: 'failed', shortLabel: '更新失败', title: '更新未完成', detail: '请重试', retryLabel: '重试' } as const
    expect(missingToolIds([{ ...claudeUpdate, status }])).toEqual([])
  })

  it('never transfers uninstall consent to another installation or a changed origin', () => {
    const selected = { ...agentTools[1], uninstallTargetId: 'a'.repeat(64), uninstallExternal: true }
    expect(sameUninstallTarget(selected, { ...selected, modelId: 'other' })).toBe(true)
    expect(sameUninstallTarget(agentTools[1], { ...agentTools[1] })).toBe(true)
    for (const change of [
      { id: 'claude' }, { uninstallTargetId: 'b'.repeat(64) }, { uninstallTargetId: undefined }, { uninstallExternal: false },
      { locationLabel: 'D:\\other' }, { canUninstall: false }, { status: { kind: 'checking' } as const },
    ]) {
      expect(sameUninstallTarget(selected, { ...selected, ...change })).toBe(false)
    }
  })

  it('names the pending cancellation and real Claude Desktop fallback progress', () => {
    expect(describeProgress({ kind: 'running', step: 'cancelling', percent: null })).toBe('已取消，正在等待系统安装结束')
    expect(describeProgress({ kind: 'running', step: 'official-download', percent: 42 })).toBe('正在从官网下载 42%')
  })

  it('never invents a percentage when the main process cannot report one', () => {
    expect(describeProgress({ kind: 'running', percent: null, step: 'download' })).toBe('正在下载')
    expect(describeProgress({ kind: 'running', percent: 62, step: 'download' })).toBe('正在下载 62%')
    expect(describeProgress({ kind: 'running', percent: null, step: 'install', updating: true })).toBe('正在更新')
    expect(describeProgress({ kind: 'waiting', percent: 0, step: 'runtime' })).toBe('等待安装')
    expect(describeProgress({ kind: 'running', percent: null, step: 'configure' })).toBe('正在配置 API Key')
  })

  it('says an uninstall is waiting its turn until it really starts', () => {
    const queued = { kind: 'waiting', percent: null, step: 'install', uninstalling: true, uncancellable: true } as const
    const started = { ...queued, kind: 'running' } as const
    expect([describeProgress(queued), describeStatus(queued)]).toEqual(['等待卸载', '等待卸载'])
    expect([describeProgress(started), describeStatus(started)]).toEqual(['正在卸载', '正在卸载'])
    expect(announceProgress([{ name: 'DeepSeek 桌面端', status: queued }])).toBe('DeepSeek 桌面端等待卸载')
    expect(announceProgress([{ name: 'DeepSeek 桌面端', status: started }])).toBe('DeepSeek 桌面端正在卸载')
  })

  it('has something to read out only when the step changes, not for every percent', () => {
    const codex = { name: 'Codex', status: { kind: 'running', percent: 12, step: 'download' } } as const
    expect(announceProgress([codex])).toBe('Codex 正在下载')
    expect(announceProgress([{ ...codex, status: { ...codex.status, percent: 80 } }])).toBe('Codex 正在下载')
    expect(announceProgress([codex, { name: 'Codex 桌面端', status: { kind: 'waiting', percent: null, step: 'runtime' } }, { name: 'Grok', status: { kind: 'installed' } }])).toBe('Codex 正在下载，Codex 桌面端等待安装')
    expect(announceProgress([])).toBe('')
  })

  it('does not call an undetected tool uninstalled', () => {
    expect(describeStatus({ kind: 'unknown' })).toBe('未能检测安装状态')
    expect(describeStatus({ kind: 'checking' })).toBe('正在检测')
    expect(describeStatus({ kind: 'not-installed', interrupted: true })).toBe('上次没装完')
    expect(describeStatus({ kind: 'installed' })).toBe('已安装')
    expect(describeStatus({ kind: 'installed', version: '1.42.0', updateVersion: '1.43.0' })).toBe('版本 1.42.0，1.43.0 可更新')
  })

  it('installs only what is known to be missing', () => {
    expect(missingToolIds(agentTools)).toEqual(['antigravity'])
    const partly = withStatus(withStatus(withStatus(agentTools, 'codex', { status: { kind: 'unknown' } }), 'claude', { status: { kind: 'checking' } }), 'grok', { status: { kind: 'not-installed' } })
    expect(missingToolIds(partly)).toEqual(['grok', 'antigravity'])
  })

  it('finds both DeepSeek tools but never installs the desktop app in bulk', () => {
    const both = filterTools(agentTools, ' deepseek ')
    expect(both.map(({ id }) => id)).toEqual(['deepseek', 'deepseek-desktop'])
    expect(requiresManualInstall('deepseek-desktop')).toBe(false)
    expect(requiresManualInstall('workbuddy')).toBe(true)
    const missing = both.map((tool) => ({ ...tool, status: { kind: 'not-installed' } as const }))
    expect(missingToolIds(missing)).toEqual(['deepseek'])
    expect(missingToolIds(withStatus(missing, 'deepseek-desktop', { desktopUnsupported: true }))).toEqual(['deepseek'])
    const failed = { kind: 'failed', shortLabel: '下载失败', title: '安装未完成', detail: '请重试', retryLabel: '重试' } as const
    expect(missingToolIds(withStatus(both, 'deepseek-desktop', { status: failed }))).toEqual([])
  })

  it('treats a failed update as still installed', () => {
    const failed = { kind: 'failed', shortLabel: '下载失败', title: '更新未完成', detail: '原来的版本仍可使用', retryLabel: '重试' } as const
    expect(describeStatus({ ...failed, installed: true })).toBe('已安装')
    expect(describeStatus(failed)).toBe('未安装')
    expect(missingToolIds(withStatus(agentTools, 'codex', { status: { ...failed, installed: true } }))).toEqual(['antigravity'])
    expect(missingToolIds(withStatus(agentTools, 'codex', { status: failed }))).toEqual(['codex', 'antigravity'])
  })

  it('searches both lists without caring about case or stray spaces', () => {
    expect(filterTools(agentTools, ' CODEX ').map(({ id }) => id)).toEqual(['codex', 'codex-desktop'])
    expect(filterMoreTools(agentMoreTools, 'kimi').map(({ id }) => id)).toEqual(['kimi'])
    expect(filterTools(agentTools, '')).toHaveLength(agentTools.length)
  })

  it.each([
    ['Codex CLI', 'codex'],
    ['Codex 命令行', 'codex'],
    [' codex命令行版 ', 'codex'],
    ['Codex Desktop', 'codex-desktop'],
    ['Claude 桌面端', 'claude-desktop'],
    ['Claude CLI', 'claude'],
    ['  ClAuDe   CODE  ', 'claude'],
    ['Grok CLI', 'grok'],
    ['Antigravity 命令行', 'antigravity'],
    ['Antigravity Desktop', 'antigravity-desktop'],
  ])('finds only the matching edition for %s in the preview catalog', (query, id) => {
    expect(filterTools(agentTools, query).map((tool) => tool.id)).toEqual([id])
  })

  it('leaves the API key step out for tools with their own accounts', () => {
    expect(installStepsFor(true).map(({ id }) => id)).toEqual(['runtime', 'download', 'install'])
    expect(installStepsFor(false)).toHaveLength(4)
  })

  it('separates latin names from the Chinese that follows', () => {
    expect(spaceAfter('Codex')).toBe('Codex ')
    expect(spaceAfter('Codex 桌面端')).toBe('Codex 桌面端')
  })
})
