import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { appCenterAttention, appCenterItems, appCenterRecentWorks, appCenterWorks } from '../../fixtures/app-center'
import { AppCenterPage } from './AppCenterPage'
import type { AppCenterPageProps } from './types'

function doNothing() {}
function succeed() {
  return { ok: true } as const
}

function succeedImport() {
  return { ok: true, workId: 'page-1' } as const
}

function render(change: Partial<AppCenterPageProps> = {}): string {
  return renderToStaticMarkup(
    <AppCenterPage
      sessionRevision={1}
      apps={{ status: 'ready', data: appCenterItems }}
      attention={appCenterAttention}
      works={{ status: 'ready', data: { added: appCenterWorks, recent: appCenterRecentWorks } }}
      onReloadApps={doNothing}
      onReloadWorks={doNothing}
      onOpenApp={doNothing}
      onOpenWork={doNothing}
      onSetInMyApps={succeed}
      onSetWorkInSidebar={succeed}
      onAddWork={succeed}
      onRemoveWork={succeed}
      onNotify={doNothing}
      {...change}
    />,
  )
}

describe('AppCenterPage', () => {
  it('reads out what waits for the customer together with the app name', () => {
    const html = render()
    expect(html).toContain('aria-label="打开智能编程，1 项待确认"')
    expect(html).toContain('aria-label="打开无限画布"')
    expect(html).toContain('aria-label="打开邮件汇报，3 封待回复"')
  })

  it('reads out the specific mail failure or the exact reply count', () => {
    const message = 'Gmail 的应用专用密码已失效，请重新连接'
    const failed = render({ attention: { mail: { kind: 'error', message } } })
    expect(failed).toContain(`aria-label="打开邮件汇报，${message}"`)
    expect(failed).not.toContain('封待回复')
    expect(render({ attention: { mail: { kind: 'waiting', count: 120 } } })).toContain('aria-label="打开邮件汇报，120 封待回复"')
  })

  it('offers to pin or unpin depending on what the sidebar shows', () => {
    const html = render()
    expect(html).toContain('aria-label="从侧边栏移除：智能编程"')
    expect(html).toContain('aria-label="添加到侧边栏：手机遥控"')
  })

  it('gives teamwork a card without a pin, and only when it is connected', () => {
    const html = render({ onOpenTeamwork: doNothing })
    expect(html).toContain('aria-label="打开多 AI 分工"')
    expect(html).not.toContain('侧边栏：多 AI 分工')
    expect(render()).not.toContain('多 AI 分工')
  })

  it('never nests one button inside another', () => {
    const depth = [...render().matchAll(/<(\/?)button\b/g)].reduce((state, [, close]) => {
      const now = state.now + (close ? -1 : 1)
      return { now, most: Math.max(state.most, now) }
    }, { now: 0, most: 0 })
    expect(depth).toEqual({ now: 0, most: 1 })
  })

  it('shows why an app cannot run here and gives nothing to press on it', () => {
    const html = render({
      apps: { status: 'ready', data: appCenterItems.map((item) => item.appId === 'remote' ? { ...item, availability: { status: 'unsupported-platform', reason: '当前系统暂不支持手机遥控' } } : item) },
    })
    expect(html).toContain('当前系统暂不支持手机遥控')
    expect(html).not.toContain('打开手机遥控')
    expect(html).not.toContain('侧边栏：手机遥控')
  })

  it('keeps loading, failed and empty apart', () => {
    const loading = render({ apps: { status: 'loading' }, works: { status: 'loading' } })
    expect(loading).toContain('正在读取应用')
    expect(loading).toContain('正在读取作品')
    expect(loading).not.toContain('重新读取')
    const failed = render({ apps: { status: 'failed' }, works: { status: 'failed', message: '作品文件夹打不开' } })
    expect(failed).toContain('应用读取失败')
    expect(failed).toContain('作品文件夹打不开')
    expect(failed).toContain('重新读取')
  })

  it('offers to import a page even when there is no work yet, and only when that is connected', () => {
    const empty = { status: 'ready', data: { added: [], recent: [] } } as const
    expect(render({ works: empty, onImportPage: succeedImport })).toContain('添加作品')
    expect(render({ works: undefined, onImportPage: succeedImport })).not.toContain('我的作品')
  })

  it('hides the works section when there is nothing to show or add', () => {
    expect(render({ works: { status: 'ready', data: { added: [], recent: [] } } })).not.toContain('我的作品')
    expect(render({ works: { status: 'ready', data: { added: appCenterWorks, recent: [] } } })).not.toContain('添加作品')
    expect(render({ works: { status: 'ready', data: { added: [], recent: appCenterRecentWorks } } })).toContain('添加作品')
  })

  it('explains unreadable names, tags and bin entries beside usable works without opening a menu', () => {
    const html = render({ works: { status: 'ready', data: { added: appCenterWorks, recent: appCenterRecentWorks, metadataUnavailable: true } } })
    expect(html).toContain('role="alert"')
    expect(html).toMatch(/名字.*标签.*回收站.*暂时隐藏.*原文件/)
    expect(html).toContain('重新读取')
    expect(html).toContain('添加作品')
    expect(html).toContain(appCenterWorks[0].title)
    expect(render()).not.toContain('回收站')
  })

  it('still explains hidden works when no record can be read and import is unavailable', () => {
    const html = render({ works: { status: 'ready', data: { added: [], recent: [], metadataUnavailable: true } } })
    expect(html).toContain('我的作品')
    expect(html).toContain('回收站')
    expect(html).toContain('重新读取')
    expect(html).not.toContain('添加作品')
  })

  it('warns about deleted works before offering recovery for damaged records, even when all works are hidden', () => {
    const metadataRecoveryId = 'a'.repeat(32)
    const works = { status: 'ready', data: { added: [], recent: [], metadataUnavailable: true, metadataRecoveryId } } as const
    const html = render({ works, onRecoverMetadata: succeed })
    expect(html).toContain('重新读取')
    expect(html).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>照样显示<\/button>/)
    expect(html).toContain('删掉过的可能会重新出现')
    expect(html).not.toContain(metadataRecoveryId)
    expect(render({ works })).not.toContain('照样显示')
  })

  it('never offers recovery for temporary read errors, newer records or a stray recovery id', () => {
    const visible = { added: appCenterWorks, recent: appCenterRecentWorks }
    const unavailable = render({ works: { status: 'ready', data: { ...visible, metadataUnavailable: true } }, onRecoverMetadata: succeed })
    expect(unavailable).toContain('重新读取')
    expect(unavailable).not.toContain('照样显示')
    expect(unavailable).not.toContain('删掉过的可能会重新出现')
    const emptyId = render({ works: { status: 'ready', data: { ...visible, metadataUnavailable: true, metadataRecoveryId: '' } }, onRecoverMetadata: succeed })
    expect(emptyId).not.toContain('照样显示')
    const available = render({ works: { status: 'ready', data: { ...visible, metadataRecoveryId: 'a'.repeat(32) } }, onRecoverMetadata: succeed })
    expect(available).not.toContain('照样显示')
    expect(available).not.toContain('回收站')
  })
})
