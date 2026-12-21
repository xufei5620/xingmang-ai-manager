import { renderToStaticMarkup } from 'react-dom/server'
import QRCode from 'qrcode'
import { describe, expect, it, vi } from 'vitest'
import { sub2ApiSupportServiceUrl, supportServiceUrl } from '../../../../electron/relay-sites'
import { supportQrImage, WelcomeScreen } from './index'

function renderWelcome(packageSite?: 'xm' | 'api') {
  return renderToStaticMarkup(<WelcomeScreen packageSite={packageSite} onLogin={vi.fn()} onRegister={vi.fn()} onLegal={vi.fn()} />)
}

describe('Orca welcome screen', () => {
  it('uses the original starfield, the four current tools and local actions before sign-in', () => {
    const html = renderWelcome()
    expect(html).toContain('安装即用的<br/>AI 编程工具')
    expect(html).toContain('data-testid="welcome-starfield"')
    expect(html.match(/class="auth-orbit-satellite"/g)).toHaveLength(4)
    for (const label of ['Claude Code', 'Codex CLI', 'Antigravity', 'Grok Build']) expect(html).toContain(label)
    expect(html).not.toMatch(/Gemini|Grok CLI|type="password"|<a |<form/)
    for (const id of ['theme', 'login', 'register', 'steps', 'terms', 'privacy', 'support', 'help']) {
      expect(html).toContain('data-testid="welcome-' + id + '"')
    }
  })

  it('keeps registration and video copy out of the historical package', () => {
    expect(renderWelcome('xm')).toContain('视频剪辑')
    const history = renderWelcome('api')
    expect(history).toContain('data-testid="welcome-login"')
    expect(history).not.toMatch(/注册新账号|视频剪辑|welcome-register/)
  })

  it('encodes the same local QR image as the original welcome page for each package', async () => {
    const options = { width: 192, margin: 1, errorCorrectionLevel: 'M' } as const
    const xm = await supportQrImage()
    const history = await supportQrImage('api')
    expect(xm).toMatch(/^data:image\/png;base64,/)
    expect(xm).toBe(await QRCode.toDataURL(supportServiceUrl, options))
    expect(history).toBe(await QRCode.toDataURL(sub2ApiSupportServiceUrl, options))
    expect(xm).not.toBe(history)
  })
})
