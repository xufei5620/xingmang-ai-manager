import { useState } from 'react'
import type { OpenFeatures } from '../app/features'
import { ConversationComposer } from '../pages/conversation/ConversationComposer'
import { QuestionCard } from '../pages/conversation/QuestionCard'
import { buildRecordEntries, type QuestionResponse } from '../pages/conversation/question-draft'
import { settleSelection } from '../pages/home/composer-state'
import type { ComposerSelection } from '../pages/home/types'
import { SaveAsBotDialog } from '../pages/teamwork/SaveAsBotDialog'
import { TeamworkPage } from '../pages/teamwork/TeamworkPage'
import { UndoDialog } from '../pages/teamwork/FileChanges'
import type { BotDraft, Teamwork, TeamworkTab } from '../pages/teamwork/types'
import type { BackTarget } from '../ui/BackButton'
import type { ToastMessage } from '../ui/Toast'
import { composerFolders, composerProviders, composerSelections, composerSkills } from './home'
import { sampleBotDraft, sampleBotMemory, sampleQuestions, teamworkSamples, undoAll, type TeamworkSampleName } from './teamwork'
import './teamwork-preview.css'

export interface TeamworkScenario {
  sample: TeamworkSampleName
  tab?: TeamworkTab
  selectedTaskId?: string
  dialog?: 'undo' | 'bot'
  /** 设为 Bot 时带上客户回答过的内容。 */
  withMemory?: boolean
}

function SampleComposer({ openFeatures, running, placeholder, onSend, onStop, onUnavailable }: { openFeatures: OpenFeatures; running: boolean; placeholder?: string; onSend(text: string): void; onStop(): void; onUnavailable(): void }) {
  const provider = composerProviders.find(({ id }) => id === 'deepseek')
  const [text, setText] = useState('')
  const [selection, setSelection] = useState<ComposerSelection>({ ...composerSelections['deepseek'], usedPercent: 6 })
  if (!provider) return null
  return (
    <ConversationComposer
      provider={provider}
      text={text}
      selection={selection}
      running={running}
      placeholder={placeholder}
      openFeatures={openFeatures}
      attachments={[]}
      folders={composerFolders}
      folderId={null}
      skills={composerSkills}
      chosenSkillIds={[]}
      desktopControl="off"
      voice={{ status: 'needs-download', sizeLabel: '241 MB' }}
      onTextChange={setText}
      onSelectionChange={(change) => setSelection((current) => settleSelection(provider, { ...current, ...change }))}
      onSend={() => {
        setText('')
        onSend(text.trim())
      }}
      onStop={onStop}
      onUpload={onUnavailable}
      onRemoveAttachment={onUnavailable}
      onFolderChange={onUnavailable}
      onBrowseFolder={onUnavailable}
      onSkillToggle={onUnavailable}
      onDesktopControl={onUnavailable}
      onInspiration={onUnavailable}
      onVoiceDownload={onUnavailable}
      onVoiceCancelDownload={onUnavailable}
      onVoiceStart={onUnavailable}
      onVoiceFinish={onUnavailable}
      onMicrophoneSettings={onUnavailable}
      onCompact={onUnavailable}
    />
  )
}

const dailySales = [['周一', 1870], ['周二', 2140], ['周三', 2386], ['周四', 1980], ['周五', 2720], ['周六', 4310], ['周日', 3234]] as const
const bestDay = 4310

function SampleReport() {
  return (
    <div className="teamwork-sample-report">
      <small>12 月 14 日至 20 日，对比前一周</small>
      <h1>经营周报</h1>
      <div className="numbers">{[['销售额', '¥18,640', '+12%'], ['订单', '187', '+9%'], ['退款', '6', '-2'], ['好评率', '94%', '+1%']].map(([name, value, delta]) => <div key={name}><span>{name}</span><b>{value}</b><em>{delta}</em></div>)}</div>
      <h2>每日销售额</h2>
      <div className="bars">{dailySales.map(([day, value]) => <span key={day}><small>{value.toLocaleString('en-US')}</small><i className={value === bestDay ? 'top' : undefined} style={{ height: Math.round(value / bestDay * 96) }} /><small>{day}</small></span>)}</div>
      <h2>客户评价</h2>
      <p>好评集中在釉色和包装；差评 7 条，其中 5 条为快递破损。</p>
      <h2>价格高于同行</h2>
      {[['手冲壶', '¥168', '¥159', '+6%'], ['茶叶罐', '¥108', '¥99', '+9%'], ['花瓶', '¥139', '¥128', '+9%']].map(([name, price, other, delta]) => <div key={name} className="price"><b>{name}</b><span>{price}</span><span>同行 {other}</span><em>{delta}</em></div>)}
      <h2>建议</h2>
      <ol><li>手冲壶降至 ¥159，与同行持平。</li><li>更换快递包装，减少破损退款。</li></ol>
    </div>
  )
}

