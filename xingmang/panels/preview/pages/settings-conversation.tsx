import { useState } from 'react'
import { composerProviders, composerSelections } from '../../fixtures/home'
import { useKept, wait } from '../../fixtures/settings-sample'
import { useSteps, type Step } from '../../fixtures/settings-steps'
import { ConversationPage, type ConversationStyle } from '../../pages/settings/ConversationPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

interface ConversationScene {
  steps?: ReadonlyArray<Step>
}

function ConversationPreview({ data, context }: { data: ConversationScene; context: PreviewContext }) {
  const [selections, setSelections] = useState(composerSelections)
  const [defaultProviderId, setDefaultProviderId] = useState('deepseek')
  const [teamwork, setTeamwork] = useState({ enabled: true, crossCheck: true, memberIds: ['deepseek', 'codex', 'claude-code', 'grok'] as ReadonlyArray<string> })
  const [style, setStyle] = useState<ConversationStyle>('chat')
  const [styleOverrides, setStyleOverrides] = useState<Readonly<Record<string, ConversationStyle>>>({})
  const [work, setWork] = useKept('work', { folderLabel: 'D:\\项目', instructions: '用中文回答；修改文件前先告知我', claudeWritesInsideProject: false, omitAiSignature: false, autoUpdateTools: false })
  const [draft, setDraft] = useKept<string | undefined>('instructions-draft', undefined)
  useSteps(data.steps)
  return (
    <ConversationPage
      providers={composerProviders}
      defaultCandidateIds={['deepseek', 'codex', 'claude-code']}
      defaultProviderId={defaultProviderId}
      selections={selections}
      teamwork={teamwork}
      style={style}
      styleOverrides={styleOverrides}
      work={work}
      onDefaultProviderChange={setDefaultProviderId}
      onSelectionChange={(providerId, change) => setSelections((current) => ({ ...current, [providerId]: { ...(current[providerId] ?? { usedPercent: null }), ...change } }))}
      onTeamworkChange={(change) => setTeamwork({ ...teamwork, ...change })}
      onStyleChange={(next) => {
        setStyle(next)
        setStyleOverrides({})
      }}
      onStyleOverride={(providerId, next) => setStyleOverrides({ ...styleOverrides, [providerId]: next })}
      onWorkChange={(change) => setWork({ ...work, ...change })}
      onPickFolder={context.notYet}
      instructionsDraft={draft}
      onInstructionsDraftChange={setDraft}
      onSaveInstructions={async (instructions) => {
        await wait(600)
        setWork({ ...work, instructions })
        return { ok: true }
      }}
    />
  )
}

export default definePreviewPage<ConversationScene>({
  // 一段对话那一页已经用了 `conversation`，这里换个编号，左边亮的还是“对话偏好”。
  id: 'settings-conversation',
  highlightId: 'conversation',
  place: 'settings',
  data: {},
  scenarios: {
    设置_对话偏好: { scene: monday },
    设置_对话偏好_自定义指令: { scene: monday, data: { steps: [{ click: '编辑' }] } },
  },
  draw: (data, context) => <ConversationPreview data={data} context={context} />,
})
