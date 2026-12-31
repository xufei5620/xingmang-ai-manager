import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { AgentsSnapshot } from '../../../core/agents-contract'
import type { CodeWorkbenchDomainService, CodeWorkbenchProject } from '../../../core/code-workbench-contract'
import { ChangesPanel } from '../../pages/code/ChangesPanel'
import { CodeLayout, type CodeFrameProps } from '../../pages/code/CodeColumn'
import { RunningPage } from '../../pages/code/RunningPage'
import { taskDraftOf } from '../../pages/code/task-draft'
import { TasksPage } from '../../pages/code/TasksPage'
import { ToolsPage, type ToolInstallLabel } from '../../pages/code/ToolsPage'
import type { CodeCapabilities, CodeSectionId, CodeToolId, RunningWork } from '../../pages/code/types'
import { WorkspacePage } from '../../pages/code/WorkspacePage'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import type { UiDomainApi } from '../bridge'
import type { ChatSession, ChatSessionState } from '../chat/chat-session'
import { HostConversation, type HostConversationProps } from '../chat/HostConversation'
import { findConversation, shouldReloadChanges, toCodeProject, toCodeTasks, toCodeTools, toProviderId, toRecentWorks, toRunningWorks } from '../code/code-data'
import { createCodeSession, taskRestoreRetriesOf, type CodeSession, type CodeSessionState } from '../code/code-session'
import { settingsRequest } from '../page-request'
import { defineHostPage, type HostPageProps } from './define'
import { findAgentToolId } from './agents-view'
import { untilLoginEnds } from './launch-tool'

declare module '../bridge' {
  interface UiDomainApis { readonly coding: UiDomainApi<CodeWorkbenchDomainService> }
}

/** 还没接的几样：命令行、转交、独立副本、桌面端、更多工具、合并请求、远程电脑。接好一样，这里打开一样。 */
const capabilities: CodeCapabilities = {}

const signInHint = '请在账号菜单中退出登录，然后重新登录'

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = window.setTimeout(callback, delayMs)
  return () => window.clearTimeout(timer)
}

/** 换人通知可能先于页面卸载到达。删除和点击撤销以后等结果的这段时间也要守住。 */
async function whileSignedIn<T>(action: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController()
  const stop = untilLoginEnds(() => controller.abort())
  try {
    const result = await action(controller.signal)
    return controller.signal.aborted ? undefined : result
  } finally {
    stop()
  }
}

type View = { readonly section: CodeSectionId } | { readonly projectId: string }
/** 安装服务没起来时，已经装好的工具和原有项目照常使用。 */
type CodePageProps = HostPageProps<'coding'> & { readonly domains: Partial<HostPageProps<'agents'>['domains']> }

interface CellProps extends Pick<HostConversationProps, 'chat' | 'state' | 'conversationId' | 'openFeatures' | 'onNewConversation' | 'onRecharge' | 'onOpenDisabledKeys' | 'onSignIn' | 'onOpenAgents' | 'onOpenSkills' | 'onUseProvider' | 'onOpenFolder' | 'onNotify'> {
  readonly code: CodeSession
  readonly opened: CodeSessionState['opened'][string] | undefined
  readonly projectId: string
  /** 在里面说过话。没说过的，空着就是空着。 */
  readonly used: boolean
}

/** 一格对话。内容、输入框、批准都是对话页那一套，这里只在读内容之前把旧对话接回来。 */
function ConversationCell({ code, opened, projectId, used, ...conversation }: CellProps) {
  const { conversationId, state } = conversation
  // 重新登录或切走时，没打开完的那一次作废。这一格还摆着，就重新打开。
  const unopened = opened === undefined
  useEffect(() => {
    void code.prepare(projectId, conversationId)
  }, [code, projectId, conversationId, unopened])
  if (opened?.status === 'failed') {
    return <div className="code-panel-note" role="alert"><span>{opened.text}</span><Button onClick={() => void code.prepare(projectId, conversationId)}><Icon name="refresh-cw" size={16} />重试</Button></div>
  }
  if (opened?.status !== 'ready') return <div className="code-panel-note" role="status">正在打开对话</div>
  const view = state.conversations[conversationId]
  const empty = view?.detail?.messages.length === 0 && !view.outgoing
  return (
    <>
      {opened.resumed && used && empty && <div className="code-cell-note" role="status">之前的内容暂时无法显示，可以继续对话</div>}
      <HostConversation {...conversation} />
    </>
  )
}

