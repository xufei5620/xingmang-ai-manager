import { afterEach, describe, expect, it } from 'vitest'
import { setRendererUiLanguage } from '@/i18n/i18n'
import { formatCliUserFacingDetail } from './cli-user-facing-detail'

describe('formatCliUserFacingDetail', () => {
  afterEach(async () => {
    await setRendererUiLanguage('en')
  })

  it('localizes server-managed, AppImage, and WSL status details', async () => {
    await setRendererUiLanguage('zh')

    expect(
      formatCliUserFacingDetail(
        'CLI registration is managed on the Orca server, not in the web browser.'
      )
    ).toBe('CLI 注册由 Orca 服务器管理，而非在网页浏览器中进行。')
    expect(
      formatCliUserFacingDetail(
        '/usr/local/bin/orca does not point to the current Orca AppImage payload.'
      )
    ).toBe('/usr/local/bin/orca 未指向当前的 Orca AppImage 内容。')
    expect(
      formatCliUserFacingDetail(
        'Ubuntu is no longer an installed WSL distro, so nothing is registered in it.'
      )
    ).toBe('Ubuntu 已不再是已安装的 WSL 发行版，因此其中未注册任何内容。')
    expect(
      formatCliUserFacingDetail(
        'WSL (Ubuntu) did not respond in time. It may still be starting; refresh to try again.'
      )
    ).toBe('WSL（Ubuntu）未在时限内响应。它可能仍在启动中；请刷新后重试。')
    expect(
      formatCliUserFacingDetail(
        "Error invoking remote method 'cli:installWsl': WslCliUnreachableError: WSL (Ubuntu) did not respond in time. It may still be starting; try again."
      )
    ).toBe('WSL（Ubuntu）未在时限内响应。它可能仍在启动中；请重试。')
    expect(formatCliUserFacingDetail('Unknown CLI status detail')).toBe('Unknown CLI status detail')
  })
})
