import { useEffect, useMemo, useReducer, useState, useSyncExternalStore } from 'react'
import type { TeamworkResultPicture } from '../../../../core/teamwork-contract'
import { PageHeader } from '../../../app/PageHeader'
import { QuestionCard } from '../../../pages/conversation/QuestionCard'
import type { QuestionResponse } from '../../../pages/conversation/question-draft'
import { EmptyResult, ResultInFolder, UndoDialog } from '../../../pages/teamwork/FileChanges'
import { hasFileResult } from '../../../pages/teamwork/task-state'
import { TeamworkPage } from '../../../pages/teamwork/TeamworkPage'
import type { TeamworkTab } from '../../../pages/teamwork/types'
import { Button } from '../../../ui/controls'
import { describeMissingProvider, resolveProviderLogo } from '../../chat/provider-options'
import { copyText } from '../../settings/billing/copy'
import type { HostPageProps } from '../define'
import { describeComposer } from './composer-state'
import { teamworkDraftsOf } from './drafts'
import { TeamworkComposer } from './TeamworkComposer'
import { createTeamworkSession, type TeamworkSession } from './teamwork-session'
import { findArtifactLocation, findRestorable, listRequests, toFileChange, toTeamwork } from './to-teamwork'

/** 只在查看已完成、未撤销的结果时挂载。换版或撤销文件时换掉整张图，旧图不留在画面上。 */
function ResultPicture({ session }: { session: TeamworkSession }) {
  const [picture, setPicture] = useState<TeamworkResultPicture | null>()
  useEffect(() => {
    let current = true
    void session.readResultPicture().then((next) => {
      if (current && next !== undefined) setPicture(next)
    })
    return () => { current = false }
  }, [session])

  if (picture === undefined) return <div className="teamwork-empty" role="status">正在加载预览</div>
  if (!picture) return <ResultInFolder onOpenFolder={() => void session.showInFolder(null)} />
  return <img className="teamwork-result-picture" src={picture.url} width={picture.width} height={picture.height} alt="网页预览" onError={() => setPicture(null)} />
}

export function HostTeamwork({ domains, accountScope, signedIn, openedId, back, platform, showToast, navigate }: HostPageProps<'teamwork' | 'taskRollback'>) {
  // 过期时停订，登录框底下留着原来的任务。空登录的接口读不到任务，等续上以后再用新的接口读。
  const [active, setActive] = useState({ accountScope, domains })
  if (active.accountScope !== accountScope || (signedIn && active.domains !== domains)) setActive({ accountScope, domains })
  const session = useMemo(
    () => openedId === null ? null : createTeamworkSession({ domains: active.domains, conversationId: openedId, notify: (text) => showToast({ text }) }),
    [active, openedId, showToast],
  )
  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getState ?? readNothing, session?.getState ?? readNothing)
  const [tab, setTab] = useState<TeamworkTab>()
  const [selectedTaskId, setSelectedTaskId] = useState<string>()
  const [, redraw] = useReducer((count: number) => count + 1, 0)

  useEffect(() => signedIn ? session?.start() : undefined, [session, signedIn])

  const startOver = () => navigate('home')
  const snapshot = state?.snapshot
  if (openedId === null || !session || !state || !snapshot) {
    const failed = state?.status === 'failed'
    return (
      <div className="teamwork planning">
        <PageHeader title="多 AI 分工" back={back} />
        {failed && <><EmptyResult label={state.readError?.trim() || '未能读取此任务'} /><div className="teamwork-reload"><Button onClick={session?.reload}>重新读取</Button></div></>}
        {(!session || state?.status === 'missing') && <EmptyResult label="没有找到此任务" />}
      </div>
    )
  }

  const { teamworkId } = snapshot
  const drafts = teamworkDraftsOf(accountScope)
  const draft = drafts.read(openedId)
  const [question] = snapshot.questions
  const asking = question && snapshot.tasks.find(({ taskId }) => taskId === question.taskId)
  const askerName = question && (snapshot.providers.find(({ providerId }) => providerId === question.providerId)?.displayName ?? describeMissingProvider(question.providerId).name)
  const composer = describeComposer(snapshot)

  function changeText(next: string) {
    if (openedId === null) return
    drafts.change(openedId, next)
    redraw()
  }

  async function send(): Promise<void> {
    if (openedId === null) return
    const { text, requestId } = draft
    if (await session?.act('message', (_, api) => api.sendMessage({ teamworkId, clientRequestId: requestId, text: text.trim() }))) {
      drafts.sent(openedId, requestId)
      redraw()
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
    // 清单里的选择永远只改清单，不能因为主程序刚好开始了就变成一次重跑。
    if (snapshot?.status === 'awaiting-start') {
      void session?.act(`provider:${taskId}`, (_, api) => api.changePlan({ teamworkId, revision: snapshot.revision, providerByTaskId: { [taskId]: providerId } }))
      return
    }
    // 与左侧同一任务的「继续」共用防连点，等回复期间只派一次。
    void session?.act(`task-${taskId}`, ({ revision }, api) => api.actOnTask({ teamworkId, revision, taskId, action: { kind: 'switch-provider', providerId } }))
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
  const teamwork = toTeamwork(snapshot, rollback)
  return (
    <>
      <TeamworkPage
        key={teamworkId}
        teamwork={teamwork}
        tab={tab}
        onCopyResult={(text) => copyText(text, showToast)}
        result={hasFileResult(teamwork) ? <ResultPicture key={JSON.stringify([teamworkId, snapshot.revision, rollback?.updatedAt])} session={session} /> : undefined}
        selectedTaskId={selectedTaskId}
        composer={question && asking && askerName !== undefined
          ? <QuestionCard key={question.questionId} questions={question.questions} providerName={askerName} owner={{ name: askerName, logo: resolveProviderLogo(question.providerId), task: asking.title, position: 1, total: snapshot.questions.length }} onSubmit={(response) => answer(question.questionId, response)} onStop={stop} />
          : <TeamworkComposer {...composer} blockedBy={state.planPending ? '正在重新生成任务清单，请稍后发送' : composer.blockedBy} text={draft.text} onTextChange={changeText} onSend={() => void send()} onStop={stop} />}
        back={back}
        onNewConversation={startOver}
        onTabChange={setTab}
        onSelectTask={setSelectedTaskId}
        onOpenChange={(changeId) => {
          const file = rollback?.files.find(({ fileChangeId }) => fileChangeId === changeId)
          if (file) void session.showInFolder(file.relativeLocation)
        }}
        onResume={() => void session.act('resume', ({ revision }, api) => api.resume({ teamworkId, revision }))}
        planAttempt={`${teamworkId}:${snapshot.revision}`}
        planPending={state.planPending || snapshot.coordinatorBusy}
        onPlanAgain={(providerId) => void session.regeneratePlan(snapshot, providerId)}
        onChangeProvider={changeProvider}
        switchProviderIds={snapshot.tasks.find(({ taskId }) => taskId === selectedTaskId)?.interruption?.switchChoices.map(({ providerId }) => providerId)}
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
