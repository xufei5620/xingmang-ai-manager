import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DataPage, type DataTransfer } from './DataPage'
import { TransferredMessages } from './TransferredDialog'

function doNothing() {}

async function succeed() {
  return { ok: true } as const
}

function drawData(transfer?: DataTransfer) {
  return renderToStaticMarkup(
    <DataPage
      transfer={transfer}
      storage={null}
      backups={[]}
      backupLimit={30}
      sendErrorReports={false}
      shareUsageStatistics={false}
      onCleanUp={succeed}
      onPrivacyChange={doNothing}
      onOpenLogs={doNothing}
      backupHandlers={{ onRestore: succeed, onBackUpNow: succeed }}
    />,
  )
}

describe('device transfer', () => {
  it('keeps imported conversations accessible after the import dialog closes', () => {
    const html = drawData({
      exportParts: [],
      exportState: { status: 'choosing' },
      exportHandlers: { onStart: doNothing },
      importState: { status: 'empty' },
      importHandlers: { onChoose: doNothing, onImport: doNothing },
      renderTransferred: () => null,
    })
    expect(html).toContain('从其他电脑导入')
    expect(html).toContain('查看导入的对话')
    expect(drawData()).not.toContain('查看导入的对话')
  })

  it('renders imported messages as plain text with no links, images or actions', () => {
    const html = renderToStaticMarkup(<TransferredMessages conversation={{
      title: '<a>标题</a>',
      messages: [
        { role: 'user', content: '<img src="file">\n正文第二行' },
        { role: 'assistant', content: '[查看](https://example.test)' },
      ],
    }} />)
    expect(html).toContain('&lt;a&gt;标题&lt;/a&gt;')
    expect(html).toContain('&lt;img src=&quot;file&quot;&gt;\n正文第二行')
    expect(html).toContain('[查看](https://example.test)')
    expect(html).toContain('只读副本')
    expect(html).not.toMatch(/<(a|img|button|input|textarea)\b/)
  })
})
