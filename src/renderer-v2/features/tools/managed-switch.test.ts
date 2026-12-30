import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { managedSwitchConfirmation, managedSwitchVersion } from './managed-switch'

describe('managed switch version', () => {
  const pinned = { recommendedVersion: '2.1.277', blockedReason: null, onRecommended: false, pinned: true, rollbackAvailable: true, recommendedIsNewer: true }

  it('installs exactly the version the button named', () => {
    expect(managedSwitchVersion({ latestVersion: '2.1.288', versionAdvice: pinned }, '2.1.280')).toBe('2.1.280')
  })

  it('lands where an unnamed install would: the pinned recommendation, otherwise the latest release', () => {
    expect(managedSwitchVersion({ latestVersion: '2.1.288', versionAdvice: pinned })).toBe('2.1.277')
    expect(managedSwitchVersion({ latestVersion: '2.1.288', versionAdvice: { ...pinned, pinned: false } })).toBe('2.1.288')
    expect(managedSwitchVersion({ latestVersion: '2.1.288', versionAdvice: null })).toBe('2.1.288')
  })

  it('falls back to the recommendation when the latest release was not read, and to nothing without either', () => {
    expect(managedSwitchVersion({ latestVersion: null, versionAdvice: { ...pinned, pinned: false } })).toBe('2.1.277')
    expect(managedSwitchVersion({ latestVersion: null, versionAdvice: null })).toBeNull()
  })
})

describe('managed switch confirmation', () => {
  it('names the selected copy and the version to install after explicit approval', () => {
    const prompt = managedSwitchConfirmation('2.1.277', { targetId: 'a'.repeat(64), directory: 'D:\\Claude', external: true })
    expect(prompt).toMatchObject({
      title: '是否改用星芒安装的 Claude Code？',
      requireAck: true,
      okLabel: '改用星芒安装',
    })
    const html = renderToStaticMarkup(prompt.body)
    expect(html).toContain('本机的 Claude Code 由官方安装器安装，星芒无法直接更新。')
    expect(html).toContain('D:\\Claude')
    expect(html).toContain('确认没有其他副本后再安装 2.1.277。')
    expect(html).toContain('工具配置、账号数据和历史记录均会保留。')
  })
})