function ProjectChanges({ code, project, state }: { readonly code: CodeSession; readonly project: CodeWorkbenchProject; readonly state: CodeSessionState }) {
  const { projectId, conversations } = project
  const previous = useRef(conversations)
  const changes = state.changes[projectId]
  const firstRead = changes === undefined
  useEffect(() => {
    const before = previous.current
    previous.current = conversations
    if (firstRead || shouldReloadChanges(before, conversations)) void code.loadChanges(projectId)
  }, [code, projectId, conversations, firstRead])
  // 客户可能在别的窗口里改过文件。只有面板开着时才跟着读。
  useEffect(() => {
    const read = () => void code.loadChanges(projectId)
    window.addEventListener('focus', read)
    return () => {
      window.removeEventListener('focus', read)
      code.clearChanges()
    }
  }, [code, projectId])
  return (
    <ChangesPanel
      state={changes ?? { status: 'loading' }}
      onReload={() => void code.loadChanges(projectId)}
      onViewedChange={(changeId, viewed) => void code.setViewed(projectId, changeId, viewed)}
    />
  )
}

/**
 * 在别的页面点的，或者点完离开过这一页的，安装都还在进行。按钮照主程序说的写，不能又变回「安装并打开」。
 */
function useInstallingTools(agents: HostPageProps<'agents'>['domains']['agents'] | undefined): ReadonlyMap<string, ToolInstallLabel> {
  const [snapshot, setSnapshot] = useState<AgentsSnapshot>()
  useEffect(() => {
    if (!agents) return
    let latest = false
    let current = true
    const unsubscribe = agents.subscribe((event) => {
      if (event.type !== 'snapshot-changed') return
      latest = true
      setSnapshot(event.snapshot)
    })
    void agents.getSnapshot().then((reply) => { if (current && !latest && reply.ok) setSnapshot(reply.data) }, () => undefined)
    return () => {
      current = false
      unsubscribe()
      setSnapshot(undefined)
    }
  }, [agents])
  return useMemo(() => new Map(snapshot?.tools.flatMap(({ id, status }) => (
    (status.kind === 'waiting' || status.kind === 'running') && status.task === 'install'
      ? [[id, status.kind === 'waiting' ? '等待安装' : '安装中'] as const]
      : []
  ))), [snapshot])
}

