// Codex 有个对话大到线路 1 发不出去（413）时帮客户换到线路 2（codex-payload-limit.ts）：盯着 Codex 的会话记录，
// 认出来以后星芒账号换工具线路、历史账号换应用线路，Codex 的配置跟过去、提示重开；换不成的提示新开对话。系统服务
// 和两套线路都建好后先接线，账号和它那条线路都就绪才读记录；提示板先建，系统服务把它放进设置快照。
import path from 'node:path'
import {
  type CodexPayloadLimitDependencies,
  type CodexPayloadNoticeBoard,
  createCodexPayloadLimitService,
  createCodexPayloadStateStore,
  createCodexRolloutWatcher,
} from '../codex-payload-limit'
import type { CodexPayloadNoticeKind } from '../running-tools'
import type { RuntimeLogStore } from '../runtime-log'
import type { SystemService } from '../system-service'
import type { NetworkRoutes } from './network-routes'

export interface CodexPayloadWatchOptions {
  managerDataDirectory: string
  codexHome: string
  runtimeLog: RuntimeLogStore
  readAccountSiteId: () => string
  /** 当前登录会话的标识（站点、用户编号和会话版本），没登录给 null。同账号重登也要作废旧结果。 */
  readAccountOwner?: () => string | null
  /** 确认配置、提示重开这段排进跟线的队伍、占账号工作（network-routes.ts 的 runPayload），探测线路不占。 */
  runAccountWork?: (task: () => Promise<boolean>) => Promise<boolean>
  routes: Pick<NetworkRoutes, 'relayRouteController' | 'toolRouteController' | 'toolRouting' | 'notifyRelayRouteChanged'>
  systemService: Pick<SystemService, 'followToolRoutes' | 'noteCodexPayloadRestart' | 'readStoredConfig'>
  notices: CodexPayloadNoticeBoard
  /** 发系统通知（客户这会儿多半在 Codex 里，看不见星芒角落那张卡）。 */
  notifyHost: (kind: CodexPayloadNoticeKind, eventKey: string) => void
}

type CodexPayloadRouting = Pick<CodexPayloadLimitDependencies,
  'activeSiteId' | 'accountOwner' | 'preference' | 'toolLine' | 'codexOnRelay' | 'holdDirect' | 'followCodex' | 'notify'>

/** 不碰文件的那一半：哪个站换哪套线路、Codex 的配置怎么跟过去、提示往哪发。 */
export function codexPayloadRouting(options: Omit<CodexPayloadWatchOptions, 'managerDataDirectory' | 'codexHome' | 'runtimeLog'>): CodexPayloadRouting {
  const { routes, systemService } = options
  const codexOnRelay = () => !systemService.readStoredConfig().officialProviders?.includes('codex')
  return {
    activeSiteId: () => options.readAccountSiteId(),
    accountOwner: () => options.readAccountOwner?.() ?? null,
    preference: (siteId) => routes.toolRouting.preferences[siteId],
    toolLine: (siteId) => routes.toolRouting.lines()[siteId].line,
    codexOnRelay,
    holdDirect(siteId, trigger) {
      const owner = options.readAccountOwner?.()
      const current = () => !!owner && options.readAccountOwner?.() === owner && options.readAccountSiteId() === siteId
        && routes.toolRouting.selection(siteId) !== undefined && codexOnRelay()
      if (!current()) return Promise.resolve('fixed')
      return siteId === 'solov'
        ? routes.toolRouteController.holdDirect(trigger, current)
        : routes.relayRouteController.holdDirect(siteId, trigger, current)
    },
    async followCodex(siteId, _result, stillCurrent) {
      const owner = options.readAccountOwner?.()
      const current = () => stillCurrent() && options.readAccountSiteId() === siteId
        && options.readAccountOwner?.() === owner && routes.toolRouting.selection(siteId) === 'direct'
      const follow = systemService.followToolRoutes
      if (!owner || !current() || !follow) return false
      // 换线通知可能已经先写好了，也可能还在整份写入。两站都等这一轮完成，由系统服务回读 Codex 实际地址、
      // 核对归属后再提示。检查运行中的工具也要等，期间换了会话或线路，旧提示就作废。
      const write = async () => {
        if (!current()) return false
        await follow({ reason: 'payload', providers: ['codex'], isCurrent: current })
        if (!current()) return false
        return await systemService.noteCodexPayloadRestart?.(current) ?? false
      }
      return options.runAccountWork ? options.runAccountWork(write) : write()
    },
    notify(kind) {
      const notice = options.notices.show(kind)
      routes.notifyRelayRouteChanged()
      options.notifyHost(kind, String(notice.id))
    },
  }
}

export function startCodexPayloadWatch(options: CodexPayloadWatchOptions) {
  const { runtimeLog } = options
  let service: ReturnType<typeof createCodexPayloadLimitService> | undefined
  let active: { owner: string; token: string; watcher: ReturnType<typeof createCodexRolloutWatcher> } | null = null
  let generation = 0
  let disposed = false

  // 线路暂未定、切号或退出都会撤监听；即使恢复成同一账号，先前的文件读取和异步探测也不能接着写。
  function currentToken(): string | null {
    return active && active.owner === options.readAccountOwner?.() ? active.token : null
  }
  function pause(): void {
    const previous = active
    active = null
    previous?.watcher.dispose()
  }
  function setAccount(owner: string | null, notBefore?: number): void {
    if (disposed || active?.owner === owner) return
    pause()
    if (!owner || options.readAccountOwner?.() !== owner) return
    // 一直用同一份处理记录和它的串行写队列，切号只换文件监听。
    const handler = service ??= createCodexPayloadLimitService({
      ...codexPayloadRouting({ ...options, readAccountOwner: currentToken }),
      ...createCodexPayloadStateStore(path.join(options.managerDataDirectory, 'codex-payload-sessions.json')),
      log: (level, event, message, detail) => runtimeLog.log(level, 'network', event, message, detail),
    })
    const token = String(++generation)
    const watcher = createCodexRolloutWatcher({
      sessionsDirectory: path.join(options.codexHome, 'sessions'),
      notBefore,
      onPayloadTooLarge(event) {
        if (currentToken() !== token) return
        void handler.payloadTooLarge(event).catch(error => runtimeLog.exception('network', 'codex-payload.follow-failed', error))
      },
      onLargeSession(event) {
        if (currentToken() === token) handler.largeSession(event)
      },
      log: (level, event, message, detail) => runtimeLog.log(level, 'config', event, message, detail),
    })
    active = { owner, token, watcher }
    watcher.start()
  }
  return {
    setAccount,
    dispose() {
      disposed = true
      pause()
    },
  }
}
