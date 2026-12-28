import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TopBar, TopBarNews, type TopBarProps } from './TopBar'
import type { DesktopPlatform } from './types'

function doNothing() {}

const windowActions = { minimize: doNothing, toggleMaximize: doNothing, close: doNothing }

function render(props: TopBarProps, platform: DesktopPlatform = 'windows'): string {
  return renderToStaticMarkup(<TopBar {...props} platform={platform} windowActions={windowActions} />)
}

function bell(unreadCount: number, open = false): TopBarProps {
  return { messages: { unreadCount, open, onOpen: doNothing } }
}

describe('top bar', () => {
  it('says how many messages are unread and marks the bell only while there are some', () => {
    expect(render(bell(2))).toContain('aria-label="消息，2 条未读"')
    expect(render(bell(2))).toContain('<i></i>')
    expect(render(bell(0))).toContain('aria-label="消息"')
    expect(render(bell(0))).not.toContain('<i></i>')
    expect(render(bell(0, true))).toContain('aria-expanded="true"')
  })

  it('leaves the bell out until messages are open', () => {
    expect(render({})).not.toContain('消息')
  })

  it('keeps room for the window buttons that macOS draws by itself', () => {
    expect(render({}).match(/class="xm-window-controls"/g)).toHaveLength(1)
    expect(render({}, 'macos')).not.toContain('xm-window-controls')
  })

  it('shows one line of news with its whole title on hover and its own way to close it', () => {
    const html = render({ news: <TopBarNews title="元旦充值满赠" onOpen={doNothing} onClose={doNothing} /> })
    expect(html).toContain('title="元旦充值满赠"')
    expect(html).toContain('aria-label="关闭这条公告"')
    expect(render({})).not.toContain('xm-topbar-news')
  })
})
