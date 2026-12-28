import { useEffect, useState } from 'react'
import type { OpenFeatures } from '../app/features'
import { settleSelection } from '../pages/home/composer-state'
import type { ComposerSelection } from '../pages/home/types'
import type { ConversationHeader } from '../pages/conversation/ConversationFrame'
import { ConversationPage } from '../pages/conversation/ConversationPage'
import type { BackTarget } from '../ui/BackButton'
import type { ToastMessage } from '../ui/Toast'
import { buildConversationFixture, type ConversationScenario } from './conversation'
import { useLiveConversation } from './live-conversation'
import { composerFolders, composerProviders, composerSelections, composerSkills } from './home'

interface ConversationPreviewProps {
  scenario: ConversationScenario
  openFeatures: OpenFeatures
  /** 不给就没有标题栏，用来看放进一格里的样子。 */
  back?: BackTarget
  /** 左边有工具自己的一栏时，标题前后放什么由那边给。 */
  header?: Omit<ConversationHeader, 'title'>
  onNotify(message: ToastMessage): void
}

const openableExtensions = /\.(?:xlsx?|csv|md|txt|png|jpe?g|pdf|docx?)$/i

/** 用示例数据把对话页跑起来，只给预览和比对用。 */
export function ConversationPreview({ scenario, openFeatures, back, header = back && { back }, onNotify }: ConversationPreviewProps) {
  const providerId = scenario.provider ?? 'codex'
  const provider = composerProviders.find(({ id }) => id === providerId)
  const [text, setText] = useState('')
  const [selection, setSelection] = useState<ComposerSelection>({ ...composerSelections[providerId], usedPercent: 14, ...scenario.selection })
  const [fixture] = useState(() => buildConversationFixture(scenario))
  const live = useLiveConversation(fixture.state.status === 'ready' ? fixture.state.detail : undefined, scenario.questionLog)

  // 按钮是一帧点一个的，展开以后高度会变，所以连着摆几帧。
  useEffect(() => {
    let frame = 0
    let remaining = scenario.scroll ? 20 : 0
    function settle() {
      const view = document.querySelector('.conversation .xm-scroll-view')
      if (view && scenario.scroll !== 'table-end') view.scrollTop = scenario.scroll === 'top' ? 0 : view.scrollHeight
      if (scenario.scroll === 'table-end') for (const table of document.querySelectorAll('.markdown-table-view')) table.scrollLeft = table.scrollWidth
      remaining -= 1
      if (remaining > 0) frame = requestAnimationFrame(settle)
    }
    if (remaining > 0) frame = requestAnimationFrame(settle)
    return () => cancelAnimationFrame(frame)
  }, [scenario])

  // 界面稿有几张是填了字的。React 只认真的输入事件，所以照浏览器的样子填。
  useEffect(() => {
    const input = document.querySelector<HTMLInputElement>('.question input')
    if (scenario.typed === undefined || !input) return
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, scenario.typed)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, [scenario])

  if (!provider) return null
  const notYet = () => onNotify({ text: '示例数据，不会真的执行' })
  return (
    <>
      {scenario.hidesLatestButton && <style>{'.conversation-floating { visibility: hidden }'}</style>}
      <ConversationPage
        {...fixture}
        state={live.detail ? { status: 'ready', detail: live.detail } : fixture.state}
        outgoing={live.sent ? undefined : fixture.outgoing}
        earlier={live.earlier === 'loading' ? 'loading' : fixture.earlier}
        now={live.sent ? undefined : fixture.now}
        header={header && { ...header, title: scenario.title ?? '合并订单与退货记录' }}
        workPanelOpen={scenario.workPanelOpen}
        questionLog={live.questionLog}
        isSystemOpenable={(name) => openableExtensions.test(name)}
        composer={{
          text,
          provider,
          selection,
          attachments: [],
          folders: composerFolders,
          folderId: null,
          skills: composerSkills,
          chosenSkillIds: [],
          desktopControl: 'off',
          openFeatures,
          voice: { status: 'needs-download', sizeLabel: '241 MB' },
          onTextChange: setText,
          onSelectionChange: (change) => setSelection((current) => settleSelection(provider, { ...current, ...change })),
          onSend: () => {
            setText('')
            live.send(text)
          },
          onStop: live.stop,
          onUpload: notYet,
          onRemoveAttachment: notYet,
          onFolderChange: notYet,
          onBrowseFolder: notYet,
          onSkillToggle: notYet,
          onDesktopControl: notYet,
          onInspiration: notYet,
          onVoiceDownload: notYet,
          onVoiceCancelDownload: notYet,
          onVoiceStart: notYet,
          onVoiceFinish: notYet,
          onMicrophoneSettings: notYet,
          onCompact: notYet,
        }}
        actions={{
          onNoticeAction: notYet,
          onResend: notYet,
          onReload: notYet,
          onLoadEarlier: live.loadEarlier,
          onApproval: live.decide,
          onQuestion: live.answerQuestion,
          onLateAnswer: live.answerLate,
          onPlanDecision: live.decidePlan,
          onRequestDiff: () => undefined,
          onOpenFile: notYet,
          onRevealFile: notYet,
          onOpenFolder: notYet,
          onNewConversation: notYet,
          onOpenNativeApp: notYet,
          onContinueInTerminal: notYet,
          onOpenLink: (url) => onNotify({ text: `将在浏览器中打开 ${new URL(url).host}` }),
          onCopy: (_text, kind) => onNotify({ text: kind === 'table' ? '已复制，可粘贴到 Excel' : '已复制' }),
        }}
      />
    </>
  )
}
