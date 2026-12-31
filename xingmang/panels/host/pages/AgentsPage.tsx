import { useEffect, useRef, useState } from 'react'
import type { AgentsAccepted, AgentsDomainEvent, AgentsDomainService, AgentToolId } from '../../../core/agents-contract'
import type { UiResult } from '../../../core/common'
import { AgentsPage } from '../../pages/agents/AgentsPage'
import { agentChatProvider, deepSeekInstalled } from '../../pages/agents/agents-state'
import { OwnKeyDialog } from '../../pages/agents/OwnKeyDialog'
import type { UiDomainApi } from '../bridge'
import { useOpenActions } from '../open-actions'
import { findNativeTool } from '../tools/native-app'
import { agentLooks, blankSnapshot, isAgentToolId, toAgentTools } from './agents-view'
import { defineHostPage, type HostPageProps } from './define'
import { launchTool, untilLoginEnds } from './launch-tool'

declare module '../bridge' {
  interface UiDomainApis { readonly agents: UiDomainApi<AgentsDomainService> }
}

function doNothing() {}

// 两张 Codex 卡片共用一份配置，切换时一起等，但只认发起操作的那张卡的结果。
function accountSwitchIds(id: AgentToolId): AgentToolId[] {
  return id === 'codex' || id === 'codex-desktop' ? ['codex', 'codex-desktop'] : [id]
}

type AgentsApi = UiDomainApi<AgentsDomainService>
interface AgentsView {
  receive(event: AgentsDomainEvent): void
  expire(): void
  /** 正在换账号的卡片变了。两张 Codex 卡片共用一份配置，一起等。 */
  switching(ids: ReadonlySet<string>): void
}

// 同一次登录用一份订阅。离开页面时只等自己发起、还没收到结果的切换；回来时接手这份，
// 避免页面和后台各弹一次。订阅里不保留已卸载页面的状态和回调。
const observers = new WeakMap<AgentsApi, ReturnType<typeof observeAgents>>()

function observeAgents(agents: AgentsApi, showToast: HostPageProps['showToast']) {
  let view: AgentsView | undefined
  /** 等结果的操作。true 是卡片上「换成当前账号」那一种，要在卡片上写着正在切换。 */
  const changes = new Map<AgentToolId, boolean>()
  const stop = untilLoginEnds(() => {
    view?.expire()
    view = undefined
    changes.clear()
    release()
  })
  const unsubscribe = agents.subscribe((event) => {
    if (event.type === 'notice' && event.action === 'change') {
      const waited = changes.delete(event.toolId)
      showSwitching()
      if (waited || view) showToast({ text: event.message, detail: event.restartHint, important: true, until: untilLoginEnds })
      release()
    } else if (event.type === 'change-cancelled') {
      changes.delete(event.toolId)
      showSwitching()
      release()
    } else view?.receive(event)
  })

  function switchingIds(): ReadonlySet<string> {
    return new Set([...changes].flatMap(([id, accountSwitch]) => accountSwitch ? accountSwitchIds(id) : []))
  }

  function showSwitching() {
    view?.switching(switchingIds())
  }

  function release() {
    if (view || changes.size || observers.get(agents) !== observer) return
    observers.delete(agents)
    unsubscribe()
    stop()
  }

  const observer = {
    attach(page: AgentsView) {
      view = page
      showSwitching()
      return () => {
        if (view === page) view = undefined
        release()
      }
    },
    switchingIds,
    waitFor(toolId: AgentToolId, accountSwitch: boolean) {
      if (changes.has(toolId)) return undefined
      changes.set(toolId, accountSwitch)
      showSwitching()
      return () => {
        changes.delete(toolId)
        showSwitching()
        release()
      }
    },
  }
  observers.set(agents, observer)
  return observer
}

