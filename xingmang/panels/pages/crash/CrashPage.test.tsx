import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CrashPage, type CrashPageProps } from './CrashPage'

const windowActions = { minimize() {}, toggleMaximize() {}, close() {} }

function render(overrides: Partial<CrashPageProps> = {}): string {
  return renderToStaticMarkup(
    <CrashPage
      platform="windows"
      theme="light"
      windowActions={windowActions}
      failedAgain
      canReturnToClassic={false}
      supportQrUrl="data:image/svg+xml,support"
      onReload={async () => {}}
      onExportReport={async () => undefined}
      onOpenReportFolder={async () => {}}
      onReturnToClassic={async () => {}}
      {...overrides}
    />,
  )
}

describe('crash page markup', () => {
  it('keeps the window buttons, which the system only draws on macOS', () => {
    expect(render()).toContain('aria-label="关闭"')
    expect(render({ platform: 'macos' })).not.toContain('aria-label="关闭"')
  })

  it('shows the code it was given and announces what happened', () => {
    expect(render()).toContain('src="data:image/svg+xml,support"')
    expect(render()).toMatch(/role="alert"><h1[^>]*>界面仍无法加载</)
    expect(render({ supportQrUrl: undefined })).not.toContain('客服二维码')
  })

  it('needs nothing from the account, the sidebar or any other page', () => {
    expect(render()).not.toMatch(/xm-sidebar|余额|充值|返回首页/)
  })
})
