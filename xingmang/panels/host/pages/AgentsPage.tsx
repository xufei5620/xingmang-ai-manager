import { useEffect, useRef, useState } from 'react'
import type { AgentsDomainService, AgentToolId } from '../../../core/agents-contract'
import type { UiResult } from '../../../core/common'
import { AgentsPage } from '../../pages/agents/AgentsPage'
import { agentChatProvider, deepSeekInstalled } from '../../pages/agents/agents-state'
import { OwnKeyDialog } from '../../pages/agents/OwnKeyDialog'
import { readXingmangUiBridge, type UiDomainApi } from '../bridge'
import { useOpenActions } from '../open-actions'
import { agentLooks, blankSnapshot, isAgentToolId, toAgentTools } from './agents-view'
import { defineHostPage, type HostPageProps } from './define'

declare module '../bridge' {
  interface UiDomainApis { readonly agents: UiDomainApi<AgentsDomainService> }
}

function doNothing() {}

type AgentsApi = UiDomainApi<AgentsDomainService>

function untilLoginEnds(remove: () => void): () => void {
  return readXingmangUiBridge()?.account.subscribe((event) => {
    if (event.type === 'account-scope-reset' || event.type === 'session-expired') remove()
  }) ?? doNothing
}

// 打开先回「已受理」，真正的结果可能在切页以后才到。同一次登录、同一工具只等一份。
const opening = new WeakMap<AgentsApi, Set<AgentToolId>>()

function launchTool(agents: AgentsApi, toolId: AgentToolId, showToast: HostPageProps['showToast']): void {
  const pending = opening.get(agents) ?? new Set<AgentToolId>()
  if (pending.has(toolId)) return
  opening.set(agents, pending)
  pending.add(toolId)

  const unsubscribe = agents.subscribe((event) => {
    if (event.type === 'snapshot-changed' || event.toolId !== toolId) return
    if (event.type === 'launch-cancelled') finish()
    // 打开成功也可能附带账号来源或只读文件夹提醒。按启动结果排队，不靠提示文字猜有没有提醒。
    else if (event.action === 'launch') finish(event.message)
  })
  // 旧登录收不到新登录的事件，不能一直等下去。
  const unsubscribeAccount = untilLoginEnds(() => finish())
  let done = false
  function finish(message?: string): void {
    if (done) return
    done = true
    unsubscribe()
    unsubscribeAccount()
    pending.delete(toolId)
    if (message) showToast({ text: message, important: true, until: untilLoginEnds })
  }

  void agents.launch({ toolId }).then(
    (result) => { if (!result.ok) finish(result.error.code === 'ACCOUNT_SWITCHED' ? undefined : result.error.customerMessage) },
    () => finish('操作未完成，请重试'),
  )
}

