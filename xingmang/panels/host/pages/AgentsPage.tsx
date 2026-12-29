import { useEffect, useRef, useState } from 'react'
import type { AgentsAccepted, AgentsDomainService, AgentToolId } from '../../../core/agents-contract'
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

function AgentsHostPage({ domains, signedIn, platform, openedId, showToast, navigate, startConversation, restartComputer, installAccount }: HostPageProps<'agents'>) {
  const { agents } = domains
  const openLocation = useOpenActions(agents)
  const [snapshot, setSnapshot] = useState(() => blankSnapshot('checking'))
  const [openToolId, setOpenToolId] = useState<string>()
  const [models, setModels] = useState<Partial<Record<AgentToolId, readonly string[]>>>({})
  const [modelsAttempt, setModelsAttempt] = useState(0)
  const [modelsError, setModelsError] = useState<{ toolId: AgentToolId; message: string }>()
  const [ownKeyToolId, setOwnKeyToolId] = useState<AgentToolId>()
  const pendingSwitches = useRef(new Map<AgentToolId, () => void>())
  const [switchingAccountIds, setSwitchingAccountIds] = useState<ReadonlySet<string>>()
  const toast = useRef(showToast)
  useEffect(() => { toast.current = showToast })

  useEffect(() => {
    if (!signedIn) return undefined
    function showUnread(text: string): void {
      setSnapshot((shown) => (shown.tools.some(({ status }) => status.kind !== 'checking') ? shown : blankSnapshot('unknown')))
      toast.current({ text })
    }
    let current = true
    let pushed = false
    const switches = pendingSwitches.current
    function clearSwitches() {
      switches.clear()
      setSwitchingAccountIds(undefined)
    }
    // 过期时页面会留在登录框后面。不要等 React 换掉旧订阅才开始挡旧事件。
    const stop = untilLoginEnds(() => {
      current = false
      clearSwitches()
      setOwnKeyToolId(undefined)
    })
    const unsubscribe = agents.subscribe((event) => {
      if (!current) return
      if (event.type === 'notice') {
        if (event.action === 'launch') return
        if (event.action === 'change') switches.get(event.toolId)?.()
        // 通知没有单独的安装事件类型，只替换装好的那一句，保留主程序的其他提示。
        const installed = event.toolId === 'deepseek' && event.tone === 'success' && event.message.includes('已装好')
        if (event.action === 'change') toast.current({ text: event.message, detail: event.restartHint, important: true, until: untilLoginEnds })
        else toast.current({ text: installed ? `${agentLooks.deepseek.name} ${deepSeekInstalled}` : event.message })
      } else if (event.type === 'snapshot-changed') {
        pushed = true
        setSnapshot(event.snapshot)
      }
    })
    void agents.getSnapshot().then((result) => {
      // 等它回来的时候已经推来更新的一份了，不拿旧的盖回去。
      if (!current || pushed) return
      if (result.ok) setSnapshot(result.data)
      else showUnread(result.error.customerMessage)
    }, () => { if (current && !pushed) showUnread('暂时无法读取工具，请重试') })
    return () => {
      current = false
      clearSwitches()
      stop()
      unsubscribe()
    }
  }, [agents, signedIn])

  const opened = snapshot.tools.find(({ id }) => id === openToolId)
  const modelsToolId = signedIn && opened?.modelId ? opened.id : undefined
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
        if (result.ok) setModels((known) => ({ ...known, [toolId]: result.data }))
        else if (result.error.code !== 'ACCOUNT_SWITCHED') setModelsError({ toolId, message: result.error.customerMessage || fallback })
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

  function send(request: Promise<UiResult<unknown>>): void {
    void request.then(
      (result) => { if (!result.ok) toast.current({ text: result.error.customerMessage }) },
      () => toast.current({ text: '操作未完成，请重试' }),
    )
  }

  function forTool(run: (toolId: AgentToolId) => void): (id: string) => void {
    return (id) => { if (isAgentToolId(id)) run(id) }
  }

  const install = forTool((toolId) => send(agents.install({ toolIds: [toolId] })))
  const openOwnWindow = forTool((toolId) => void launchTool(agents, toolId, showToast))
  const openInChat = forTool((toolId) => {
    const providerId = agentChatProvider(toolId)
    if (!providerId || !startConversation) return toast.current({ text: '暂时无法打开对话，请稍后重试' })
    startConversation(providerId)
  })

  function launch(id: string, destination: 'home' | 'original') {
    if (destination === 'home') return openInChat(id)
    // 只对 Harness 卡片按安装情况选原版。桌面卡片始终指向桌面端。
    openOwnWindow(id === 'deepseek' ? findNativeTool(snapshot, 'dsh') ?? id : id)
  }

  // 请求发出去前就认准这次登录。受理前的拒绝直接返回，受理后的结果走上面的 notice。
  async function changeSetting(request: () => Promise<UiResult<AgentsAccepted>>, kind: 'change' | 'save-key', switchId?: AgentToolId): Promise<string | undefined> {
    const switches = pendingSwitches.current
    function showPending() {
      setSwitchingAccountIds(new Set([...switches.keys()].flatMap(accountSwitchIds)))
    }
    function finish() {
      if (!switchId || switches.get(switchId) !== finish) return
      switches.delete(switchId)
      showPending()
    }
    if (switchId) {
      if (accountSwitchIds(switchId).some((id) => switches.has(id))) return undefined
      switches.set(switchId, finish)
      showPending()
    }
    let current = true
    let accepted = false
    const stop = untilLoginEnds(() => {
      current = false
      stop()
    })
    function failed(text: string): string | undefined {
      if (!current || (switchId && switches.get(switchId) !== finish)) return undefined
      if (kind === 'save-key') return text
      toast.current({ text, important: true, until: untilLoginEnds })
      return undefined
    }
    try {
      const result = await request()
      accepted = result.ok
      if (!current) return undefined
      if (!result.ok) return result.error.code === 'ACCOUNT_SWITCHED' ? undefined : failed(result.error.customerMessage)
      if (kind !== 'save-key') return undefined
      const { restartHint } = result.data
      setOwnKeyToolId(undefined)
      toast.current({ text: restartHint ? 'API Key 已保存。' : 'API Key 已保存', detail: restartHint, important: Boolean(restartHint), until: untilLoginEnds })
      return undefined
    } catch {
      return failed('操作未完成，请重试')
    } finally {
      if (!accepted) finish()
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
        onOpenTool={setOpenToolId}
        onInstall={install}
        onInstallAll={(ids) => {
          const toolIds = ids.filter(isAgentToolId)
          if (toolIds.length > 0) send(agents.install({ toolIds }))
          else toast.current({ text: '常用工具已全部安装' })
        }}
        onRetry={forTool((toolId) => {
          const status = snapshot.tools.find(({ id }) => id === toolId)?.status
          if (status?.kind === 'failed' && status.actionHint) {
            setOpenToolId(undefined)
            if (status.actionHint === 'sign-in') installAccount?.signIn()
            else installAccount?.topup({ toolId, task: status.task })
            return
          }
          if (status?.kind === 'failed' && status.task === 'update') send(agents.update({ toolId }))
          else install(toolId)
        })}
        onCancel={forTool((toolId) => send(agents.cancelInstall({ toolId })))}
        onUpdate={forTool((toolId) => send(agents.update({ toolId })))}
        onReinstall={forTool((toolId) => send(agents.reinstall({ toolId })))}
        onUninstall={forTool((toolId) => send(agents.uninstall({ toolId })))}
        onLaunch={launch}
        onOpenInTerminal={openOwnWindow}
        onRestart={openOwnWindow}
        onRestartComputer={restartComputer}
        onRecheck={() => send(agents.recheck())}
        switchingAccountIds={switchingAccountIds}
        onSourceChange={(id, source, options) => {
          if (!isAgentToolId(id)) return
          void changeSetting(() => agents.setSource({ toolId: id, source, ...options }), 'change', options?.onlyIfAnotherAccount ? id : undefined)
        }}
        onEnterOwnKey={forTool(setOwnKeyToolId)}
        onModelChange={(id, modelId) => { if (isAgentToolId(id)) void changeSetting(() => agents.setModel({ toolId: id, modelId }), 'change') }}
        onDriveChange={doNothing}
        onOpenLocation={forTool((toolId) => void openLocation(toolId, () => agents.openLocation({ toolId }), (text) => toast.current({ text })))}
        onShowBackups={doNothing}
        onSupport={() => navigate('help')}
      />
      {ownKeyToolId && (
        <OwnKeyDialog
          toolName={agentLooks[ownKeyToolId].name}
          replacing={snapshot.tools.some(({ id, source }) => id === ownKeyToolId && source === 'customer-own-credential')}
          onSave={(ownApiKey) => changeSetting(() => agents.saveOwnKey({ toolId: ownKeyToolId, ownApiKey }), 'save-key')}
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
