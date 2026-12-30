import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DataPage } from './DataPage'

describe('storage usage in settings', () => {
  it.each([true, false])('explains the scope even when cleanup is unavailable (can clean: %s)', (canClean) => {
    const done = async () => ({ ok: true as const })
    const html = renderToStaticMarkup(
      <DataPage
        storage={{ totalLabel: '3 MB', segments: [], reclaimableLabel: canClean ? '2 MB' : undefined }}
        backups={[]} backupLimit={200} backupHandlers={{ onRestore: done, onBackUpNow: done }}
        sendErrorReports={false} shareUsageStatistics={false} onPrivacyChange={() => {}}
        onCleanUp={done} onOpenLogs={() => {}}
      />,
    )
    const card = html.slice(html.indexOf('占用空间'), html.indexOf('备份与迁移'))
    expect(card).toContain('这台电脑上所有账号')
    expect(card).toContain('群聊和分工记录计入对话')
    expect(card).toContain('只删除缩略图缓存和安装残留')
    expect(card.includes('清理 2 MB')).toBe(canClean)
  })
})
