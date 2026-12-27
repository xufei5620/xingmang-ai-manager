import { describe, expect, it } from 'vitest'
import { InstallAccountGateError } from '../install-account-gate'
import { installationQueueWaitingMessage } from '../installation-queue-copy'
import { customerSentence, describeInstallFailure, progressChange } from './install-progress'

const codex = { kind: 'cli', provider: 'codex' } as const

describe('install progress', () => {
  it('turns each installer\'s own words into the four steps', () => {
    expect(progressChange(codex, 'runtime:node-install-progress', { phase: 'downloading', percent: 41.6 })).toEqual({ kind: 'running', step: 'runtime', percent: 42 })
    expect(progressChange(codex, 'cli:install-progress', { provider: 'codex', state: 'started', message: installationQueueWaitingMessage })).toMatchObject({ kind: 'waiting' })
    expect(progressChange(codex, 'cli:install-progress', { provider: 'codex', stage: 'download', message: '' })).toEqual({ kind: 'running', step: 'download', percent: null })
    expect(progressChange(codex, 'cli:install-progress', { provider: 'codex', stage: 'verify', message: '' })).toMatchObject({ step: 'install' })
    expect(progressChange({ kind: 'codex-desktop' }, 'desktop:codex-install-progress', { phase: 'installing', percent: 80 })).toMatchObject({ step: 'install', cancellable: false })
    expect(progressChange({ kind: 'antigravity', target: 'cli' }, 'antigravity:install-progress', { target: 'cli', phase: 'downloading', percent: 5 })).toMatchObject({ percent: 5, cancellable: false })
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

  it('names the reasons a customer can act on', () => {
    expect(describeInstallFailure(new Error('C 盘空间不足，只剩 640 MB，请先清理 C 盘再试'), 'install')).toMatchObject({ shortLabel: 'C 盘空间不足', detail: 'C 盘空间不足，只剩 640 MB，请先清理 C 盘再试' })
    expect(describeInstallFailure(new InstallAccountGateError('recharge'), 'install').title).toBe('余额不足')
    expect(describeInstallFailure(new Error('getaddrinfo ENOTFOUND registry.npmjs.org'), 'update')).toMatchObject({ title: '网络连接失败', detail: '请检查网络后重新更新。' })
  })

  it('never puts English, technical words, or local paths on screen', () => {
    for (const raw of ['EPERM: operation not permitted', 'npm 官方源：校验失败', '无法写入 C:\\Users\\zhang\\AppData', '无法写入 /Users/zhang/tools', '下载失败（错误码 ECONNRESET）', '请访问 https://example.com 重试']) {
      const failure = describeInstallFailure(new Error(raw), 'install')
      expect(JSON.stringify(failure), raw).not.toMatch(/EPERM|npm|zhang|ECONN|https/)
      expect(customerSentence(new Error(raw), '请重试')).toBe('请重试')
    }
  })
})