function AgentsHostPage({ domains, signedIn, platform, openedId, showToast, navigate, startConversation, restartComputer, installAccount }: HostPageProps<'agents'>) {
  const { agents } = domains
  const openLocation = useOpenActions(agents)
  const [snapshot, setSnapshot] = useState(() => blankSnapshot('checking'))
  const latestSnapshot = useRef(snapshot)
  const [openToolId, setOpenToolId] = useState<string>()
  const [checkingCodex, setCheckingCodex] = useState(false)
  const [models, setModels] = useState<Partial<Record<AgentToolId, readonly string[]>>>({})
  const [modelsAttempt, setModelsAttempt] = useState(0)
  const [modelsError, setModelsError] = useState<{ toolId: AgentToolId; message: string }>()
  const [ownKeyToolId, setOwnKeyToolId] = useState<AgentToolId>()
  const [switchingAccountIds, setSwitchingAccountIds] = useState<ReadonlySet<string>>()
  const mounted = useRef(false)

  useEffect(() => {
    if (!signedIn) return undefined
    mounted.current = true
    function showSnapshot(next: typeof snapshot) {
      latestSnapshot.current = next
      setSnapshot(next)
    }
    function showUnread(text: string): void {
      if (latestSnapshot.current.tools.every(({ status }) => status.kind === 'checking')) showSnapshot(blankSnapshot('unknown'))
      showToast({ text, until: untilLoginEnds })
    }
    let current = true
    let pushed = false
    // 过期时页面会留在登录框后面。不要等 React 换掉旧订阅才开始挡旧事件。
    const observer = observers.get(agents) ?? observeAgents(agents, showToast)
    const detach = observer.attach({
      expire() {
        current = false
        showSnapshot(blankSnapshot('checking'))
        setOwnKeyToolId(undefined)
        setModels({})
        setSwitchingAccountIds(undefined)
      },
      switching: setSwitchingAccountIds,
      receive(event) {
        if (event.type === 'notice' && !event.action) {
          // 通知没有单独的安装事件类型，只替换装好的那一句，保留主程序的其他提示。
          const installed = event.toolId === 'deepseek' && event.tone === 'success' && event.message.includes('已装好')
          showToast({ text: installed ? `${agentLooks.deepseek.name} ${deepSeekInstalled}` : event.message, until: untilLoginEnds })
        } else if (event.type === 'snapshot-changed') {
          pushed = true
          showSnapshot(event.snapshot)
        }
      },
    })
    void agents.getSnapshot().then((result) => {
      // 等它回来的时候已经推来更新的一份了，不拿旧的盖回去。
      if (!current || pushed) return
      if (result.ok) showSnapshot(result.data)
      else showUnread(result.error.customerMessage)
    }, () => { if (current && !pushed) showUnread('暂时无法读取工具，请重试') })
    return () => {
      current = false
      mounted.current = false
      detach()
    }
  }, [agents, signedIn, showToast])

  const opened = snapshot.tools.find(({ id }) => id === openToolId)
  // 旧快照里勾着官方账号时没有 modelId，也要让主进程重新确认这两张卡共用的配置。
  const codexOpen = signedIn && opened?.status.kind === 'installed' && (opened.id === 'codex' || opened.id === 'codex-desktop')
  const modelsToolId = signedIn && opened && (opened.modelId || (codexOpen && checkingCodex)) ? opened.id : undefined
  useEffect(() => {
    if (!codexOpen) return undefined
    function checkAgain() {
      setCheckingCodex(true)
      setModelsAttempt(attempt => attempt + 1)
    }
    window.addEventListener('focus', checkAgain)
    return () => window.removeEventListener('focus', checkAgain)
  }, [codexOpen])
  useEffect(() => {
    setModelsError(undefined)
    if (!modelsToolId) return undefined
    let current = true
    const stop = untilLoginEnds(() => { current = false })
    async function readModels(toolId: AgentToolId) {
      const fallback = '暂时无法读取模型列表，请重试'
      try {
        const result = await agents.listModels({ toolId })
        if (!current) return
        if (result.ok) {
          setModels((known) => ({ ...known, [toolId]: result.data }))
          setCheckingCodex(false)
        } else if (result.error.code !== 'ACCOUNT_SWITCHED') setModelsError({ toolId, message: result.error.customerMessage || fallback })
      } catch {
        if (current) setModelsError({ toolId, message: fallback })
      }
    }
    void readModels(modelsToolId)
    return () => {
      current = false
      stop()
    }
  }, [agents, modelsToolId, modelsAttempt])

  function forTool(run: (toolId: AgentToolId) => void): (id: string) => void {
    return (id) => { if (isAgentToolId(id)) run(id) }
  }

  function update(toolId: string, targetId?: string) {
    // 事件可能已经到了，按钮还没来得及换。旧画面上的确认不能用在刚检测到的另一份上。
    if (!isAgentToolId(toolId) || latestSnapshot.current !== snapshot) return
    const tool = snapshot.tools.find(({ id }) => id === toolId)
    if (!tool || (tool.updateRequiresUninstall ? !targetId || targetId !== tool.uninstallTargetId : targetId !== undefined)) return
    if (tool.status.kind === 'failed' && tool.status.actionHint === 'topup') installAccount?.triedUpdate(toolId)
    void send(() => agents.update(targetId === undefined ? { toolId } : { toolId, targetId }))
  }

  const install = forTool((toolId) => void send(() => agents.install({ toolIds: [toolId] })))
  const openOwnWindow = forTool((toolId) => void launchTool(agents, toolId, showToast))
  const openInChat = forTool((toolId) => {
    const providerId = agentChatProvider(toolId)
    if (!providerId || !startConversation) return showToast({ text: '暂时无法打开对话，请稍后重试', until: untilLoginEnds })
    startConversation(providerId)
  })

  function launch(id: string, destination: 'home' | 'original') {
    if (destination === 'home') return openInChat(id)
    // 只对 Harness 卡片按安装情况选原版。桌面卡片始终指向桌面端。
    openOwnWindow(id === 'deepseek' ? findNativeTool(snapshot, 'dsh') ?? id : id)
  }

  // 先认准发起请求的登录，再调主程序。来源和模型在受理以后另有一条结果，保存密钥则直接返回。
  async function send(request: () => Promise<UiResult<AgentsAccepted>>, setting?: AgentToolId | 'save-key', accountSwitch = false): Promise<string | undefined> {
    const observer = observers.get(agents)
    if (!signedIn || !observer) return undefined
    // 卡片上已经写着「正在切换」，连点的第二下不用再说一次。
    if (accountSwitch && setting && observer.switchingIds().has(setting)) return undefined
    let current = true
    const stop = untilLoginEnds(() => {
      current = false
      stop()
    })
    function failed(text: string): string | undefined {
      if (!current) return undefined
      if (setting === 'save-key') {
        if (mounted.current) return text
        text = 'API Key 未保存，请重新填写。'
      }
      showToast({ text, important: !!setting, until: untilLoginEnds })
      return undefined
    }
    let cancelWait: (() => void) | undefined
    try {
      if (setting && setting !== 'save-key') {
        cancelWait = observer.waitFor(setting, accountSwitch)
        if (!cancelWait) return failed('正在处理上一项操作，请稍后再试。')
      }
      const result = await request()
      if (!current) return undefined
      if (!result.ok) {
        if (result.error.code === 'UNAUTHENTICATED') return undefined
        if (result.error.code !== 'ACCOUNT_SWITCHED') return failed(result.error.customerMessage)
        // 桥暂时忙时也可能回这一项。真的换人会触发上面的失效回调，仍在原弹窗就给出重试办法。
        return setting === 'save-key' ? failed('暂时无法保存，请稍后重试。') : undefined
      }
      if (!result.data.noChange) cancelWait = undefined
      if (setting !== 'save-key') return undefined
      const { restartHint } = result.data
      setOwnKeyToolId(undefined)
      showToast({ text: restartHint ? 'API Key 已保存。' : 'API Key 已保存', detail: restartHint, important: Boolean(restartHint), until: untilLoginEnds })
      return undefined
    } catch {
      return failed('操作未完成，请重试')
    } finally {
      cancelWait?.()
      if (current) stop()
    }
  }

  return (
    <>
      <AgentsPage
        platform={platform}
        tools={toAgentTools(snapshot, models, platform, installAccount?.credited)}
        moreTools={[]}
        openToolId={openToolId}
        modelListError={modelsError && modelsError.toolId === modelsToolId ? {
          message: modelsError.message,
          retry: () => setModelsAttempt((attempt) => attempt + 1),
        } : undefined}
        arrivedToolId={openedId !== null && isAgentToolId(openedId) ? openedId : undefined}
        onOpenTool={(id) => {
          setCheckingCodex(id === 'codex' || id === 'codex-desktop')
          setOpenToolId(id)
        }}
        onInstall={install}
        onInstallAll={(ids) => {
          const toolIds = ids.filter(isAgentToolId)
          if (toolIds.length > 0) void send(() => agents.install({ toolIds }))
          else showToast({ text: '常用工具已全部安装', until: untilLoginEnds })
        }}
        onRetry={forTool((toolId) => {
          const tool = snapshot.tools.find(({ id }) => id === toolId)
          const status = tool?.status
          if (status?.kind === 'failed' && status.actionHint) {
            setOpenToolId(undefined)
            if (status.actionHint === 'sign-in') installAccount?.signIn()
            else installAccount?.topup({ toolId, task: status.task, updateRequiresUninstall: tool?.updateRequiresUninstall })
            return
          }
          if (status?.kind === 'failed' && status.task === 'update') update(toolId)
          else install(toolId)
        })}
        onCancel={forTool((toolId) => void send(() => agents.cancelInstall({ toolId })))}
        onUpdate={update}
        onReinstall={forTool((toolId) => void send(() => agents.reinstall({ toolId })))}
        onUninstall={(toolId, targetId) => {
          if (isAgentToolId(toolId)) void send(() => agents.uninstall(targetId === undefined ? { toolId } : { toolId, targetId }))
        }}
        onLaunch={launch}
        onOpenInTerminal={openOwnWindow}
        onRestart={openOwnWindow}
        onRestartComputer={restartComputer}
        onRecheck={(toolId) => void send(() => isAgentToolId(toolId) ? agents.recheck({ toolId }) : agents.recheck())}
        switchingAccountIds={switchingAccountIds}
        imageSkillAccount={snapshot.imageSkillAccount}
        onSwitchImageSkill={() => void send(() => agents.switchImageSkillAccount())}
        onSourceChange={(id, source, options) => {
          if (!isAgentToolId(id)) return
          void send(() => agents.setSource({ toolId: id, source, ...options }), id, options?.onlyIfAnotherAccount)
        }}
        onEnterOwnKey={forTool(setOwnKeyToolId)}
        onModelChange={(id, modelId) => { if (isAgentToolId(id)) void send(() => agents.setModel({ toolId: id, modelId }), id) }}
        onDriveChange={doNothing}
        onOpenLocation={forTool((toolId) => void openLocation(toolId, () => agents.openLocation({ toolId }), (text) => showToast({ text, until: untilLoginEnds })))}
        onShowBackups={doNothing}
        onSupport={() => navigate('help')}
      />
      {ownKeyToolId && (
        <OwnKeyDialog
          toolName={agentLooks[ownKeyToolId].name}
          replacing={snapshot.tools.some(({ id, source }) => id === ownKeyToolId && source === 'customer-own-credential')}
          onSave={(ownApiKey) => send(() => agents.saveOwnKey({ toolId: ownKeyToolId, ownApiKey }), 'save-key')}
          onClose={() => setOwnKeyToolId(undefined)}
        />
      )}
    </>
  )
}

export const agentsPage = defineHostPage({
  id: 'agents',
  requires: ['agents'],
  Page: AgentsHostPage,
})
