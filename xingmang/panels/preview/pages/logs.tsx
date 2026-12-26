import { logEntries, logSources } from '../../fixtures/help'
import { LogsPage } from '../../pages/logs/LogsPage'
import { definePreviewPage } from '../preview-page'

export default definePreviewPage<null>({
  id: 'logs',
  place: 'main',
  data: null,
  scenarios: { 运行日志: { open: '竞品价格表：连接超时，已重试 3 次' } },
  draw: (_data, { goTo, notify, notYet }) => (
    <LogsPage
      back={{ label: '帮助与客服', onBack: () => goTo('help') }}
      sessionRevision={0}
      sources={logSources}
      entries={{ status: 'ready', data: logEntries }}
      onReload={notYet}
      onOpenFolder={() => ({ ok: true })}
      onExport={(ids) => ({ ok: true, count: ids.length, folderLabel: '下载' })}
      onOpenExported={() => ({ ok: true })}
      onCopy={() => ({ ok: true })}
      onNotify={notify}
    />
  ),
})
