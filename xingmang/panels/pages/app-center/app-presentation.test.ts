import { describe, expect, it } from 'vitest'
import { appCenterItems } from '../../fixtures/app-center'
import { appPresentations, buildAppCards, describeAttention } from './app-presentation'

describe('buildAppCards', () => {
  it('keeps the page order whatever order the host reports', () => {
    const ids = buildAppCards([...appCenterItems].reverse()).map(({ appId }) => appId)
    expect(ids).toEqual(['workbench', 'canvas', 'companion', 'compare', 'mail', 'remote'])
  })

  it('leaves out apps the host does not report', () => {
    expect(buildAppCards(appCenterItems.filter(({ appId }) => appId !== 'mail')).map(({ appId }) => appId)).not.toContain('mail')
  })

  it('explains an unsupported app and falls back when no reason came with it', () => {
    const [first] = appCenterItems
    if (!first) throw new Error('missing fixture')
    const cards = buildAppCards([
      { ...first, availability: { status: 'unsupported-platform', reason: '需要 macOS 14 或更高版本' } },
      { ...first, appId: 'canvas', availability: { status: 'unsupported-platform', reason: null } },
      { ...first, appId: 'mail', availability: { status: 'needs-setup', reason: '尚未连接邮箱' } },
    ])
    expect(cards.map(({ unavailableReason }) => unavailableReason)).toEqual(['需要 macOS 14 或更高版本', '当前系统暂不支持', undefined])
  })
})

describe('describeAttention', () => {
  const [workbench] = appPresentations
  if (!workbench) throw new Error('missing presentation')

  it('reports only what waits for the customer', () => {
    expect(describeAttention(workbench, undefined)).toBeNull()
    expect(describeAttention(workbench, { kind: 'waiting', count: 0 })).toBeNull()
    expect(describeAttention(workbench, { kind: 'waiting', count: 1 })).toBe('1 项待确认')
    expect(describeAttention(workbench, { kind: 'waiting', count: 120 })).toBe('99+ 项待确认')
    expect(describeAttention(workbench, { kind: 'error', message: '登录已失效' })).toBe('登录已失效')
  })
})
