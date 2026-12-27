import { useState } from 'react'
import { sampleNotices } from '../../fixtures/licenses'
import { previewLegalDocuments } from '../../fixtures/login'
import { succeed, wait } from '../../fixtures/settings-sample'
import { useSteps, type Step } from '../../fixtures/settings-steps'
import { DataPage } from '../../pages/settings/DataPage'
import type { ExportState, ImportState } from '../../pages/settings/TransferDialogs'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

const codex = { name: 'Codex', logo: 'openai' } as const
const backups = [
  { id: '1', tool: codex, reason: '更新配置前', timeLabel: '今天 18:05' },
  { id: '2', tool: { name: 'Claude Code', logo: 'claude-code' }, reason: '切换账号来源前', timeLabel: '昨天 21:12' },
  { id: '3', tool: codex, reason: '更新工具前', timeLabel: '12 月 21 日 10:36' },
  { id: '4', reason: '手动备份', timeLabel: '12 月 19 日 09:20' },
  { id: '5', tool: { name: 'DeepSeek Harness', logo: 'deepseek' }, reason: '更新配置前', timeLabel: '12 月 15 日 14:48' },
  { id: '6', tool: { name: 'Grok', logo: 'grok' }, reason: '首次配置前', timeLabel: '12 月 12 日 20:03' },
] as const
const importPreview = { name: '星芒 AI 导出_12 月 21 日', sourceLabel: '来自 MacBook Air，1.7 GB', contents: [{ label: '对话记录', detail: '6 段新对话，2 段重复' }, { label: '作品与画布', detail: '128 件作品，5 张画布' }], hasSettings: true }

interface PrivacyScene {
  importReady?: boolean
  steps?: ReadonlyArray<Step>
}

function PrivacyPreview({ data, context }: { data: PrivacyScene; context: PreviewContext }) {
  const [privacy, setPrivacy] = useState({ sendErrorReports: true, shareUsageStatistics: false })
  const [cleaned, setCleaned] = useState(false)
  const [exportState, setExportState] = useState<ExportState>({ status: 'choosing' })
  const [importState, setImportState] = useState<ImportState>(data.importReady ? { status: 'ready', preview: importPreview } : { status: 'empty' })
  useSteps(data.steps)
  return (
    <DataPage
      storage={{ totalLabel: cleaned ? '2.1 GB' : '3.2 GB', reclaimableLabel: cleaned ? undefined : '1.1 GB', segments: [{ id: 'tools', label: 'AI 工具', bytes: 1.6, sizeLabel: '1.6 GB' }, { id: 'conversations', label: '对话记录', bytes: .5, sizeLabel: '0.5 GB' }, ...(cleaned ? [] : [{ id: 'reclaimable', label: '可清理', bytes: 1.1, sizeLabel: '1.1 GB' } as const])] }}
      backups={backups}
      lastBackupLabel="今天 18:05"
      backupLimit={30}
      transfer={{
        exportParts: [{ id: 'settings', label: '设置', detail: '偏好、快捷键与自定义指令', selectedByDefault: true }, { id: 'conversations', label: '对话记录', detail: '8 段对话', sizeLabel: '0.5 GB', selectedByDefault: true }, { id: 'works', label: '作品与画布', detail: '128 件作品，5 张画布', sizeLabel: '1.2 GB' }],
        exportState,
        importState,
        exportHandlers: { onStart: () => setExportState({ status: 'done', locationLabel: '桌面' }), onCancel: () => setExportState({ status: 'choosing' }), onOpenFolder: context.notYet },
        importHandlers: { onChoose: () => setImportState({ status: 'ready', preview: importPreview }), onDropFile: () => setImportState({ status: 'ready', preview: importPreview }), onImport: () => setImportState({ status: 'done', summary: '6 段对话、128 件作品已导入。' }), onViewConversations: context.notYet },
      }}
      {...privacy}
      legalDocuments={previewLegalDocuments}
      onReadLicenses={async () => ({ ok: true, text: sampleNotices })}
      onCleanUp={async () => {
        await wait(400)
        setCleaned(true)
        return { ok: true }
      }}
      onPrivacyChange={(change) => setPrivacy({ ...privacy, ...change })}
      onOpenLogs={context.notYet}
      backupHandlers={{ onRestore: succeed, onBackUpNow: succeed }}
    />
  )
}

export default definePreviewPage<PrivacyScene>({
  id: 'privacy',
  place: 'settings',
  data: {},
  scenarios: {
    设置_数据隐私: { scene: monday },
    设置_数据隐私_配置备份: { scene: monday, data: { steps: [{ click: '查看备份' }, { click: '还原 Claude Code 到 昨天 21:12' }] } },
    设置_数据隐私_导出: { scene: monday, data: { steps: [{ click: '导出' }] } },
    设置_数据隐私_导入: { scene: monday, data: { importReady: true, steps: [{ click: '导入' }] } },
    设置_数据隐私_用户协议: { scene: monday, data: { steps: [{ click: '查看用户协议和隐私政策' }] } },
    设置_数据隐私_开源许可: { scene: monday, data: { steps: [{ click: '查看开源许可' }, { click: 'react 19.2.8MIT' }] } },
  },
  draw: (data, context) => <PrivacyPreview data={data} context={context} />,
})