/** 用示例数据把分工页跑起来：能点的都有反应，不联网。 */
export function TeamworkPreview({ scenario, openFeatures, back, onNotify }: { scenario: TeamworkScenario; openFeatures: OpenFeatures; back: BackTarget; onNotify(message: ToastMessage): void }) {
  const [teamwork, setTeamwork] = useState<Teamwork>(teamworkSamples[scenario.sample])
  const [tab, setTab] = useState<TeamworkTab>(scenario.tab ?? 'graph')
  const [selectedTaskId, setSelectedTaskId] = useState(scenario.selectedTaskId)
  const [dialog, setDialog] = useState(scenario.dialog)
  const [draft, setDraft] = useState<BotDraft>(scenario.withMemory ? { ...sampleBotDraft, memory: sampleBotMemory } : sampleBotDraft)
  const changeTask = (taskId: string, change: Partial<Teamwork['tasks'][number]>) => setTeamwork((current) => ({ ...current, tasks: current.tasks.map((task) => task.id === taskId ? { ...task, ...change } : task) }))
  const [questions, setQuestions] = useState(sampleQuestions[scenario.sample] ?? [])
  const [question] = questions
  const asked = question && teamwork.tasks.find(({ id }) => id === question.taskId)
  const asker = teamwork.providers.find(({ id }) => id === asked?.providerId)
  const send = (text: string) => setTeamwork((current) => ({ ...current, entries: [...current.entries, { id: String(current.entries.length), kind: 'customer-message', text }] }))
  const stop = () => {
    setQuestions([])
    setTeamwork((current) => ({ ...current, phase: 'stopped' }))
  }
  const answer = (response: QuestionResponse) => {
    if (!question) return
    setQuestions((current) => current.slice(1))
    changeTask(question.taskId, { status: 'running' })
    setTeamwork((current) => ({ ...current, entries: [...current.entries, { id: question.id, kind: 'question-answered', skipped: response.unanswered === true, answers: buildRecordEntries(question.questions, response) }] }))
  }
  const notYet = () => onNotify({ text: '这一步还没做' })
  return (
    <>
      <TeamworkPage
        teamwork={teamwork}
        tab={tab}
        selectedTaskId={selectedTaskId}
        composer={question && asked && asker
          ? <QuestionCard key={question.id} questions={question.questions} providerName={asker.name} owner={{ name: asker.name, logo: asker.logo, task: asked.title, position: 1, total: questions.length }} onSubmit={answer} onStop={stop} />
          : <SampleComposer openFeatures={openFeatures} running={teamwork.phase === 'running' || teamwork.phase === 'planning'} placeholder={teamwork.phase === 'awaiting-start' ? '调整清单' : undefined} onSend={send} onStop={stop} onUnavailable={notYet} />}
        result={scenario.sample === 'webFinished' || scenario.sample === 'photoFinished' ? undefined : <SampleReport />}
        back={back}
        onNewConversation={back.onBack}
        onTabChange={setTab}
        onSelectTask={setSelectedTaskId}
        onOpenChange={notYet}
        onResume={() => setTeamwork(teamworkSamples.running)}
        onPlanAgain={() => setTeamwork(teamworkSamples.planned)}
        onOpenInTool={notYet}
        onContinueInTerminal={notYet}
        onChangeProvider={(taskId, providerId) => changeTask(taskId, { providerId })}
        onRemoveTask={(taskId) => changeTask(taskId, { status: 'skipped' })}
        onReviewChange={(reviewEnabled) => setTeamwork((current) => ({ ...current, reviewEnabled }))}
        onStart={() => {
          setTeamwork(teamworkSamples.assigning)
          window.setTimeout(() => setTeamwork(teamworkSamples.running), 1200)
        }}
        onReviewAgain={(taskId, reviewerId) => changeTask(taskId, { reviewerId, status: 'checking' })}
        onOpenArtifact={notYet}
        onOpenConversation={notYet}
        onRespond={() => setTeamwork((current) => ({ ...current, requests: [] }))}
        onOpenFolder={notYet}
        onSaveAsBot={scenario.sample === 'webFinished' ? undefined : () => setDialog('bot')}
        onUndo={() => setDialog('undo')}
        onRestore={() => setTeamwork(teamworkSamples.finished)}
      />
      {dialog === 'undo' && (
        <UndoDialog
          changes={teamwork.changes}
          providers={teamwork.providers}
          onClose={() => setDialog(undefined)}
          onUndo={(ids) => {
            setDialog(undefined)
            setTeamwork((current) => undoAll(current, ids))
            onNotify({ text: `已撤销 ${ids.length} 项修改`, actionLabel: '恢复', onAction: () => setTeamwork(teamwork) })
          }}
        />
      )}
      {dialog === 'bot' && (
        <SaveAsBotDialog
          draft={draft}
          providers={teamwork.providers}
          onChange={(change) => setDraft((current) => ({ ...current, ...change }))}
          onShiftTime={notYet}
          onShiftMascot={notYet}
          onMemoryChange={(id, text) => setDraft((current) => ({ ...current, memory: current.memory.map((item) => item.id === id ? { ...item, text } : item) }))}
          onMemoryRemove={(id) => setDraft((current) => ({ ...current, memory: current.memory.filter((item) => item.id !== id) }))}
          onEnable={() => setDialog(undefined)}
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  )
}
