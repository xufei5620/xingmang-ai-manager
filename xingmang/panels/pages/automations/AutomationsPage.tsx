import { useEffect, useId, useRef, useState } from 'react'
import type { AutomationFolder, AutomationOverview, AutomationRunView, AutomationTaskDraft, AutomationTaskView } from '../../../core/automation-contract'
import { PageHeader } from '../../app/PageHeader'
import emptyImage from '../../assets/automations/empty.webp'
import { classNames } from '../../ui/class-names'
import { Button, Segmented, Switch } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import {
  createBlankDraft,
  describeFrequency,
  describeMoment,
  describeNextRun,
  describeRun,
  describeRunNote,
  describeSchedule,
  describeStop,
  draftFromTask,
  draftFromTemplate,
  isUnderway,
  keepUnfinished,
  latestTrial,
  resolveTaskLook,
  runActions,
  showTime,
  visibleTemplates,
  type NewTaskEntry,
  type RunAction,
} from './automation-state'
import { useLeaveGuard, useUnsavedText } from '../shared/unsaved-text'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import './automations.css'
import { TaskEditor } from './TaskEditor'
import { automationTemplates, findTemplate, templateGroups, type AutomationTemplate, type TemplateGroup } from './templates'
import type { AutomationsPageProps, UnfinishedTask } from './types'

interface EditorState extends NewTaskEntry {
  /** 新建为 null。 */
  task: AutomationTaskView | null
  folder: AutomationFolder | null
  /** 同一份草稿关掉再开也能接住晚到的试运行回执。 */
  trialOwner: object
  trial?: { key: string; run: AutomationRunView }
  trialError?: string
}

function startEditor(task: AutomationTaskView | null, { folder, ...draft }: UnfinishedTask, restored = false, trialOwner: object = {}): EditorState {
  return { task, draft, opened: draft, folder: task?.folder ?? folder ?? null, restored, trialOwner }
}

function trialKey({ task, draft }: EditorState): string {
  return `try:${task?.taskId ?? ''}:${JSON.stringify(draft)}`
}

interface TaskCardProps {
  task: AutomationTaskView
  now: Date
  attention: AutomationRunView | undefined
  busy: boolean
  onEdit(): void
  onToggle(enabled: boolean): void
  onStop?: () => void
  onResume(pauseId: string): void
  onAttention(run: AutomationRunView): void
}

const pauseReasons = {
  'ran-too-long': '运行满 1 小时',
  'failed-repeatedly': '连续 3 次未完成',
  'awaiting-answer': '等待回答',
}

/** 整张卡片点开是编辑。开关和「待回答」是另外的按钮，浮在上面，不套在同一个按钮里。 */
function TaskCard({ task, now, attention, busy, onEdit, onToggle, onStop, onResume, onAttention }: TaskCardProps) {
  const template = findTemplate(task.templateId)
  const look = resolveTaskLook(task)
  const pause = task.pause
  const showPause = pause && (!attention || !isUnderway(attention))
  const attentionLook = attention && describeRun(attention)
  const attentionLabel = showPause || attention?.status === 'paused' ? '已暂停' : attentionLook?.label
  const reason = showPause ? pauseReasons[pause.reason] : undefined
  return (
    <article className={classNames('automations-card', !task.enabled && 'automations-card-off')}>
      <button type="button" className="automations-card-open" aria-label={`编辑 ${task.title}，${describeSchedule(task.schedule)}`} onClick={onEdit} />
      <div className="automations-card-top">
        {template
          ? <span className="automations-card-picture" style={{ backgroundImage: `url("${template.image}")` }} />
          : <span className="automations-card-picture" style={{ background: look.background }}><Icon name={look.icon} size={20} /></span>}
        <span className="xm-spacer" />
        {onStop && <Button small variant="quiet" aria-label={`停止本次 ${task.title}`} disabled={busy} onClick={onStop}>停止本次</Button>}
        {showPause && task.enabled && (
          <button type="button" className="automations-resume" disabled={busy} aria-label={`继续计划 ${task.title}`}
            title="从下次开始执行，不重发这一次" onClick={() => onResume(pause.id)}>继续计划</button>
        )}
        <Switch label={`启用 ${task.title} 的定时执行`} checked={task.enabled} onChange={(enabled) => { if (!busy) onToggle(enabled) }} />
      </div>
      <div className="automations-card-when">
        <b>{showTime(task.schedule.time)}</b><span>{describeFrequency(task.schedule)}</span>
        {attentionLabel && (
          <>
            <span className="xm-spacer" />
            {attention?.conversationId
              ? <button type="button" className="automations-attention" title={reason} onClick={() => onAttention(attention)}>{attentionLabel}</button>
              : <span className="automations-attention" title={reason}>{attentionLabel}</span>}
          </>
        )}
      </div>
      <span className="automations-card-title" title={task.title}>{task.title}</span>
      {showPause && attentionLook?.pauseHint && <span className="automations-card-next">{attentionLook.pauseHint}</span>}
      {task.folderUnavailable
        ? <span className="automations-card-next">请重新选择文件夹</span>
        : (!task.enabled || !pause) && <span className="automations-card-next">{describeNextRun(task, now)}</span>}
    </article>
  )
}

