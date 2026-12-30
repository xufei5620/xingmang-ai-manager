import { useEffect } from 'react'
import { ConversationPage } from '../../../pages/settings/ConversationPage'
import { SettingsSubdialog } from '../../../pages/settings/SettingsSubdialog'
import { OverlayRootContext } from '../../../ui/Popover'
import { defineSettingsPage, type HostSettingsProps } from '../define'
import { settle } from '../use-loaded'
import { SettingsState } from './SettingsState'
import { useSettingsDraft } from './settings-drafts'
import { useSettings } from './use-settings'

function doNothing() {}

// 默认的 AI、分工、对话方式要等对话和分工的接口能存这几样，到时把 `providers`、`teamwork`、`style` 传进去就有了。
function ConversationSettings({ domains, showToast }: HostSettingsProps<'settings'>) {
  const { data, retry, change, adopt } = useSettings(domains.settings, showToast)
  const [draft, setDraft, editor] = useSettingsDraft('instructions')
  const [retryText, setRetryText] = useSettingsDraft('instructions-retry')
  const saved = data.status === 'ready' ? data.value.instructions.trim() : undefined
  // 主程序会单独推送已保存的内容。只撤掉同一稿的离开提醒，不影响后来输入的新字。
  useEffect(() => {
    if (draft !== undefined && draft.trim() === saved) setDraft(draft)
  }, [draft, saved, setDraft])
  if (data.status !== 'ready') {
    const state = <SettingsState section="conversation" failure={data.status === 'failed' ? data.message : undefined} onRetry={retry} />
    if (!editor) return state
    return (
      <OverlayRootContext value={editor.root}>
        <SettingsSubdialog label="自定义指令" width={600} top={190} onClose={editor.close}>{state}</SettingsSubdialog>
      </OverlayRootContext>
    )
  }
  const { settings, workFolderName, instructions, unavailable } = data.value

  async function pickFolder() {
    const result = await settle(() => domains.settings.chooseWorkFolder())
    if (!result.ok) showToast({ text: result.error.customerMessage })
    else if (result.data.status === 'chosen') adopt(result.data.snapshot)
  }

  return (
    <ConversationPage
      providers={[]}
      defaultCandidateIds={[]}
      defaultProviderId=""
      selections={{}}
      work={{
        folderLabel: workFolderName ?? '未选择',
        instructions,
        claudeWritesInsideProject: settings.claudeWritesInsideProject,
        claudeWriteBoundary: data.value.claudeWriteBoundary,
        omitAiSignature: settings.omitAiSignature,
        autoUpdateTools: settings.autoUpdateTools,
      }}
      unavailable={unavailable}
      onDefaultProviderChange={doNothing}
      onSelectionChange={doNothing}
      onWorkChange={change}
      onPickFolder={() => void pickFolder()}
      instructionsDraft={draft}
      instructionsRetryText={retryText}
      instructionsEditor={editor}
      onInstructionsDraftChange={(text) => setDraft(text, text !== undefined && text.trim() !== instructions.trim() ? '自定义指令' : undefined)}
      onSaveInstructions={async (text) => {
        const result = await settle(() => domains.settings.saveInstructions({ text }))
        if (result.ok) {
          setRetryText(undefined)
          adopt(result.data)
          return { ok: true }
        }
        if (result.error.code === 'PARTLY_APPLIED') setRetryText(text)
        return { ok: false, message: result.error.customerMessage }
      }}
    />
  )
}

export const conversationSettings = defineSettingsPage({ section: 'conversation', requires: ['settings'], Page: ConversationSettings })
