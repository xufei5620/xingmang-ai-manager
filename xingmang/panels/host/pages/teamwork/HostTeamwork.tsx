import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { TeamworkResultPreview, TeamworkSnapshot } from '../../../../core/teamwork-contract'
import { PageHeader } from '../../../app/PageHeader'
import { QuestionCard } from '../../../pages/conversation/QuestionCard'
import type { QuestionResponse } from '../../../pages/conversation/question-draft'
import { useQuestionDraftKeys } from '../../../pages/shared/question-drafts'
import { EmptyResult, ResultInFolder, UndoDialog } from '../../../pages/teamwork/FileChanges'
import { hasFileResult } from '../../../pages/teamwork/task-state'
import { TeamworkPage } from '../../../pages/teamwork/TeamworkPage'
import { TextFileResult } from '../../../pages/teamwork/TextResult'
import type { TeamworkTab } from '../../../pages/teamwork/types'
import { Button, SettlingButton } from '../../../ui/controls'
import { Dialog } from '../../../ui/Dialog'
import { useSubmitOnceShown } from '../../../ui/use-submit-once'
import { describeMissingProvider, resolveProviderLogo } from '../../chat/provider-options'
import { copyText } from '../../settings/billing/copy'
import type { HostPageProps } from '../define'
import { describeComposer } from './composer-state'
import { noFilesHint, TeamworkComposer } from './TeamworkComposer'
import { createTeamworkSession, type TeamworkSession } from './teamwork-session'
import { findArtifactLocation, findRestorable, listRequests, toFileChange, toTeamwork } from './to-teamwork'

/** 只在查看已完成、未撤销的结果时挂载。换版或撤销文件时连同旧正文、确认框一起卸载。 */
function ResultPreview({ session, onCopy }: { session: TeamworkSession; onCopy(text: string): void }) {
  const [preview, setPreview] = useState<TeamworkResultPreview | null>()
  useEffect(() => {
    let current = true
    void session.readResultPicture().then((next) => {
      if (current && next !== undefined) setPreview(next)
    })
    return () => { current = false }
  }, [session])

  if (preview === undefined) return <div className="teamwork-empty" role="status">正在加载预览</div>
  if (!preview) return <ResultInFolder onOpenFolder={() => void session.showInFolder(null)} />
  if ('format' in preview) return <TextFileResult preview={preview} onCopy={onCopy} />
  return <img className="teamwork-result-picture" src={preview.url} width={preview.width} height={preview.height} alt="网页预览" onError={() => setPreview(null)} />
}

function AcceptWithoutNoteDialog({ title, onClose, onAccept }: { title: string; onClose(): void; onAccept(): void }) {
  const guard = useSubmitOnceShown()
  return (
    <Dialog label="确认直接采用" width={420} className="teamwork-switch" onClose={onClose}>
      <h2>直接采用「{title}」的当前结果？</h2>
      <p>还有补充要求未落实。采用后，这一项不会再按这些要求修改。</p>
      <div className="xm-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <SettlingButton guard={guard} variant="primary" onSubmit={onAccept}>忽略补充并采用</SettlingButton>
      </div>
    </Dialog>
  )
}

function ResumeReviewDialog({ onClose, onConfirm }: { onClose(): void; onConfirm(): void }) {
  const guard = useSubmitOnceShown()
  return (
    <Dialog label="确认重新检查" width={420} className="teamwork-switch" onClose={onClose}>
      <h2>继续这组任务？</h2>
      <p>上次没查完的任务会重新检查，可能再次扣费。</p>
      <div className="xm-dialog-actions">
        <Button data-autofocus onClick={onClose}>取消</Button>
        <SettlingButton guard={guard} variant="primary" onSubmit={onConfirm}>继续并重新检查</SettlingButton>
      </div>
    </Dialog>
  )
}

