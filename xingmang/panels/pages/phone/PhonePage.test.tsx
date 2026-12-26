import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RemoteControlSnapshot } from '../../../core/remote-control-contract'
import { phoneSample } from '../../fixtures/phone'
import { PhonePage } from './PhonePage'

function doNothing() {}

const actions = { loadError: null, busyChannel: null, back: { label: '应用中心', onBack: doNothing }, onReload: doNothing, onAction: doNothing, onManage: doNothing, onPreferenceChange: doNothing }

function render(change: Partial<RemoteControlSnapshot> = {}) {
  return renderToStaticMarkup(<PhonePage {...actions} snapshot={{ ...phoneSample, ...change }} />)
}

function button(html: string, label: string): string | undefined {
  return html.match(/<button[^>]*>/g)?.find((tag) => tag.includes(`aria-label="${label}"`))
}

describe('PhonePage', () => {
  it('offers to manage that channel and to connect the other one', () => {
    const html = render()
    expect(button(html, '管理飞书')).toBeDefined()
    expect(button(html, '连接微信')).toBeDefined()
    expect(button(html, '连接飞书')).toBeUndefined()
    expect(button(html, '管理微信')).toBeUndefined()
  })

  it('says what view-only really blocks once it is on', () => {
    expect(render()).not.toContain('不能下达任务')
    expect(render({ preferences: { notifyOnRequest: true, notifyOnComplete: true, viewOnly: true, autoStart: false } })).toContain('不能下达任务或同意操作')
  })

  it('draws neither channels nor switches before anything has been read', () => {
    const html = renderToStaticMarkup(<PhonePage {...actions} snapshot={null} />)
    expect(html).not.toContain('role="switch"')
    expect(html).not.toContain('连接微信')
    expect(renderToStaticMarkup(<PhonePage {...actions} snapshot={null} loadError="暂时无法读取" />)).toContain('重新读取')
  })

  it('hides the switches and blocks connecting while the settings are unreadable', () => {
    const html = render({ preferences: null })
    expect(html).not.toContain('role="switch"')
    expect(html).toContain('重新读取')
    expect(button(html, '连接微信')).toContain('disabled')
  })

  it('blocks connecting but still lets the customer remove a binding when remote control is unavailable', () => {
    const html = render({ unavailableReason: '星芒正以管理员身份运行，无法使用手机遥控' })
    expect(html).toContain('星芒正以管理员身份运行')
    expect(button(html, '连接微信')).toContain('disabled')
    expect(button(html, '管理飞书')).not.toContain('disabled')
  })

  it('says why a channel looks free when another account is using it on this computer', () => {
    const channels = phoneSample.channels.map((channel) => ({ ...channel, state: 'not-connected' as const, boundPerson: null, customerMessage: '由另一个账号连接' }))
    expect(render({ channels })).toContain('由另一个账号连接')
  })

  it('does not promise that notifications reach WeChat', () => {
    expect(render()).not.toContain('通知可能无法送达')
    const channels = phoneSample.channels.map((channel) => ({ ...channel, state: 'connected' as const }))
    expect(render({ channels })).toContain('通知可能无法送达')
  })

  it('keeps the sample phone out of reach of the keyboard and screen readers', () => {
    const html = render()
    const picture = html.slice(html.indexOf('class="phone-picture"'), html.indexOf('class="phone-side"'))
    expect(picture).toContain('aria-hidden="true"')
    expect(picture).not.toContain('<button')
  })
})
