import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { OpenFeatures } from '../app/features'
import potteryGlaze from '../assets/samples/pottery-glaze.webp'
import potteryKids from '../assets/samples/pottery-kids.webp'
import potteryWheel from '../assets/samples/pottery-wheel.webp'
import potterySite from '../assets/code/pottery-site.webp'
import { AddDeviceDialog, type AddDeviceStep } from '../pages/code/AddDeviceDialog'
import { ChangesPanel } from '../pages/code/ChangesPanel'
import type { CodeFrameProps } from '../pages/code/CodeColumn'
import { findTool } from '../pages/code/code-view'
import { FilesPanel } from '../pages/code/FilesPanel'
import { HandoffCard } from '../pages/code/HandoffCard'
import { MergeRequestsPage } from '../pages/code/MergeRequestsPage'
import { RemotePage } from '../pages/code/RemotePage'
import { RunningPage } from '../pages/code/RunningPage'
import { TasksPage } from '../pages/code/TasksPage'
import { TeamPanel } from '../pages/code/TeamPanel'
import { ToolsPage } from '../pages/code/ToolsPage'
import type { ChangedFile, CodeConversation, CodePanelId, CodeWindowView } from '../pages/code/types'
import { WebPanel } from '../pages/code/WebPanel'
import { WorkspacePage } from '../pages/code/WorkspacePage'
import { openProject, type CodeWorkspaceState } from '../pages/code/workspace-state'
import { ApprovalCard } from '../pages/conversation/ApprovalCard'
import { AssistantRow, UserBubble } from '../pages/conversation/Bubbles'
import { ConversationComposer } from '../pages/conversation/ConversationComposer'
import { ConversationFrame } from '../pages/conversation/ConversationFrame'
import { StepRow } from '../pages/conversation/Steps'
import { settleSelection } from '../pages/home/composer-state'
import type { ComposerSelection } from '../pages/home/types'
import type { BackTarget } from '../ui/BackButton'
import { Icon } from '../ui/Icon'
import type { ToastMessage } from '../ui/Toast'
import {
  allCapabilities, codeDevices, codeProjects, codeTasks, codeTools, mergeRequests, moreToolIcons, potteryChanges, potteryEntries, previewFile, recentCodeWorks,
  remoteDevices, remoteWorks, runningWorks, salesChanges, salesEntries, teamMessages, windowLines, type CodeScenario,
} from './code'
import { composerFolders, composerProviders, composerSelections, composerSkills } from './home'

interface CodePreviewProps {
  scenario: CodeScenario
  openFeatures: OpenFeatures
  back: BackTarget
  onNotify(message: ToastMessage): void
}

/** 按项目名取用示例；这几个项目以外的没有做示例改动和文件。 */
const projectSamples: Readonly<Record<string, { changes: ReadonlyArray<ChangedFile>; entries: typeof potteryEntries }>> = {
  pottery: { changes: potteryChanges, entries: potteryEntries },
  sales: { changes: salesChanges, entries: salesEntries },
}

