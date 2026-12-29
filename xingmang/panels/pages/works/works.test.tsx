import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ResultPanel, type ResultPanelProps } from './ResultPanel'
import { WorkPage, type WorkPageProps } from './WorkPage'

function doNothing() {}

function drawWork(props: Partial<WorkPageProps> = {}): string {
  return renderToStaticMarkup(
    <WorkPage back={{ label: '应用中心', onBack: doNothing }} title="记账小工具" icon="wallet" background="#f3ebdd" state={{ status: 'open' }} onReload={doNothing} {...props}>
      <i data-testid="view" />
    </WorkPage>,
  )
}

function drawResult(props: Partial<ResultPanelProps> = {}): string {
  return renderToStaticMarkup(<ResultPanel files={[{ id: 'a', name: 'index.html', folder: false }]} onOpenFile={doNothing} {...props} />)
}

describe('work page', () => {
  it('gives the whole panel to the work and can go back to where it was made', () => {
    const markup = drawWork({ onContinue: doNothing })
    expect(markup).toContain('data-testid="view"')
    expect(markup).toContain('继续编辑')
    expect(markup).toContain('应用中心')
  })

  it('leaves the edit button out when the conversation is gone', () => {
    expect(drawWork()).not.toContain('继续编辑')
  })

  it('offers save as only for an opened historical image or video', () => {
    expect(drawWork({ onSaveAs: doNothing })).toContain('另存为')
    expect(drawWork()).not.toContain('另存为')
    expect(drawWork({ onSaveAs: doNothing, state: { status: 'opening' } })).not.toContain('另存为')
    expect(drawWork({ onSaveAs: doNothing, state: { status: 'failed', message: '读取失败' } })).not.toContain('另存为')
  })

  it('takes the view away when the work could not be opened and offers another try', () => {
    const markup = drawWork({ state: { status: 'failed', message: '作品文件已移动或删除' } })
    expect(markup).not.toContain('data-testid="view"')
    expect(markup).toContain('作品文件已移动或删除')
    expect(markup).toContain('重新打开')
    // 正在打开时那一层已经在了，主进程要按它的大小摆。
    expect(drawWork({ state: { status: 'opening' } })).toContain('data-testid="view"')
  })
})

describe('result panel', () => {
  it('starts on the preview and offers to add the work once', () => {
    const markup = drawResult({ preview: <i data-testid="view" />, onAddToApps: doNothing })
    expect(markup).toContain('data-testid="view"')
    expect(markup).toContain('添加到应用中心')
    expect(drawResult({ preview: <i />, onAddToApps: doNothing, onOpenApp: doNothing })).not.toContain('添加到应用中心')
  })

  it('shows the files when there is nothing to preview', () => {
    const markup = drawResult({ onAddToApps: doNothing })
    expect(markup).toContain('index.html')
    expect(markup).not.toContain('预览')
    expect(markup).not.toContain('过程')
    expect(markup).not.toContain('添加到应用中心')
  })
})