function AgentsHostPage({ domains, platform, openedId, chat, chatState, showToast, navigate, restartComputer }: HostPageProps<'agents'>) {
  const { agents } = domains
  const openLocation = useOpenActions(agents)
  const [snapshot, setSnapshot] = useState(() => blankSnapshot('checking'))
  const [openToolId, setOpenToolId] = useState<string>()
  const [models, setModels] = useState<Partial<Record<AgentToolId, readonly string[]>>>({})
  const [ownKeyToolId, setOwnKeyToolId] = useState<AgentToolId>()
  const toast = useRef(showToast)
  useEffect(() => { toast.current = showToast })

  useEffect(() => {
    function showUnread(text: string): void {
      setSnapshot((shown) => (shown.tools.some(({ status }) => status.kind !== 'checking') ? shown : blankSnapshot('unknown')))
      toast.current({ text })
    }
    let current = true
    let pushed = false
    const unsubscribe = agents.subscribe((event) => {
      if (!current) return
      if (event.type === 'notice') {
        if (event.action === 'launch') return
        // 通知没有单独的安装事件类型，只替换装好的那一句，保留主程序的其他提示。
        const installed = event.toolId === 'deepseek' && event.tone === 'success' && event.message.includes('已装好')
        if (event.action === 'change') toast.current({ text: event.message, important: true, until: untilLoginEnds })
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
      unsubscribe()
    }
  }, [agents])

  const opened = snapshot.tools.find(({ id }) => id === openToolId)
  const modelsToolId = opened?.modelId ? opened.id : undefined
  useEffect(() => {
    if (!modelsToolId) return undefined
    let current = true
    void agents.listModels({ toolId: modelsToolId }).then((result) => {
      if (current && result.ok) setModels((known) => ({ ...known, [modelsToolId]: result.data }))
    }, doNothing)
    return () => { current = false }
  }, [agents, modelsToolId])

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
  const openOwnWindow = forTool((toolId) => launchTool(agents, toolId, showToast))
  const openInChat = forTool((toolId) => {
    const providerId = agentChatProvider(toolId)
    if (!providerId || !chat) return toast.current({ text: '暂时无法打开对话，请稍后重试' })
    // 名单还没到或工具暂时不可用时，只选中，不改默认，也不改成启动外部程序。
    const provider = chatState?.providers.find(({ id }) => id === providerId)
    chat.selectProvider(providerId, !provider || provider.unavailable)
    navigate('home')
  })

  async function saveOwnKey(toolId: AgentToolId, ownApiKey: string): Promise<string | undefined> {
    let current = true
    const stop = untilLoginEnds(() => {
      current = false
      stop()
      setOwnKeyToolId(undefined)
    })
    try {
      const result = await agents.saveOwnKey({ toolId, ownApiKey })
      if (!current) return undefined
      if (!result.ok) return result.error.customerMessage
      const { restartHint } = result.data
      setOwnKeyToolId(undefined)
      toast.current({ text: restartHint ? `API Key 已保存。${restartHint}` : 'API Key 已保存', important: Boolean(restartHint), until: untilLoginEnds })
      return undefined
    } catch {
      return current ? '操作未完成，请重试' : undefined
    } finally {
      if (current) stop()
    }
  }

  return (
    <>
      <AgentsPage
        tools={toAgentTools(snapshot, models, platform)}
        moreTools={[]}
        openToolId={openToolId}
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
          if (status?.kind === 'failed' && status.task === 'update') send(agents.update({ toolId }))
          else install(toolId)
        })}
        onCancel={forTool((toolId) => send(agents.cancelInstall({ toolId })))}
        onUpdate={forTool((toolId) => send(agents.update({ toolId })))}
        onReinstall={forTool((toolId) => send(agents.reinstall({ toolId })))}
        onUninstall={forTool((toolId) => send(agents.uninstall({ toolId })))}
        onLaunch={(id, destination) => destination === 'home' ? openInChat(id) : openOwnWindow(id)}
        onOpenInTerminal={openOwnWindow}
        onRestart={openOwnWindow}
        onRestartComputer={restartComputer}
        onRecheck={() => send(agents.recheck())}
        onSourceChange={(id, source) => { if (isAgentToolId(id)) send(agents.setSource({ toolId: id, source })) }}
        onEnterOwnKey={forTool(setOwnKeyToolId)}
        onModelChange={(id, modelId) => { if (isAgentToolId(id)) send(agents.setModel({ toolId: id, modelId })) }}
        onDriveChange={doNothing}
        onOpenLocation={forTool((toolId) => void openLocation(toolId, () => agents.openLocation({ toolId }), (text) => toast.current({ text })))}
        onShowBackups={doNothing}
        onSupport={() => navigate('help')}
      />
      {ownKeyToolId && (
        <OwnKeyDialog
          toolName={agentLooks[ownKeyToolId].name}
          replacing={snapshot.tools.some(({ id, source }) => id === ownKeyToolId && source === 'customer-own-credential')}
          onSave={(ownApiKey) => saveOwnKey(ownKeyToolId, ownApiKey)}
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