function SampleChat({ conversation, folderName, openFeatures, onNotYet }: { conversation: CodeConversation; folderName: string; openFeatures: OpenFeatures; onNotYet(): void }) {
  const { toolId, state } = conversation
  const { name, logo } = findTool(codeTools, toolId)
  const provider = composerProviders.find(({ id }) => id === toolId)
  const [text, setText] = useState('')
  const [selection, setSelection] = useState<ComposerSelection>({ ...composerSelections[toolId], usedPercent: 14 })
  const view = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (view.current) view.current.scrollTop = view.current.scrollHeight })
  if (!provider) return null
  return (
    <ConversationFrame
      viewRef={view}
      footer={state === 'approval'
        ? (
            <ApprovalCard
              approval={{ kind: 'command', aiPurpose: '安装短信组件，用于发送预约提醒', command: 'npm install sms-kit', files: [], folderName, trashDisposition: 'unknown', queuePosition: 1, queueTotal: 1, showCommandReasons: [], complete: true }}
              providerName={name}
              providerLogo={logo}
              onOpenFolder={onNotYet}
              onStop={onNotYet}
              onDeny={onNotYet}
              onAllow={onNotYet}
            />
          )
        : (
            <ConversationComposer
              text={text}
              provider={provider}
              selection={selection}
              attachments={[]}
              folders={composerFolders}
              folderId={null}
              skills={composerSkills}
              chosenSkillIds={[]}
              desktopControl="off"
              openFeatures={openFeatures}
              voice={{ status: 'needs-download', sizeLabel: '241 MB' }}
              running={state === 'running'}
              onTextChange={setText}
              onSelectionChange={(change) => setSelection((current) => settleSelection(provider, { ...current, ...change }))}
              onSend={onNotYet}
              onStop={onNotYet}
              onUpload={onNotYet}
              onRemoveAttachment={onNotYet}
              onFolderChange={onNotYet}
              onBrowseFolder={onNotYet}
              onSkillToggle={onNotYet}
              onDesktopControl={onNotYet}
              onInspiration={onNotYet}
              onVoiceDownload={onNotYet}
              onVoiceCancelDownload={onNotYet}
              onVoiceStart={onNotYet}
              onVoiceFinish={onNotYet}
              onMicrophoneSettings={onNotYet}
              onCompact={onNotYet}
            />
          )}
    >
      {(windowLines[conversation.id] ?? []).map((line, index) => {
        if (line.kind === 'user') return <UserBubble key={index} text={line.text} />
        if (line.kind === 'step') return <StepRow key={index} icon="check" label={line.text} />
        if (line.from === undefined) return <AssistantRow key={index} logo={logo}>{line.text}</AssistantRow>
        return <HandoffCard key={index} tool={findTool(codeTools, line.from)} kind={line.kind} text={line.text} />
      })}
      {state === 'running' && <div className="code-state running"><Icon name="loader-circle" size={16} />进行中</div>}
      {state === 'approval' && <div className="conversation-step-row waiting"><Icon name="hand" size={16} />等待批准</div>}
    </ConversationFrame>
  )
}

const times = [
  { part: '上午', start: '10:00', note: '还剩 3 位' },
  { part: '下午', start: '14:00', note: '还剩 1 位', chosen: true },
  { part: '下午', start: '16:30', note: '还剩 5 位' },
  { part: '晚上', start: '19:00', note: '已约满', full: true },
]

