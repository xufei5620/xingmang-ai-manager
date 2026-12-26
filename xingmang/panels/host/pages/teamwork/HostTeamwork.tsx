import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { TeamworkSnapshot } from '../../../../core/teamwork-contract'
import { PageHeader } from '../../../app/PageHeader'
import { QuestionCard } from '../../../pages/conversation/QuestionCard'
import type { QuestionResponse } from '../../../pages/conversation/question-draft'
import { EmptyResult, UndoDialog } from '../../../pages/teamwork/FileChanges'
import { TeamworkPage } from '../../../pages/teamwork/TeamworkPage'
import type { TeamworkTab } from '../../../pages/teamwork/types'
import { Button } from '../../../ui/controls'
import { describeMissingProvider, resolveProviderLogo } from '../../chat/provider-options'
import type { HostPageProps } from '../define'
import { TeamworkComposer } from './TeamworkComposer'
import { createTeamworkSession } from './teamwork-session'
import { findArtifactLocation, findRestorable, listRequests, toFileChange, toTeamwork } from './to-teamwork'

function describeComposer({ status, coordinatorProviderId, providers }: TeamworkSnapshot): { readonly prompt: string; readonly blockedBy?: string } {
  const name = providers.find(({ providerId }) => providerId === coordinatorProviderId)?.displayName ?? describeMissingProvider(coordinatorProviderId).name
  const prompt = status === 'awaiting-start' ? '调整清单' : `向 ${name} 发送消息`
  if (status === 'stopped') return { prompt, blockedBy: '任务已停止，请先继续任务' }
  if (status === 'planning' || status === 'summarizing') return { prompt, blockedBy: `${name} 正在处理，请稍后发送` }
  return { prompt }
}

const stoppableStatuses: ReadonlySet<TeamworkSnapshot['status']> = new Set(['planning', 'running', 'awaiting-customer', 'summarizing'])

