import { useState } from 'react'
import { composerFolders, composerProviders, composerSelections, composerSkills } from '../../fixtures/home'
import { alipayApp, enteredOrders, inventoryApp, missingRows } from '../../fixtures/desktop-control'
import { AssistantRow, UserBubble } from '../../pages/conversation/Bubbles'
import { ConversationComposer } from '../../pages/conversation/ConversationComposer'
import { ConversationFrame } from '../../pages/conversation/ConversationFrame'
import { StepRow } from '../../pages/conversation/Steps'
import { BlockedAppCard, DesktopRequestCard, GeneratedFileRow, MissingValuesForm, OperationStatusCard, OperationStopped } from '../../pages/desktop-control/DesktopCards'
import type { ComposerSelection, VoiceInputState } from '../../pages/home/types'
import { IconButton } from '../../ui/controls'
import { definePreviewPage, type PreviewContext } from '../preview-page'

type Stage = 'asking' | 'refused' | 'running' | 'stopped' | 'blocked' | 'done'

function DesktopConversationPreview({ initial, context }: { initial: Stage; context: PreviewContext }) {
  const [stage, setStage] = useState(initial)
  const [text, setText] = useState('')
  const [rows, setRows] = useState(missingRows)
  const [selection, setSelection] = useState<ComposerSelection>({ ...composerSelections.deepseek, usedPercent: 9 })
  const [voice, setVoice] = useState<VoiceInputState>({ status: 'ready' })
  const provider = composerProviders.find(({ id }) => id === 'deepseek')
  if (!provider) return null
  const { notYet, notify } = context
  const running = () => setStage('running')

  return (
    <ConversationFrame
      header={{ title: '录入订单', back: { ...context.back, label: '历史对话' } }}
      actions={<><IconButton icon="square-pen" label="新建对话" onClick={notYet} /><IconButton icon="ellipsis" iconSize={19} label="更多" onClick={notYet} /></>}
      footer={(
        <ConversationComposer
          text={text}
          provider={provider}
          selection={selection}
          attachments={[]}
          folders={composerFolders}
          folderId={null}
          skills={composerSkills}
          chosenSkillIds={[]}
          desktopControl="ready"
          openFeatures={context.openFeatures}
          voice={voice}
          running={stage === 'running'}
          onStop={() => setStage('stopped')}
          onTextChange={setText}
          onSelectionChange={(change) => setSelection((current) => ({ ...current, ...change }))}
          onSend={notYet}
          onUpload={notYet}
          onRemoveAttachment={notYet}
          onFolderChange={notYet}
          onBrowseFolder={notYet}
          onSkillToggle={notYet}
          onDesktopControl={notYet}
          onInspiration={notYet}
          onVoiceDownload={notYet}
          onVoiceCancelDownload={notYet}
          onVoiceStart={() => setVoice({ status: 'listening', elapsedSeconds: 0 })}
          onVoiceFinish={() => setVoice({ status: 'ready' })}
          onMicrophoneSettings={notYet}
          onCompact={notYet}
        />
      )}
    >
      <UserBubble text="将 12 月订单录入进销存" />
      <AssistantRow logo="deepseek">
        <StepRow icon="table-2" label="已读取 12 月第 4 周订单.xlsx" note="40 笔" />
        {stage === 'asking' && <DesktopRequestCard requestId="orders" app={inventoryApp} task="录入 40 笔出库单。" onAllowOnce={running} onAllowAlways={running} onRefuse={() => setStage('refused')} />}
        {stage === 'refused' && <StepRow icon="circle-slash" label="未获得操作权限" />}
        {stage !== 'asking' && stage !== 'refused' && <StepRow icon="mouse-pointer-click" label="已允许操作进销存" />}
      </AssistantRow>
      {stage === 'refused' && (
        <>
          <AssistantRow logo="deepseek"><p className="desktop-reply">可改为生成导入文件，由您在进销存中导入。</p></AssistantRow>
          <AssistantRow logo="deepseek"><GeneratedFileRow name="进销存导入.xlsx" note="40 笔" onReveal={notYet} /></AssistantRow>
        </>
      )}
      {stage === 'running' && <AssistantRow logo="deepseek"><OperationStatusCard app={inventoryApp} status="running" progress={enteredOrders(12)} onShowDesktop={notYet} /></AssistantRow>}
      {stage === 'stopped' && <AssistantRow logo="deepseek"><OperationStopped progress={enteredOrders(12)} onResume={running} /></AssistantRow>}
      {stage === 'blocked' && <AssistantRow logo="deepseek"><BlockedAppCard app={alipayApp} kind="payment" continueLabel="继续录入" onContinue={running} /></AssistantRow>}
      {stage === 'done' && (
        <AssistantRow logo="deepseek">
          <p className="desktop-reply">已录入 38 笔出库单，库存已更新。2 笔缺少商品编号，未录入。</p>
          <MissingValuesForm
            rows={rows}
            submitLabel="补录"
            onNothingFilled={(field) => notify({ text: `请输入${field}` })}
            onSubmit={(values) => {
              setRows((current) => current.map((row) => values[row.id] ? { ...row, filled: true } : row))
              notify({ text: '已补录' })
            }}
          />
        </AssistantRow>
      )}
    </ConversationFrame>
  )
}

export default definePreviewPage<Stage>({
  id: 'desktop-conversation',
  place: 'main',
  highlightId: 'history',
  data: 'asking',
  scenarios: {
    电脑操控02_请求允许: { data: 'asking' },
    电脑操控06_已停止: { data: 'stopped' },
    电脑操控07_禁止的应用: { data: 'blocked' },
    电脑操控08_不允许: { data: 'refused' },
    电脑操控09_完成: { data: 'done' },
    电脑操控_深色1_请求允许: { theme: 'dark', data: 'asking' },
  },
  draw: (stage, context) => <DesktopConversationPreview initial={stage} context={context} />,
})