/** 客户做的那个网页。真的界面里它在单独隔离的地方跑，这里只画个样子。 */
function SampleSite() {
  const row = { display: 'flex', alignItems: 'center' } as const
  return (
    <div style={{ background: '#fffdf9', color: '#2b211a', height: 700, overflow: 'hidden', fontSize: 15 }}>
      <div style={{ ...row, height: 48, padding: '0 24px', gap: 24, fontSize: 14 }}><b style={{ fontSize: 16, flex: 1 }}>陶艺时间</b><span>课程</span><span>作品</span><span>交通</span></div>
      <div style={{ height: 252, background: `url(${potterySite}) 0 62% / cover`, padding: '44px 26px' }}>
        <div style={{ fontSize: 28, fontWeight: 600, lineHeight: 1.28 }}>亲手制作<br />一只碗</div>
        <div style={{ marginTop: 8, color: '#5b5047', fontSize: 14 }}>两小时课程，零基础可参加。</div>
        <span style={{ display: 'inline-grid', placeItems: 'center', marginTop: 14, height: 38, padding: '0 18px', borderRadius: 10, background: '#2b211a', color: '#fff', fontWeight: 600, fontSize: 14 }}>选择时间</span>
      </div>
      <div style={{ padding: '16px 24px 0' }}>
        <b style={{ fontSize: 16 }}>这周六，12 月 26 日</b>
        <div style={{ ...row, gap: 9, marginTop: 10 }}>
          {times.map(({ part, start, note, chosen, full }) => (
            <div key={start} style={{ flex: 1, borderRadius: 11, padding: '8px 12px', boxShadow: `inset 0 0 0 ${chosen ? '1.5px #b4552d' : '1px #e6e0d6'}`, background: chosen ? '#fdf1eb' : full ? '#f4f2ee' : '#fff', color: full ? '#66615a' : undefined }}>
              <div style={{ fontSize: 12, color: '#756f66' }}>{part}</div>
              <b style={{ fontSize: 16, lineHeight: 1.35, display: 'block' }}>{start}</b>
              <div style={{ fontSize: 12, fontWeight: 500, color: chosen ? '#a3441c' : full ? '#66615a' : '#187452' }}>{note}</div>
            </div>
          ))}
        </div>
        <div style={{ ...row, gap: 9, marginTop: 14 }}>
          {[['拉坯体验', potteryWheel], ['釉下彩绘', potteryGlaze], ['亲子陶艺', potteryKids]].map(([label, picture]) => (
            <div key={label} style={{ flex: 1, height: 238, borderRadius: 12, background: `url(${picture}) center / cover`, position: 'relative' }}>
              <span style={{ position: 'absolute', left: 9, top: 9, background: '#fffffff0', borderRadius: 8, fontSize: 12, fontWeight: 600, padding: '3px 9px', whiteSpace: 'nowrap' }}>{label}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

function SamplePanel({ panel, projectId, onNotYet }: { panel: CodePanelId; projectId: string; onNotYet(): void }): ReactNode {
  const { changes, entries } = projectSamples[projectId] ?? { changes: [], entries: [] }
  const [viewedIds, setViewedIds] = useState<ReadonlyArray<string>>([])
  const [selected, setSelected] = useState<{ id: string; name: string }>()
  const [confirming, setConfirming] = useState(false)
  if (panel === 'web') return <WebPanel address="localhost:5173" onReload={onNotYet} onPickElement={onNotYet}><SampleSite /></WebPanel>
  if (panel === 'teamwork') return <TeamPanel tools={codeTools} messages={teamMessages[projectId] ?? []} confirmBeforeSending={confirming} onConfirmBeforeSendingChange={setConfirming} />
  if (panel === 'files') return <FilesPanel entries={entries} selectedId={selected?.id} preview={selected ? previewFile(selected.name) : { kind: 'none' }} onSelect={setSelected} onAddToConversation={onNotYet} onOpenExternally={onNotYet} />
  return (
    <ChangesPanel
      state={{ status: 'ready', files: changes.map((file) => ({ ...file, viewed: viewedIds.includes(file.id) })) }}
      onReload={onNotYet}
      onRevert={onNotYet}
      onViewedChange={(id, viewed) => setViewedIds((before) => viewed ? [...before, id] : before.filter((other) => other !== id))}
    />
  )
}

/** 用示例数据把智能编程跑起来，只给预览和比对用。 */
export function CodePreview({ scenario, openFeatures, back, onNotify }: CodePreviewProps) {
  const [view, setView] = useState(scenario.view)
  const [workspaces, setWorkspaces] = useState<Readonly<Record<string, CodeWorkspaceState>>>(() => (
    'projectId' in scenario.view && (scenario.windowIds || scenario.panel)
      ? { [scenario.view.projectId]: { ...openProject(codeProjects.find(({ id }) => 'projectId' in scenario.view && id === scenario.view.projectId) ?? codeProjects[0]), ...(scenario.windowIds && { windowIds: scenario.windowIds }), panel: scenario.panel } }
      : {}
  ))
  const [collapsed, setCollapsed] = useState(Boolean(scenario.columnCollapsed))
  const [toolProjectId, setToolProjectId] = useState('pottery')
  const [deviceId, setDeviceId] = useState('local')
  const [toolView, setToolView] = useState<CodeWindowView>('chat')
  const [tasks, setTasks] = useState(codeTasks)
  const [requestId, setRequestId] = useState('full-hint')
  const [device, setDevice] = useState(scenario.device)
  const notYet = () => onNotify({ text: '示例数据，不会真的执行' })
  const setStep = (step: AddDeviceStep) => setDevice((before) => ({ ...before, step }))
  // 智能编程的窗口里没有语音输入那个按钮。
  const windowFeatures: OpenFeatures = new Set([...openFeatures].filter((id) => id !== 'voice'))

  const frame: CodeFrameProps = {
    back,
    capabilities: allCapabilities,
    tools: codeTools,
    projects: codeProjects,
    defaultView: 'chat',
    onNewWindow: notYet,
    onMoreTools: () => setView({ section: 'tools' }),
    onOpenSection: (section) => setView({ section }),
    onOpenProject: (projectId) => setView({ projectId }),
    onOpenConversation: (projectId, conversationId) => {
      const project = codeProjects.find(({ id }) => id === projectId)
      if (!project) return
      setWorkspaces((before) => ({ ...before, [projectId]: { ...openProject(project), windowIds: [conversationId], focusedId: conversationId } }))
      setView({ projectId })
    },
  }

  if ('projectId' in view) {
    const project = codeProjects.find(({ id }) => id === view.projectId) ?? codeProjects[0]
    return (
      <WorkspacePage
        key={project.id}
        {...frame}
        project={project}
        workspace={workspaces[project.id] ?? openProject(project)}
        columnCollapsed={collapsed}
        panels={project.id === 'pottery' ? ['web', 'changes', 'files', 'teamwork'] : project.id === 'sales' ? ['changes', 'files', 'teamwork'] : ['changes', 'files']}
        renderWindow={(conversation, windowView) => windowView === 'chat' ? <SampleChat key={conversation.id} conversation={conversation} folderName={project.name} openFeatures={windowFeatures} onNotYet={notYet} /> : null}
        renderPanel={(panel) => <SamplePanel key={panel} panel={panel} projectId={project.id} onNotYet={notYet} />}
        onWorkspaceChange={(workspace) => setWorkspaces((before) => ({ ...before, [project.id]: workspace }))}
        onColumnCollapsedChange={setCollapsed}
        onOpenFolder={notYet}
        onHandOff={notYet}
      />
    )
  }
  if (view.section === 'tools') {
    return (
      <ToolsPage
        {...frame}
        projectId={toolProjectId}
        devices={codeDevices}
        deviceId={deviceId}
        view={toolView}
        moreToolIcons={moreToolIcons}
        recents={recentCodeWorks}
        onProjectChange={setToolProjectId}
        onAddFolder={notYet}
        onDeviceChange={setDeviceId}
        onViewChange={setToolView}
        onOpenTool={notYet}
        onOpenDesktopApp={notYet}
        onOpenRecent={notYet}
      />
    )
  }
  if (view.section === 'running') return <RunningPage {...frame} works={runningWorks} onOpenWork={notYet} onStop={notYet} onContinue={notYet} onDeny={notYet} />
  if (view.section === 'tasks') {
    return (
      <TasksPage
        {...frame}
        tasks={tasks}
        projectId={toolProjectId}
        onProjectChange={setToolProjectId}
        onAddFolder={notYet}
        onAddTask={async (title) => {
          setTasks((before) => [{ id: `task-${before.length}`, title, projectName: '陶艺课预约', projectIcon: 'calendar-check', state: 'todo', timeLabel: '刚刚' }, ...before])
          return true
        }}
        onDoneChange={(id, done) => setTasks((before) => before.map((task) => task.id === id ? { ...task, state: done ? 'done' : 'todo' } : task))}
        onAssign={notYet}
        onOpenTask={notYet}
      />
    )
  }
  if (view.section === 'merge-requests') return <MergeRequestsPage {...frame} requests={mergeRequests} selectedId={requestId} onSelect={setRequestId} onMerge={notYet} onReload={notYet} onRevert={notYet} onViewedChange={notYet} />
  return (
    <>
      <RemotePage {...frame} devices={remoteDevices} works={remoteWorks} onAddDevice={() => setDevice({ step: { kind: 'choose' } })} onConnect={notYet} onWake={notYet} onOpenWork={notYet} />
      {device && (
        <AddDeviceDialog
          tools={codeTools}
          step={device.step}
          initialKind={device.kind}
          initialForm={device.form}
          onClose={() => setDevice(undefined)}
          onCopyDownloadLink={notYet}
          onChooseKeyFile={() => Promise.resolve('id_ed25519')}
          onConnect={(form) => setStep({ kind: 'fingerprint', address: form.address, fingerprint: 'q3Vn7hT0xK9mZ2cR4wY6bL8dF1sG5jP0aE7uN3iO2kM' })}
          onTrustFingerprint={() => setStep({ kind: 'connected', name: '门店服务器', system: 'Ubuntu 24.04', tools: [{ toolId: 'claude-code', installed: true }, { toolId: 'codex', installed: false }] })}
          onRejectFingerprint={() => setStep({ kind: 'choose' })}
          onInstallTool={notYet}
        />
      )}
    </>
  )
}