export function HostTeamwork({ domains, openedId, back, platform, showToast, navigate }: HostPageProps<'teamwork' | 'taskRollback'>) {
  const session = useMemo(
    () => openedId === null ? null : createTeamworkSession({ domains, conversationId: openedId, notify: (text) => showToast({ text }) }),
    [domains, openedId, showToast],
  )
  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getState ?? readNothing, session?.getState ?? readNothing)
  const [tab, setTab] = useState<TeamworkTab>('graph')
  const [selectedTaskId, setSelectedTaskId] = useState<string>()
  const [text, setText] = useState('')
  /** 没发成的那一句再发还用原来的编号，不会让主 AI 收到两遍。 */
  const [draftId, setDraftId] = useState(() => crypto.randomUUID())

  useEffect(() => session?.start(), [session])

  const startOver = () => navigate('home')
  const snapshot = state?.snapshot
  if (!session || !state || !snapshot) {
    const failed = state?.status === 'failed'
    return (
      <div className="teamwork planning">
        <PageHeader title="多 AI 分工" back={back} />
        {failed && <><EmptyResult label="未能读取此任务" /><div className="teamwork-reload"><Button onClick={session?.reload}>重新读取</Button></div></>}
        {(!session || state?.status === 'missing') && <EmptyResult label="没有找到此任务" />}
      </div>
    )
  }

  const { teamworkId } = snapshot
  const [question] = snapshot.questions
  const asking = question && snapshot.tasks.find(({ taskId }) => taskId === question.taskId)
  const askerName = question && (snapshot.providers.find(({ providerId }) => providerId === question.providerId)?.displayName ?? describeMissingProvider(question.providerId).name)
  const composer = describeComposer(snapshot)

  function changeText(next: string) {
    setText(next)
    setDraftId(crypto.randomUUID())
  }

  async function send(): Promise<void> {
    const sent = text
    if (await session?.act('message', (_, api) => api.sendMessage({ teamworkId, clientRequestId: draftId, text: sent.trim() }))) {
      setText((current) => current === sent ? '' : current)
      setDraftId(crypto.randomUUID())
    }
  }

  function respond(requestId: string, actionId: string): void {
    const command = snapshot && listRequests(snapshot).find(({ request }) => request.id === requestId)?.commands[actionId]
    if (!command) return
    if (command.kind === 'recharge') navigate('recharge')
    else if (command.kind === 'approval') void session?.act(requestId, (_, api) => api.respondApproval({ teamworkId, approvalId: command.approvalId, choice: command.choice }))
    else void session?.act(requestId, ({ revision }, api) => api.actOnTask({ teamworkId, revision, taskId: command.taskId, action: command.action }))
  }

  function changeProvider(taskId: string, providerId: string): void {
    void session?.act(`provider:${taskId}`, ({ revision, status }, api) => status === 'awaiting-start'
      ? api.changePlan({ teamworkId, revision, providerByTaskId: { [taskId]: providerId } })
      : api.actOnTask({ teamworkId, revision, taskId, action: { kind: 'switch-provider', providerId } }))
  }

  function answer(questionId: string, { answers, freeTextAnswers, unanswered }: QuestionResponse): void {
    void session?.act(questionId, (_, api) => api.respondQuestion({ teamworkId, questionId, answers, freeTextAnswers, ...(unanswered ? { skipped: true } : {}) }))
  }

  async function undo(ids: ReadonlyArray<string>): Promise<void> {
    const notice = await session?.undo(ids)
    if (notice !== undefined) showToast({ text: notice, actionLabel: '恢复', onAction: () => void session?.restore() })
  }

  const stop = () => void session.act('stop', (_, api) => api.stop({ teamworkId }))
  const { preview, rollback } = state
  return (
    <>
      <TeamworkPage
        teamwork={toTeamwork(snapshot, rollback)}
        tab={tab}
        selectedTaskId={selectedTaskId}
        composer={question && asking && askerName !== undefined
          ? <QuestionCard key={question.questionId} questions={question.questions} providerName={askerName} owner={{ name: askerName, logo: resolveProviderLogo(question.providerId), task: asking.title, position: 1, total: snapshot.questions.length }} onSubmit={(response) => answer(question.questionId, response)} onStop={stop} />
          : <TeamworkComposer {...composer} text={text} canStop={stoppableStatuses.has(snapshot.status)} onTextChange={changeText} onSend={() => void send()} onStop={stop} />}
        back={back}
        onNewConversation={startOver}
        onTabChange={setTab}
        onSelectTask={setSelectedTaskId}
        onOpenChange={(changeId) => {
          const file = rollback?.files.find(({ fileChangeId }) => fileChangeId === changeId)
          if (file) void session.showInFolder(file.relativeLocation)
        }}
        onResume={() => void session.act('resume', ({ revision }, api) => api.resume({ teamworkId, revision }))}
        onPlanAgain={() => void session.act('plan', ({ revision }, api) => api.regeneratePlan({ teamworkId, revision }))}
        onChangeProvider={changeProvider}
        onRemoveTask={(taskId) => void session.act(`remove:${taskId}`, ({ revision }, api) => api.changePlan({ teamworkId, revision, removeTaskIds: [taskId] }))}
        onReviewChange={(reviewEnabled) => void session.act('review', ({ revision }, api) => api.changePlan({ teamworkId, revision, reviewEnabled }))}
        // 用画面上这一份的编号：清单在眼皮底下换了，主程序会拒收，不会照客户没看过的开始。
        onStart={() => void session.act('start', (_, api) => api.start({ teamworkId, revision: snapshot.revision }))}
        onOpenArtifact={(taskId) => {
          const location = findArtifactLocation(snapshot, taskId)
          if (location !== null) void session.showInFolder(location)
        }}
        onRespond={respond}
        onOpenFolder={() => void session.showInFolder(null)}
        onUndo={() => void session.openUndo()}
        onRestore={findRestorable(rollback) === undefined ? undefined : () => void session.restore()}
      />
      {preview && (
        <UndoDialog
          key={preview.previewId}
          changes={[...preview.rollbackableFiles, ...preview.nonRollbackableFiles].map(toFileChange)}
          providers={toTeamwork(snapshot, null).providers}
          trashName={platform === 'macos' ? '废纸篓' : '回收站'}
          onClose={session.closeUndo}
          onUndo={(ids) => void undo(ids)}
        />
      )}
    </>
  )
}

function noSubscription() {
  return () => undefined
}

function readNothing() {
  return null
}