function TemplateCard({ template, added, onSelect }: { template: AutomationTemplate; added: boolean; onSelect(): void }) {
  return (
    <button type="button" className="automations-template" onClick={onSelect}>
      <span className="automations-template-picture" style={{ backgroundImage: `url("${template.image}")` }} />
      <span className="automations-template-text"><b className="xm-nowrap">{template.title}</b><small>{template.detail}</small></span>
      <span className={classNames('automations-template-mark', added && 'automations-template-added')} title={added ? '已添加' : '添加'}><Icon name={added ? 'check' : 'plus'} size={18} /></span>
    </button>
  )
}

const runActionLabels: Readonly<Record<RunAction, string>> = {
  answer: '回答', decline: '拒绝', review: '查看', continue: '继续', retry: '重试', stop: '停止本次', view: '查看',
}

interface RunRowProps {
  run: AutomationRunView
  task: AutomationTaskView | undefined
  attention: AutomationRunView | undefined
  now: Date
  busy: boolean
  onAction(action: RunAction): void
}

function RunRow({ run, task, attention, now, busy, onAction }: RunRowProps) {
  const look = describeRun(run, attention)
  const state = look.detail ?? look.label
  const note = describeRunNote(run, task)
  const actions = runActions(run)
  const warningId = useId()
  const mayHaveCharged = run.mayHaveCharged ?? run.requestCount > 0
  const resend = mayHaveCharged ? actions.find(action => action === 'continue' || action === 'retry') : undefined
  return (
    <li className="automations-run">
      {/* 没运行的那一次写它本来该几点，不写记下来的时间。 */}
      <span className="automations-run-time">{describeMoment(run.status === 'skipped' ? run.scheduledFor ?? run.startedAt : run.startedAt, now)}</span>
      <span className="automations-run-title"><b title={run.title}>{run.title}</b>{note && <small title={note}>{note}</small>}</span>
      <span className="automations-run-state">
        <span className={`automations-tone-${look.tone}`} title={state}>
          <Icon name={look.icon} size={16} /><span className={run.updateInterrupted || look.pauseHint ? 'automations-run-notice' : undefined}>{state}</span>
        </span>
      </span>
      <span className="automations-run-cost">{run.costLabel}</span>
      {actions.length > 0 && (
        <span className="automations-run-actions">
          {actions.map((action) => (
            <Button
              key={action}
              variant={action === 'answer' || action === 'review' ? 'primary' : action === 'decline' || action === 'stop' ? 'quiet' : 'plain'}
              aria-label={`${runActionLabels[action]} ${run.title}`}
              aria-describedby={action === resend ? warningId : undefined}
              disabled={busy}
              onClick={() => onAction(action)}
            >
              {runActionLabels[action]}
            </Button>
          ))}
          {resend && <span id={warningId} className="automations-run-warning">重试可能再次扣费</span>}
        </span>
      )}
    </li>
  )
}