function ConnectedCodePage({ accountScope, chat, chatState, domains, signedIn, openFeatures, showToast, navigate, back }: CodePageProps & { readonly chat: ChatSession; readonly chatState: ChatSessionState }) {
  const [code] = useState(() => createCodeSession({ chat, now: () => new Date(), notify: (text) => showToast({ text }), setTimer: startTimer }))
  const state = useSyncExternalStore(code.subscribe, code.getState, code.getState)
  const [chosenView, setChosenView] = useState<View>()
  const [chosenProjectId, setChosenProjectId] = useState<string>()
  const [collapsed, setCollapsed] = useState(false)
  const { coding } = domains
  const retries = taskRestoreRetriesOf(coding)
  const restoreRetries = useSyncExternalStore(retries.subscribe, retries.getState, retries.getState)
  const agents = signedIn && openFeatures.has('agents') ? domains.agents : undefined
  const installingTools = useInstallingTools(agents)
  useEffect(() => code.connect(coding), [code, coding])
  useLayoutEffect(() => {
    const stop = untilLoginEnds(code.cancelInstallOpen)
    return () => {
      stop()
      code.cancelInstallOpen()
    }
  }, [code, coding, agents])

  const { snapshot } = state
  const now = new Date()
  // AI 说话时这一页一秒重画很多次，清单没变就不重新算。
  const projects = useMemo(() => snapshot.projects.map((project) => toCodeProject(project, new Date())), [snapshot])
  const tools = useMemo(() => toCodeTools(chatState.options, snapshot), [chatState.options, snapshot])
  // 一进来就是最近用的那个项目；一个项目都没有时先去挑工具、选文件夹。
  const view: View = chosenView && (!('projectId' in chosenView) || projects.some(({ id }) => id === chosenView.projectId))
    ? chosenView
    : projects.length > 0 ? { projectId: projects[0].id } : { section: 'tools' }
  const projectId = projects.some(({ id }) => id === chosenProjectId) ? chosenProjectId : projects[0]?.id
  // 智能编程的格子里没有语音输入那个按钮。
  const cellFeatures = useMemo(() => new Set([...openFeatures].filter((id) => id !== 'voice')), [openFeatures])
  const notify = (text: string) => showToast({ text })

  function setView(next: View) {
    code.cancelInstallOpen()
    setChosenView(next)
  }

  async function start(target: string | undefined, toolId: CodeToolId, install = false) {
    const providerId = toProviderId(toolId)
    if (providerId === undefined) return
    const tool = tools.find(({ id }) => id === toolId)
    if (tool?.unavailable) return notify(`${tool.fullName} 暂不可用`)
    if (tool?.installed === false) {
      // 只有写明“安装并打开”的按钮才代客户安装。菜单里的“未安装”仍带去看详情。
      if (!install) return navigate('agents')
      if (!agents || !chatState.options.some((option) => option.id === providerId && option.availability === 'not-installed')) return notify('暂时无法安装工具，请稍后重试')
      const opened = await code.installAndOpen(target, providerId, agents)
      if (opened !== undefined) setView({ projectId: opened })
      return
    }
    code.cancelInstallOpen()
    const id = target ?? await code.addProject()
    if (id === undefined) return
    if (await code.startConversation(id, providerId) !== undefined) setView({ projectId: id })
  }

  async function addFolder() {
    code.cancelInstallOpen()
    const id = await code.addProject()
    if (id !== undefined) setChosenProjectId(id)
  }

  /** 主动切走才放弃等待。「继续」和指派自己打开项目时，仍要完成刚点的那一次。 */
  function switchView(next: View) {
    if ('section' in next && 'section' in view && next.section === view.section) return
    code.leaveView()
    setView(next)
  }

  function openConversation(target: string, conversationId: string) {
    switchView({ projectId: target })
    code.show(target, conversationId)
  }

  /** 工具页、运行页、任务页都只认对话编号，在哪个项目里从清单上查。 */
  function openById(conversationId: string | undefined) {
    const found = conversationId === undefined ? undefined : findConversation(snapshot, conversationId)
    if (found) openConversation(found.project.projectId, found.conversation.conversationId)
    else notify('未找到这段对话')
  }

  /** 只答画出来的那一条：点之前换了一条的，由主程序说已经过期。 */
  function deny({ conversationId, approval }: RunningWork) {
    if (approval) void chat.respondToApproval(conversationId, approval.requestId, 'deny')
  }

  async function removeProject(id: string) {
    const undo = await code.removeProject(id)
    if (undo) showToast({ text: '已从列表移除', actionLabel: '撤销', onAction: () => void undo() })
  }

  async function removeTasks(input: Parameters<CodeSession['removeTasks']>[0]) {
    const result = await whileSignedIn((signal) => code.removeTasks(input, signal))
    if (!result) return
    showToast({
      text: 'taskId' in input ? '已删除 1 项任务' : `已清理 ${result.removed} 项已完成任务`,
      actionLabel: '撤销',
      until: untilLoginEnds,
      onAction: () => void whileSignedIn(result.undo),
    })
  }

  async function assign(taskId: string, toolId: CodeToolId) {
    const providerId = toProviderId(toolId)
    const opened = providerId && await code.assignTask(taskId, providerId)
    // 等的时候去了别处的不拉走，任务已经指派好，那句话也写在对话里了。
    if (opened !== undefined) setChosenView((current) => current !== undefined && 'section' in current && current.section === 'tasks' ? { projectId: opened } : current)
  }

  const frame: CodeFrameProps = {
    back: back ?? { label: '首页', onBack: () => navigate('home') },
    capabilities,
    tools,
    projects,
    defaultView: 'chat',
    onNewWindow: ({ projectId: target, toolId }) => void start(target, toolId),
    onOpenSection: (section) => switchView({ section }),
    onOpenProject: (id) => switchView({ projectId: id }),
    onOpenConversation: openConversation,
    onOpenProjectFolder: (id) => void code.openFolder(id),
    onRemoveProject: (id) => void removeProject(id),
  }

  if (state.status !== 'ready') {
    return (
      <CodeLayout {...frame}>
        {state.status === 'loading' && <div className="code-panel-note" role="status">正在读取</div>}
        {state.status === 'failed' && <div className="code-panel-note" role="alert"><span>{state.workspaceError?.trim() || '项目读取失败'}</span><Button onClick={() => void code.reload()}><Icon name="refresh-cw" size={16} />重新读取</Button></div>}
      </CodeLayout>
    )
  }

  if ('projectId' in view) {
    const project = projects.find(({ id }) => id === view.projectId) ?? projects[0]
    const source = snapshot.projects.find((candidate) => candidate.projectId === project.id) ?? snapshot.projects[0]
    return (
      <WorkspacePage
        key={project.id}
        {...frame}
        project={project}
        workspace={code.layoutOf(source)}
        columnCollapsed={collapsed}
        panels={['changes']}
        renderWindow={(conversation) => (
          <ConversationCell
            code={code}
            opened={state.opened[conversation.id]}
            projectId={project.id}
            used={source.conversations.some(({ conversationId, state: doing }) => conversationId === conversation.id && doing !== 'idle')}
            chat={chat}
            state={chatState}
            conversationId={conversation.id}
            openFeatures={cellFeatures}
            onNewConversation={() => void start(project.id, conversation.toolId)}
            onRecharge={() => navigate('recharge')}
            onOpenDisabledKeys={() => {
              settingsRequest.ask('api-keys')
              navigate('settings')
            }}
            onSignIn={() => notify(signInHint)}
            onOpenAgents={() => navigate('agents')}
            onOpenSkills={() => navigate('skills')}
            onUseProvider={(providerId) => {
              const tool = tools.find(({ id }) => toProviderId(id) === providerId)
              if (tool) void start(project.id, tool.id)
            }}
            onOpenFolder={() => void code.openFolder(project.id)}
            onNotify={notify}
          />
        )}
        renderPanel={() => <ProjectChanges code={code} project={source} state={state} />}
        onWorkspaceChange={(workspace) => code.setLayout(project.id, workspace)}
        onColumnCollapsedChange={setCollapsed}
        onOpenFolder={() => void code.openFolder(project.id)}
      />
    )
  }

  if (view.section === 'running') {
    return (
      <RunningPage
        {...frame}
        works={toRunningWorks(snapshot, now)}
        onOpenWork={({ conversationId }) => openById(conversationId)}
        onStop={({ conversationId }) => void chat.stop(conversationId)}
        onContinue={({ conversationId }) => {
          const found = findConversation(snapshot, conversationId)
          if (!found) return
          setView({ projectId: found.project.projectId })
          void code.resume(found.project.projectId, conversationId)
        }}
        onDeny={deny}
      />
    )
  }

  if (view.section === 'tasks') {
    return (
      <TasksPage
        {...frame}
        tasks={toCodeTasks(snapshot, now)}
        assigning={state.assigning}
        removingTasks={state.removingTasks}
        restoreRetries={restoreRetries}
        onRetryRestore={(undoId) => void whileSignedIn((signal) => code.retryTaskRestore(undoId, signal))}
        projectId={projectId}
        onProjectChange={setChosenProjectId}
        onAddFolder={() => void addFolder()}
        addingTask={state.addingTask}
        draft={taskDraftOf(accountScope)}
        onAddTask={async (title) => projectId !== undefined && await code.addTask(projectId, title)}
        onRemoveTasks={(input) => void removeTasks(input)}
        onDoneChange={(taskId, done) => void code.setTaskDone(taskId, done)}
        onAssign={(taskId, toolId) => void assign(taskId, toolId)}
        onOpenTask={(taskId) => openById(snapshot.tasks.find((task) => task.taskId === taskId)?.conversationId)}
      />
    )
  }

  return (
    <ToolsPage
      {...frame}
      projectId={projectId}
      devices={[]}
      deviceId=""
      view="chat"
      moreToolIcons={[]}
      recents={toRecentWorks(snapshot, now)}
      installing={new Map(tools.flatMap(({ id }) => {
        const providerId = toProviderId(id)
        const label = installingTools.get((providerId && findAgentToolId(providerId)) ?? '') ?? (providerId !== undefined && providerId === state.installing ? '安装中' : undefined)
        return label ? [[id, label] as const] : []
      }))}
      onProjectChange={(id) => {
        code.cancelInstallOpen()
        setChosenProjectId(id)
      }}
      onAddFolder={() => void addFolder()}
      onDeviceChange={() => undefined}
      onViewChange={() => undefined}
      onOpenTool={(toolId) => void start(projectId, toolId, true)}
      onOpenDesktopApp={() => undefined}
      onOpenRecent={openById}
    />
  )
}

/** 对话那一份没建起来时（主程序没接上）什么都做不了，不画半张页面。 */
function CodeHostPage(props: CodePageProps) {
  return props.chat && props.chatState ? <ConnectedCodePage {...props} chat={props.chat} chatState={props.chatState} /> : null
}

export const codePage = defineHostPage({
  id: 'coding',
  requires: ['coding'],
  insideApp: true,
  Page: CodeHostPage,
})
