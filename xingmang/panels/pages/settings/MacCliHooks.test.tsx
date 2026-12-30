import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { RemoveCliHooksDialog } from './UpdateDialogs'
import { UpdatePage } from './UpdatePage'

vi.mock('../../ui/Dialog', () => ({ Dialog: ({ children }: { children: ReactNode }) => children }))

function drawPage(change: Partial<Parameters<typeof UpdatePage>[0]>) {
  return renderToStaticMarkup(<UpdatePage checkUpdatesOnStart state={{ status: 'current' }} currentVersion="1.0.0" dark={false} releases={[]}
    downloadAutomatically runningTaskCount={0} onCheck={vi.fn()} onDownload={vi.fn()} onRestart={vi.fn()} onPreferencesChange={vi.fn()} {...change} />)
}

function drawPrompt(change: Partial<Parameters<typeof RemoveCliHooksDialog>[0]> = {}) {
  return renderToStaticMarkup(<RemoveCliHooksDialog pending={false} onClose={vi.fn()} onConfirm={vi.fn()} {...change} />)
}

describe('Mac cleanup before removing the app', () => {
  it('offers only the supplied cleanup action even when automatic updates are paused', () => {
    const onRemoveCliHooks = vi.fn()
    for (const pausedAfterRollback of [false, true]) {
      const html = drawPage({ onRemoveCliHooks, pausedAfterRollback })
      expect(html).toMatch(/<button[^>]*>移除星芒写入的设置<\/button>/)
      expect(html).toMatch(/命令行提醒.*状态行/)
      expect(html).not.toMatch(/>卸载<|确认移除|废纸篓/)
    }
    expect(onRemoveCliHooks).not.toHaveBeenCalled()
  })

  it('omits cleanup without a handler and leaves the separate uninstall preview intact', () => {
    expect(drawPage({})).not.toMatch(/移除星芒写入的设置|>卸载</)
    const preview = drawPage({ uninstall: { onUninstall: vi.fn() } })
    expect(preview).toContain('>卸载</button>')
    expect(preview).not.toContain('移除星芒写入的设置')
  })

  it('explains what stays before asking for confirmation and allows cancellation', () => {
    const onConfirm = vi.fn()
    const html = drawPrompt({ onConfirm })
    expect(html).toMatch(/只移除星芒写入的命令行提醒和状态行/)
    expect(html).toMatch(/API Key.*线路.*工具.*配置.*保留/)
    expect(html).toMatch(/data-autofocus[^>]*>取消<\/button>/)
    expect(html).toContain('>确认移除</button>')
    expect(html).not.toMatch(/废纸篓|删除对话|卸载由星芒安装/)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('warns that edited commands stay and may still refer to the app', () => {
    expect(drawPrompt()).toMatch(/您改过的命令.*保留.*检查.*引用星芒/)
  })

  it('blocks duplicate submissions and dismissal while a removal is in progress', () => {
    const html = drawPrompt({ pending: true })
    expect(html).toMatch(/<button[^>]*disabled[^>]*>正在移除<\/button>/)
    expect(html).toMatch(/<button[^>]*disabled[^>]*>取消<\/button>/)
    expect(html).not.toMatch(/aria-label="关闭"|废纸篓/)
  })

  it('offers a retry and tells the customer to keep the app after a failure', () => {
    const html = drawPrompt({ result: { ok: false, message: '配置文件正在使用。' } })
    expect(html).toContain('role="alert"')
    expect(html).toContain('配置文件正在使用。')
    expect(html).toContain('请先保留星芒')
    expect(html).toContain('>重试</button>')
    expect(html).not.toMatch(/废纸篓|已移除/)
  })

  it('explains manual removal and possible reconfiguration only after confirmed success', () => {
    const html = drawPrompt({ result: { ok: true } })
    expect(html).toMatch(/role="status".*已移除.*完全退出星芒.*拖到废纸篓/)
    expect(html).toMatch(/重新打开.*重新配置.*再次移除/)
    expect(html).toContain('>知道了</button>')
    expect(html).not.toMatch(/确认移除|重试|取消/)
  })
})
