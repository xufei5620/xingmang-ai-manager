import { useState } from 'react'
import { useSteps, type Step } from '../../fixtures/settings-steps'
import { KeyboardPage, type VoicePackState } from '../../pages/settings/KeyboardPage'
import { definePreviewPage, type PreviewContext } from '../preview-page'
import { monday } from '../sample-scenes'

interface ShortcutsScene {
  microphoneBlocked?: boolean
  steps?: ReadonlyArray<Step>
}

function ShortcutsPreview({ data, context }: { data: ShortcutsScene; context: PreviewContext }) {
  const [voice, setVoice] = useState({ enabled: true, shortcut: null as ReadonlyArray<string> | null })
  const [pack, setPack] = useState<VoicePackState>(data.microphoneBlocked ? { status: 'ready', sizeLabel: '241 MB' } : { status: 'missing' })
  useSteps(data.steps)
  return (
    <KeyboardPage
      platform={context.platform}
      voice={{
        ...voice,
        microphoneAllowed: !data.microphoneBlocked,
        pack,
        onVoiceEnabledChange: (enabled) => setVoice({ ...voice, enabled }),
        onSaveShortcut: async (shortcut) => {
          setVoice((current) => ({ ...current, shortcut }))
          return { ok: true }
        },
        onClearShortcut: () => setVoice({ ...voice, shortcut: null }),
        onMicrophoneSettings: context.notYet,
        onDownloadPack: () => setPack({ status: 'ready', sizeLabel: '241 MB' }),
        onCancelPackDownload: () => setPack({ status: 'missing' }),
        onRemovePack: () => setPack({ status: 'missing' }),
      }}
    />
  )
}

export default definePreviewPage<ShortcutsScene>({
  id: 'shortcuts',
  place: 'settings',
  data: {},
  scenarios: {
    设置_按键设置: { scene: monday },
    设置_按键设置_语音快捷键: { scene: monday, data: { steps: [{ click: '设置语音快捷键' }, { press: '请按下组合键', keys: ['Control', 'Shift', 'V'] }] } },
    设置_按键设置_麦克风未授权: { scene: monday, data: { microphoneBlocked: true } },
  },
  draw: (data, context) => <ShortcutsPreview data={data} context={context} />,
})
