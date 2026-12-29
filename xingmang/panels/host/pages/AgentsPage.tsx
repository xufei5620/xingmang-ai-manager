import { useEffect, useRef, useState } from 'react'
import type { AgentsAccepted, AgentsDomainEvent, AgentsDomainService, AgentToolId } from '../../../core/agents-contract'
import type { UiResult } from '../../../core/common'
import { AgentsPage } from '../../pages/agents/AgentsPage'
import { agentChatProvider, deepSeekInstalled } from '../../pages/agents/agents-state'
import { OwnKeyDialog } from '../../pages/agents/OwnKeyDialog'
import type { UiDomainApi } from '../bridge'
import { useOpenActions } from '../open-actions'
import { agentLooks, blankSnapshot, isAgentToolId, toAgentTools } from './agents-view'
import { defineHostPage, type HostPageProps } from './define'
import { launchTool, untilLoginEnds } from './launch-tool'

declare module '../bridge' {
  interface UiDomainApis { readonly agents: UiDomainApi<AgentsDomainService> }
}

function doNothing() {}

type AgentsApi = UiDomainApi<AgentsDomainService>
interface AgentsView {
  receive(event: AgentsDomainEvent): void
  expire(): void
}

// 同一次登录用一份订阅。离开页面时只等自己发起、还没收到结果的切换；回来时接手这份，
// 避免页面和后台各弹一次。订阅里不保留已卸载页面的状态和回调。
const observers = new WeakMap<AgentsApi, ReturnType<typeof observeAgents>>()

function observeAgents(agents: AgentsApi, showToast: HostPageProps['showToast']) {
  let view: AgentsView | undefined
  const changes = new Set<AgentToolId>()
  const stop = untilLoginEnds(() => {
    view?.expire()
    view = undefined
    changes.clear()
    release()
  })
  const unsubscribe = agents.subscribe((event) => {
    if (event.type === 'notice' && event.action === 'change') {
      if (changes.delete(event.toolId) || view) showToast({ text: event.message, detail: event.restartHint, important: true, until: untilLoginEnds })
      release()
    } else view?.receive(event)
  })

  function release() {
    if (view || changes.size || observers.get(agents) !== observer) return
    observers.delete(agents)
    unsubscribe()
    stop()
  }

  const observer = {
    attach(page: AgentsView) {
      view = page
      return () => {
        if (view === page) view = undefined
        release()
      }
    },
    waitFor(toolId: AgentToolId) {
      if (changes.has(toolId)) return undefined
      changes.add(toolId)
      return () => {
        changes.delete(toolId)
        release()
      }
    },
  }
  observers.set(agents, observer)
  return observer
}