export function HostTeamwork({ accountScope, domains, signedIn, openedId, back, platform, showToast, navigate }: HostPageProps<'teamwork' | 'taskRollback'>) {
  // 过期时停订，登录框底下留着原来的任务。空登录的接口读不到任务，等续上以后再用新的接口读。
  const [active, setActive] = useState({ accountScope, domains })
  if (active.accountScope !== accountScope || (signedIn && active.domains !== domains)) setActive({ accountScope, domains })
  const session = useMemo(
    () => openedId === null ? null : createTeamworkSession({ ...active, conversationId: openedId, notify: (text) => showToast({ text }) }),
    [active, openedId, showToast],
  )
  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getState ?? readNothing, session?.getState ?? readNothing)
  const [tab, setTab] = useState<TeamworkTab>()
  const [selectedTaskId, setSelectedTaskId] = useState<string>()
  const [acceptance, setAcceptance] = useState<{ teamworkId: string; revision: number; taskId: string }>()

  useEffect(() => signedIn ? session?.start() : undefined, [session, signedIn])

  const startOver = () => navigate('home')
  const snapshot = state?.snapshot
  const [reviewConfirmation, setReviewConfirmation] = useState<TeamworkSnapshot>()
  // 只能确认刚才读到的那一版。退出登录或分工进度变了，都要从顶栏重新点。
  if (reviewConfirmation && (!signedIn || reviewConfirmation !== snapshot)) setReviewConfirmation(undefined)
  const [draftId] = useQuestionDraftKeys('teamwork', snapshot?.teamworkId, snapshot?.questions.map(({ taskId, providerId, questionId }) => [taskId, providerId, questionId]) ?? [])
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

  const { teamworkId, revision } = snapshot
  // 确认只对眼前的补充有效。换了分工或又来一条，不能替客户确认新的那一份。
  const pending = !snapshot.savePending && acceptance?.teamworkId === teamworkId && acceptance.revision === revision
    ? snapshot.tasks.find((task) => task.taskId === acceptance.taskId && task.hasPendingNote)
    : undefined
  const { draft } = state
  const [question] = snapshot.questions
  const asking = question && snapshot.tasks.find(({ taskId }) => taskId === question.taskId)
  const askerName = question && (snapshot.providers.find(({ providerId }) => providerId === question.providerId)?.displayName ?? describeMissingProvider(question.providerId).name)
  const composer = describeComposer(snapshot)

  function respond(requestId: string, actionId: string): void {
    const command = snapshot && listRequests(snapshot).find(({ request }) => request.id === requestId)?.commands[actionId]
    if (!command) return
    if (command.kind === 'recharge') navigate('recharge')
    else if (command.kind === 'approval') void session?.act(requestId, (_, api) => api.respondApproval({ teamworkId, approvalId: command.approvalId, choice: command.choice }))
    else if (command.action.kind === 'accept-without-note') setAcceptance({ teamworkId, revision, taskId: command.taskId })
    else void session?.act(requestId, (_, api) => api.actOnTask({ teamworkId, revision, taskId: command.taskId, action: command.action }))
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
    if (!session) return
    const notice = await session.undo(ids)
    if (!notice) return
    const { text, rollbackRecordId } = notice
    if (rollbackRecordId === undefined) return showToast({ text })
    showToast({
      text,
      actionLabel: '恢复',
      onAction: () => void session.restore(rollbackRecordId),
      until: (remove) => session.subscribe(() => { if (!session.canRestore(rollbackRecordId)) remove() }),
    })
  }

  const stop = () => void session.act('stop', (_, api) => api.stop({ teamworkId }))
  const copyResult = (text: string) => copyText(text, showToast)
  const { preview, rollback } = state
  const restoreId = findRestorable(rollback)
  const teamwork = toTeamwork(snapshot, rollback)
  const paidRetries = snapshot.tasks.filter((task) => (task.status === 'stopped' || task.status === 'interrupted') && task.interruption?.mayHaveCharged)
  return (
    <>
      <TeamworkPage
        key={teamworkId}
        teamwork={teamwork}
        tab={tab}
        onCopyResult={copyResult}
        result={hasFileResult(teamwork) ? <ResultPreview key={JSON.stringify([teamworkId, snapshot.revision, rollback?.updatedAt])} session={session} onCopy={copyResult} /> : undefined}
        selectedTaskId={selectedTaskId}
        composer={question && asking && askerName !== undefined
          ? <QuestionCard key={question.questionId} draftId={draftId} questions={question.questions} providerName={askerName} owner={{ name: askerName, logo: resolveProviderLogo(question.providerId), task: asking.title, position: 1, total: snapshot.questions.length }} onSubmit={(response) => answer(question.questionId, response)} onStop={stop} />
          : <TeamworkComposer
              {...composer}
              blockedBy={snapshot.savePending ? '请先保存分工进度再发送' : state.planPending ? '正在重新生成任务清单，请稍后发送' : composer.blockedBy}
              text={draft.text}
              loading={draft.loading}
              sending={draft.sending}
              draftNotice={[draft.notice, draft.saveWarning].filter(Boolean).join(' ')}
              onTextChange={session.changeDraft}
              onFiles={() => showToast({ text: noFilesHint })}
              onSend={() => void session.sendFollowUp(teamworkId, draft.requestId)}
              onStop={stop}
            />}
        back={back}
        onNewConversation={startOver}
        onTabChange={setTab}
        onSelectTask={setSelectedTaskId}
        onOpenChange={(changeId) => {
          const file = rollback?.files.find(({ fileChangeId }) => fileChangeId === changeId)
          if (file) void session.showInFolder(file.relativeLocation)
        }}
        onResume={() => {
          if (paidRetries.some((task) => task.phase === 'review')) setReviewConfirmation(snapshot)
          else void session.resume(snapshot)
        }}
        resumeMayCharge={paidRetries.length > 0}
        onRetrySave={() => void session.retrySave(snapshot)}
        retryingSave={state.retryingSave}
        planAttempt={`${teamworkId}:${snapshot.revision}`}
        planPending={state.planPending || draft.sending || snapshot.coordinatorBusy}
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
        onRestore={restoreId === undefined ? undefined : () => void session.restore(restoreId)}
      />
      {reviewConfirmation && (
        <ResumeReviewDialog
          onClose={() => setReviewConfirmation(undefined)}
          onConfirm={() => {
            setReviewConfirmation(undefined)
            void session.resume(reviewConfirmation)
          }}
        />
      )}
      {pending && (
        <AcceptWithoutNoteDialog
          title={pending.title}
          onClose={() => setAcceptance(undefined)}
          onAccept={() => {
            setAcceptance(undefined)
            void session.act(`task-${pending.taskId}`, (_, api) => api.actOnTask({ teamworkId, revision, taskId: pending.taskId, action: { kind: 'accept-without-note' } }))
          }}
        />
      )}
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
