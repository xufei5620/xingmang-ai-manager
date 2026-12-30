import { describe, expect, it } from 'vitest'
import { uninstallCopyNotice, uninstallHandOffMessage, uninstallHandOffNotice } from './uninstall-handoff'

describe('uninstallCopyNotice', () => {
  it('never promises a remaining copy when the follow-up inspection was inconclusive', () => {
    const notice = uninstallCopyNotice({
      outcome: 'uninstalled', previousVersion: '1.0.0', removedDirectory: 'D:\\Selected',
      remainingUnknown: true, remainingDirectory: 'D:\\Unverified',
    }, { name: 'Claude Code', switchStopped: true })
    expect(notice?.tone).toBe('warn')
    expect(notice?.text).toContain('已卸载「D:\\Selected」')
    expect(notice?.text).toContain('尚未确认是否还有其他副本')
    expect(notice?.text).toContain('已停止换装')
    expect(notice?.text).not.toMatch(/已保留|Unverified/)
  })
})

describe('uninstallHandOffNotice', () => {
  it('turns a hand-off to the normal-permission window into a neutral notice', () => {
    expect(uninstallHandOffNotice({ outcome: 'delegated', previousVersion: '1.0.0' })).toBe(uninstallHandOffMessage)
  })

  it('stays out of the way for every other outcome', () => {
    expect(uninstallHandOffNotice({ outcome: 'uninstalled', previousVersion: '1.0.0' })).toBeNull()
    expect(uninstallHandOffNotice({ outcome: 'not-installed', previousVersion: null })).toBeNull()
    expect(uninstallHandOffNotice({
      outcome: 'manual-required',
      previousVersion: '1.0.0',
      error: '没卸干净',
      manualHelp: { reason: '文件被占用', manualCommand: null },
    })).toBeNull()
  })
})