function AgentsHostPage({ domains, signedIn, platform, openedId, showToast, navigate, startConversation, restartComputer }: HostPageProps<'agents'>) {
  const { agents } = domains
  const openLocation = useOpenActions(agents)
  const [snapshot, setSnapshot] = useState(() => blankSnapshot('checking'))
  const [openToolId, setOpenToolId] = useState<string>()
  const [models, setModels] = useState<Partial<Record<AgentToolId, readonly string[]>>>({})
  const [ownKeyToolId, setOwnKeyToolId] = useState<AgentToolId>()
  const mounted = useRef(false)

  useEffect(() => {
    if (!signedIn) return undefined
    mounted.current = true
    function showUnread(text: string): void {
      setSnapshot((shown) => (shown.tools.some(({ status }) => status.kind !== 'checking') ? shown : blankSnapshot('unknown')))
      showToast({ text, until: untilLoginEnds })
    }
    let current = true
    let pushed = false
    // 过期时页面会留在登录框后面。不要等 React 换掉旧订阅才开始挡旧事件。
    const observer = observers.get(agents) ?? observeAgents(agents, showToast)
    const detach = observer.attach({
      expire() {
        current = false
        setOwnKeyToolId(undefined)
        setModels({})
      },
      receive(event) {
        if (event.type === 'notice' && !event.action) {
          // 通知没有单独的安装事件类型，只替换装好的那一句，保留主程序的其他提示。
          const installed = event.toolId === 'deepseek' && event.tone === 'success' && event.message.includes('已装好')
          showToast({ text: installed ? `${agentLooks.deepseek.name} ${deepSeekInstalled}` : event.message, until: untilLoginEnds })
        } else if (event.type === 'snapshot-changed') {
          pushed = true
          setSnapshot(event.snapshot)
        }
      },
    })
    void agents.getSnapshot().then((result) => {
      // 等它回来的时候已经推来更新的一份了，不拿旧的盖回去。
      if (!current || pushed) return
      if (result.ok) setSnapshot(result.data)
      else showUnread(result.error.customerMessage)
    }, () => { if (current && !pushed) showUnread('暂时无法读取工具，请重试') })
    return () => {
      current = false
      mounted.current = false
      detach()
    }
  }, [agents, signedIn, showToast])

  const opened = snapshot.tools.find(({ id }) => id === openToolId)
  const modelsToolId = opened?.modelId ? opened.id : undefined
  useEffect(() => {
    if (!signedIn || !modelsToolId) return undefined
    let current = true
    const stop = untilLoginEnds(() => { current = false })
    void agents.listModels({ toolId: modelsToolId }).then((result) => {
      if (current && result.ok) setModels((known) => ({ ...known, [modelsToolId]: result.data }))
    }, doNothing)
    return () => { current = false; stop() }
  }, [agents, signedIn, modelsToolId])

  function forTool(run: (toolId: AgentToolId) => void): (id: string) => void {
    return (id) => { if (isAgentToolId(id)) run(id) }
  }

  const install = forTool((toolId) => void send(() => agents.install({ toolIds: [toolId] })))
  const openOwnWindow = forTool((toolId) => void launchTool(agents, toolId, showToast))
  const openInChat = forTool((toolId) => {
    const providerId = agentChatProvider(toolId)
    if (!providerId || !startConversation) return showToast({ text: '暂时无法打开对话，请稍后重试', until: untilLoginEnds })
    startConversation(providerId)
  })

  // 先认准发起请求的登录，再调主程序。来源和模型在受理以后另有一条结果，保存密钥则直接返回。
  async function send(request: () => Promise<UiResult<AgentsAccepted>>, setting?: AgentToolId | 'save-key'): Promise<string | undefined> {
    const observer = observers.get(agents)
    if (!signedIn || !observer) return undefined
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
        cancelWait = observer.waitFor(setting)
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
        tools={toAgentTools(snapshot, models, platform)}
        moreTools={[]}
        openToolId={openToolId}
        arrivedToolId={openedId !== null && isAgentToolId(openedId) ? openedId : undefined}
        onOpenTool={setOpenToolId}
        onInstall={install}
        onInstallAll={(ids) => {
          const toolIds = ids.filter(isAgentToolId)
          if (toolIds.length > 0) void send(() => agents.install({ toolIds }))
          else showToast({ text: '常用工具已全部安装', until: untilLoginEnds })
        }}
        onRetry={forTool((toolId) => {
          const status = snapshot.tools.find(({ id }) => id === toolId)?.status
          if (status?.kind === 'failed' && status.task === 'update') void send(() => agents.update({ toolId }))
          else install(toolId)
        })}
        onCancel={forTool((toolId) => void send(() => agents.cancelInstall({ toolId })))}
        onUpdate={forTool((toolId) => void send(() => agents.update({ toolId })))}
        onReinstall={forTool((toolId) => void send(() => agents.reinstall({ toolId })))}
        onUninstall={forTool((toolId) => void send(() => agents.uninstall({ toolId })))}
        onLaunch={(id, destination) => destination === 'home' ? openInChat(id) : openOwnWindow(id)}
        onOpenInTerminal={openOwnWindow}
        onRestart={openOwnWindow}
        onRestartComputer={restartComputer}
        onRecheck={() => void send(() => agents.recheck())}
        onSourceChange={(id, source) => { if (isAgentToolId(id)) void send(() => agents.setSource({ toolId: id, source }), id) }}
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