function DamagedTasks({ busy, onStartOver }: { busy: boolean; onStartOver(): void }) {
  const [asking, setAsking] = useState(false)
  return (
    <>
      <span>无法读取自动任务，可能是换了系统账号、重装了系统或文件损坏。<small>重新开始后，之前的自动任务和执行记录会看不到。</small></span>
      <Button disabled={busy} onClick={() => setAsking(true)}>重新开始</Button>
      {asking && (
        <SettingsSubdialog label="重新开始自动任务" width={420} top={270} className="small centered" onClose={() => setAsking(false)} footer={<>
          <Button data-autofocus onClick={() => setAsking(false)}>取消</Button>
          <Button variant="danger" disabled={busy} onClick={event => {
            if (isRepeatedClick(event)) return
            setAsking(false)
            onStartOver()
          }}>确认重新开始</Button>
        </>}>
          <h2>从空白任务列表重新开始？</h2>
          <p>之前的自动任务和执行记录将不再显示。星芒会保留原文件，但不保证能恢复。如果刚换过系统账号，建议先取消，换回原账号再试。</p>
        </SettingsSubdialog>
      )}
    </>
  )
}

export function AutomationsPage(props: AutomationsPageProps) {
  const { overview, loadError, now, available, actions, unfinished, onNotify } = props
  const [group, setGroup] = useState<TemplateGroup | '全部'>('全部')
  const [editor, setEditor] = useState<EditorState | null>(() => props.initialDraft ? startEditor(null, props.initialDraft) : null)
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  /** 同一件事再点一次用同一个编号，主进程就知道不是新的一次；内容改了才换。 */
  const requestIds = useRef(new Map<string, string>())
  /** 新建的关掉会留着；改已有的任务不留，走之前先问一句。 */
  const changed = editor !== null && editor.task !== null && JSON.stringify(editor.draft) !== JSON.stringify(editor.opened)
  const leaveEditor = useLeaveGuard()
  useUnsavedText('自动任务', changed)
  /** 收下的那一次试运行，按上面同一件事记着。 */
  const trials = useRef(new Map<string, { run: AutomationRunView; owner: object }>())
  // 正文可以继续改，去重仍按提交时的内容。只有真正保留的草稿才传递试运行的归属。
  const draftOwners = useRef(new WeakMap<UnfinishedTask, object>())
  const trialKeys = useRef(new WeakMap<object, { key: string; runId: string }>())
  const trialNotices = useRef(new Map<string, symbol>())
  // 填写窗口开着时整页被换掉（登录过期去了登录页），跟点关闭一样留着。
  const leave = useRef(keepNewTask)
  useEffect(() => { leave.current = keepNewTask })
  useEffect(() => () => leave.current(), [])

  function keepNewTask() {
    if (editor?.task !== null) return
    const kept = keepUnfinished(unfinished, editor)
    // 只打开推荐任务时，留下的仍是另一份手写稿，不能把这次试运行交给它。
    if (kept && kept !== unfinished) draftOwners.current.set(kept, editor.trialOwner)
    props.onUnfinishedChange(kept)
  }

  /** 一次只做一件，连点第二下不算。没做成就把原因写给客户。 */
  async function perform<TData>(
    call: () => Promise<{ readonly ok: true; readonly data: TData } | { readonly ok: false; readonly error: { readonly customerMessage: string } }>,
    onDone?: (data: TData) => void,
    onError?: (text: string) => void,
  ) {
    if (running.current) return
    running.current = true
    setBusy(true)
    function failed(text: string) {
      onError?.(text)
      onNotify({ text })
    }
    try {
      const result = await call()
      if (result.ok) onDone?.(result.data)
      else failed(result.error.customerMessage)
    } catch {
      failed('操作未完成，请稍后重试')
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  function requestIdFor(key: string): string {
    const known = requestIds.current.get(key)
    if (known) return known
    const created = crypto.randomUUID()
    requestIds.current.set(key, created)
    return created
  }

  if (!overview) {
    return (
      <div className="automations">
        <PageHeader title="自动任务" />
        <div className="automations-loading" role="status">
          {loadError === undefined && <><span className="xm-running-mark"><Icon name="loader-circle" size={18} /></span>正在读取</>}
          {loadError?.newer && <><span>{loadError.text}</span>{props.onOpenUpdates && <Button onClick={props.onOpenUpdates}>前往更新</Button>}</>}
          {loadError?.damaged === false && !loadError.newer && <><span>{loadError.text}</span><Button onClick={props.onReload}>重新读取</Button></>}
          {loadError?.damaged && <DamagedTasks busy={busy} onStartOver={() => void perform(() => actions.startOver(), props.onReload)} />}
        </div>
      </div>
    )
  }

  const loaded = overview
  const { tasks, runs, aiOptions } = loaded
  const templates = visibleTemplates(automationTemplates, available)
  const groups = templateGroups.filter((name) => templates.some((template) => template.group === name))
  const groupOptions: ReadonlyArray<{ value: TemplateGroup | '全部'; label: string }> = [{ value: '全部', label: '全部' }, ...groups.map((name) => ({ value: name, label: name }))]
  const shownGroup = group !== '全部' && groups.includes(group) ? group : '全部'

  function attentionOf(task: AutomationTaskView | undefined): AutomationRunView | undefined {
    const runId = task?.attentionRunId
    return runId ? runs.find((run) => run.runId === runId) : undefined
  }

  function openEditor(next: EditorState) {
    const previous = trialKeys.current.get(next.trialOwner)
    const key = previous?.key ?? trialKey(next)
    const run = trials.current.get(key)?.run
    // 同样的内容后来也可能又试了一次，不能让旧稿停掉另一份草稿的运行。
    if (!run || (previous && previous.runId !== run.runId)) return setEditor(next)
    trialKeys.current.set(next.trialOwner, { key, runId: run.runId })
    setEditor({ ...next, trial: { key, run } })
  }

  function openNew() {
    const owner = unfinished ? draftOwners.current.get(unfinished) : undefined
    openEditor(startEditor(null, unfinished ?? createBlankDraft(loaded), unfinished !== null, owner))
  }

  function openTask(task: AutomationTaskView) {
    openEditor(startEditor(task, draftFromTask(task)))
  }

  function openTemplate(template: AutomationTemplate) {
    const existing = tasks.find(({ templateId }) => templateId === template.id)
    if (existing) openTask(existing)
    else if (props.onOpenBotPreset && (template.id === 'news' || template.id === 'tidy')) props.onOpenBotPreset(template.id)
    else openEditor(startEditor(null, draftFromTemplate(template, loaded)))
  }

  function changeDraft(change: Partial<AutomationTaskDraft>) {
    setEditor((current) => current && { ...current, draft: { ...current.draft, ...change } })
  }

  function closeEditor() {
    keepNewTask()
    setEditor(null)
  }

  function openConversation(run: AutomationRunView) {
    if (run.conversationId !== null) props.onOpenConversation(run.conversationId)
  }

  function toggle(task: AutomationTaskView, enabled: boolean, inProgress: boolean) {
    const disabledText = inProgress ? `已停用 ${task.title} 的计划，不影响本次运行` : `已停用 ${task.title}`
    void perform(() => actions.setEnabled({ taskId: task.taskId, enabled }), (saved) => onNotify({
      text: !enabled ? disabledText : saved.pause ? '已启用，计划仍暂停' : `已启用，${describeSchedule(task.schedule)} 执行`,
      actionLabel: '撤销',
      onAction: () => void perform(() => actions.setEnabled({ taskId: task.taskId, enabled: !enabled })),
    }))
  }

  function resumeSchedule(taskId: string, resumePauseId: string) {
    void perform(() => actions.setEnabled({ taskId, enabled: true, resumePauseId }), () => {
      onNotify({ text: '已继续计划，从下次开始执行' })
    })
  }

  function remove(task: AutomationTaskView) {
    void perform(() => actions.removeTask({ taskId: task.taskId }), () => {
      setEditor(null)
      onNotify({ text: `已删除 ${task.title}`, actionLabel: '撤销', onAction: () => void perform(() => actions.restoreTask({ taskId: task.taskId })) })
    })
  }

  function save({ task, draft, restored }: EditorState) {
    if (task === null) {
      void perform(() => actions.createTask({ draft }), (created) => {
        setEditor(null)
        // 从推荐任务建的，留着的那份还没填完，不清。
        if (restored) props.onUnfinishedChange(null)
        onNotify({
          text: `已创建，${describeSchedule(created.schedule)} 首次执行`,
          actionLabel: '撤销',
          onAction: () => void perform(() => actions.removeTask({ taskId: created.taskId })),
        })
      })
      return
    }
    const before = draftFromTask(task)
    void perform(() => actions.updateTask({ taskId: task.taskId, revision: task.revision, draft }), (saved) => {
      setEditor(null)
      // 原编号已失效，不能承诺把它重新绑回去。
      if (task.folderUnavailable) return onNotify({ text: '已保存' })
      onNotify({
        text: '已保存',
        actionLabel: '撤销',
        onAction: () => void perform(() => actions.updateTask({ taskId: saved.taskId, revision: saved.revision, draft: before })),
      })
    })
  }

  function stop(runId: string) {
    void perform(() => actions.stopRun({ runId }), (run) => {
      for (const [key, trial] of trials.current) {
        if (trial.run.runId === runId) trials.current.set(key, { ...trial, run })
      }
      setEditor((current) => current?.trial?.run.runId === runId ? { ...current, trial: { ...current.trial, run } } : current)
      onNotify({ text: describeStop(run) })
    })
  }

  function acceptTrial(owner: object, key: string, run: AutomationRunView) {
    trialKeys.current.set(owner, { key, runId: run.runId })
    setEditor((current) => current?.trialOwner === owner ? { ...current, trial: { key, run }, trialError: undefined } : current)
    if (isUnderway(run)) trials.current.set(key, { run, owner })
    else forgetTrial(key)
  }

  function tryNow(entry: EditorState) {
    const { task, draft, opened, trialOwner } = entry
    const key = trialKey(entry)
    // 收下以后编号先留着：还没做完又点，主进程给回同一次，不多跑，也不报错。看见它结束了再点，才是新的一次。
    const trial = latestTrial(trials.current.get(key)?.run, runs)
    if (trial && !isUnderway(trial)) forgetTrial(key)
    void perform(() => actions.tryTask({ clientRequestId: requestIdFor(key), taskId: task?.taskId ?? null, draft }), (run) => {
      acceptTrial(trialOwner, key, run)
      if (!isUnderway(run)) {
        onNotify({ text: describeStop(run) })
        return
      }
      // 还是那一次，提示也只占一个位置，不一条条排着。
      const actionGroup = trialNotices.current.get(run.runId) ?? Symbol()
      trialNotices.current.set(run.runId, actionGroup)
      onNotify({ text: '正在试运行', actionLabel: '取消', actionGroup, onAction: () => stop(run.runId) })
    }, (trialError) => {
      // 改了内容再试被拒时，仍在跑的那一次还得能停。
      const previous = latestTrial(entry.trial?.run, runs)
      if (previous && isUnderway(previous)) return
      setEditor((current) => current?.opened === opened ? { ...current, trial: undefined, trialError } : current)
    })
  }

  function forgetTrial(key: string) {
    requestIds.current.delete(key)
    trials.current.delete(key)
  }

  function act(run: AutomationRunView, action: RunAction) {
    switch (action) {
      case 'answer':
      case 'review':
      case 'view':
        openConversation(run)
        return
      case 'decline': {
        const requestId = run.pendingRequestId
        if (requestId !== null) void perform(() => actions.declineRequest({ runId: run.runId, requestId }), () => onNotify({ text: '已拒绝' }))
        return
      }
      case 'stop':
        stop(run.runId)
        return
      case 'continue':
      case 'retry': {
        const key = `run:${run.runId}:${run.requestCount}`
        void perform(() => actions.continueRun({ clientRequestId: requestIdFor(key), runId: run.runId }), (resumed) => {
          requestIds.current.delete(key)
          if (resumed.trigger !== 'trial' || !isUnderway(resumed)) return
          // 从记录重试的可能是同一份草稿更早的版本，只把这次运行交还给它原来的草稿。
          for (const [draftKey, trial] of trials.current) {
            if (trial.run.runId === resumed.runId) {
              acceptTrial(trial.owner, draftKey, resumed)
              break
            }
          }
        })
      }
    }
  }

  return (
    <div className="automations">
      <PageHeader title="自动任务"><Button variant="primary" onClick={openNew}><Icon name="plus" size={17} />新建任务</Button></PageHeader>
      <div className="automations-view">
        <ScrollArea>
          <div className="automations-body">
            {tasks.some(task => task.folderUnavailable) && (
              <p role="status">部分任务的文件夹记录已失效。请打开这些任务，逐个重新选择文件夹并保存。</p>
            )}
            {tasks.length > 0
              ? <div className="automations-cards">{tasks.map((task) => {
                const current = runs.find((run) => run.taskId === task.taskId && run.status !== 'queued' && isUnderway(run))
                return (
                  <TaskCard
                    key={task.taskId}
                    task={task}
                    now={now}
                    attention={attentionOf(task)}
                    busy={busy}
                    onEdit={() => openTask(task)}
                    onToggle={(enabled) => toggle(task, enabled, !!current)}
                    onStop={current ? () => stop(current.runId) : undefined}
                    onResume={(id) => resumeSchedule(task.taskId, id)}
                    onAttention={openConversation}
                  />
                )
              })}</div>
              : (
                <div className="automations-empty">
                  <img src={emptyImage} height={128} alt="" />
                  <div>
                    <b>暂无自动任务</b>
                    <span>
                      {templates.length > 0 && '从推荐任务开始，或'}
                      <button type="button" className="xm-link" onClick={openNew}>新建任务</button>
                    </span>
                  </div>
                </div>
              )}
            {templates.length > 0 && (
              <>
                <div className="automations-heading">
                  <h2>推荐任务</h2>
                  {groups.length > 1 && <Segmented label="推荐任务分类" options={groupOptions} value={shownGroup} onChange={(name) => setGroup(name)} />}
                </div>
                <div className="automations-templates">
                  {templates.filter((template) => shownGroup === '全部' || template.group === shownGroup).map((template) => <TemplateCard key={template.id} template={template} added={tasks.some(({ templateId }) => templateId === template.id)} onSelect={() => openTemplate(template)} />)}
                </div>
              </>
            )}
            {runs.length > 0 && (
              <>
                <h2 className="automations-runs-title">执行记录</h2>
                <ul className="automations-runs">{runs.map((run) => {
                  const task = tasks.find((item) => item.taskId === run.taskId)
                  return <RunRow key={run.runId} run={run} task={task} attention={attentionOf(task)} now={now} busy={busy} onAction={(action) => act(run, action)} />
                })}</ul>
              </>
            )}
          </div>
        </ScrollArea>
      </div>
      {editor && (
        <TaskEditor
          savedTitle={editor.task?.title ?? null}
          draft={editor.draft}
          folder={editor.folder}
          folderUnavailable={editor.task?.folderUnavailable && editor.task.folder?.folderId === editor.draft.folderId}
          restored={editor.restored}
          changed={changed}
          busy={busy}
          aiOptions={aiOptions}
          launchAtLogin={loaded.launchAtLogin}
          folders={props.folders ?? false}
          platform={props.platform}
          onChange={changeDraft}
          onChooseFolder={() => void perform(() => actions.chooseFolder(), (folder) => {
            if (folder) setEditor((current) => current && { ...current, folder, draft: { ...current.draft, folderId: folder.folderId } })
          })}
          onRemoveFolder={() => setEditor((current) => current && { ...current, folder: null, draft: { ...current.draft, folderId: null } })}
          onAddPlugin={props.onAddPlugin}
          onOpenAgents={editor.task === null ? props.onOpenAgents : undefined}
          onLaunchAtLogin={(enabled) => void perform(() => actions.setLaunchAtLogin({ enabled }), () => onNotify({ text: enabled ? '已开启开机自动启动' : '已关闭开机自动启动' }))}
          onClear={() => { props.onUnfinishedChange(null); setEditor(startEditor(null, createBlankDraft(loaded))) }}
          onRemove={() => { if (editor.task) remove(editor.task) }}
          onTry={() => tryNow(editor)}
          trial={latestTrial(editor.trial?.run, runs)}
          trialChanged={editor.trial !== undefined && editor.trial.key !== trialKey(editor)}
          trialError={editor.trialError}
          onStop={stop}
          onSave={() => save(editor)}
          onNotify={onNotify}
          onClose={() => leaveEditor(closeEditor)}
        />
      )}
    </div>
  )
}
