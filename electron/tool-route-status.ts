/**
 * 工具线路要给客户看的那几样（xm 三线路 5.1.5、C20），从 tool-route-controller.ts 的快照和提示里整理出来，
 * 放进设置快照的 relayToolRouteStatus（不加 IPC 通道，界面收到 network:relay-route-changed 重读设置）。
 *
 * - 服务端正在切换：快照里有就给，首页安静显示一行。
 * - 三条线都连不上：每次确认失败立即更新。只有控制器按原因 24 小时限过频后才额外查一下
 *   管理工具自己能不能连上，能就在提示前面多说一句。
 * - 劫持：控制器每台电脑 7 天最多叫一次，这里出来以后半小时内给界面（窗口晚开、重载还能看到），带上换下来的是哪条。
 */
import type { RelayToolRouteStatus } from './app-settings'
import type { RelayEndpointId } from './relay-sites'
import type { RouteStatus } from './route-status-file'
import type { ToolRouteChange, ToolRouteChangeReason, ToolRouteNotice, ToolRouteSnapshot } from './tool-route-controller'

export const toolRouteHijackNoticeTtlMs = 30 * 60_000

export interface ToolRouteStatusBoardOptions {
  /** 管理工具自己这会儿能不能连上星芒（应用线路的健康检查）；查不出来按不能。 */
  appReachable(): Promise<boolean>
  /** 要给界面的东西变了：叫界面重读设置。 */
  changed(): void
  now?(): number
}

export interface ToolRouteStatusBoard {
  notice(notice: ToolRouteNotice): void
  /** 控制器的快照变了：恢复了就把三线全挂那条收起。 */
  update(snapshot: ToolRouteSnapshot): void
  status(snapshot: ToolRouteSnapshot): RelayToolRouteStatus | undefined
}

export function createToolRouteStatusBoard(options: ToolRouteStatusBoardOptions): ToolRouteStatusBoard {
  const now = options.now ?? Date.now
  let outage: NonNullable<RelayToolRouteStatus['outage']> | null = null
  let hijack: NonNullable<RelayToolRouteStatus['hijack']> | null = null

  return {
    notice(notice) {
      if (notice.kind === 'hijack') {
        hijack = { id: now(), line: notice.line }
        options.changed()
        return
      }
      // 提醒只补充同一轮的管理端证据。即使两轮时间戳相同，也不能把迟到的结果给下一轮。
      const detected = outage
      if (!detected || detected.reason !== notice.reason) return
      void options.appReachable().catch(() => false).then((appReachable) => {
        if (outage !== detected || !appReachable) return
        outage = { ...detected, appReachable }
        options.changed()
      })
    },
    update(snapshot) {
      // 快照由订阅方统一发布一次。等待服务端换线本身没有新的失败结论。
      if (snapshot.serverSwitching && snapshot.outage) return
      outage = snapshot.outage ? { id: now(), reason: snapshot.outage.reason, appReachable: false } : null
    },
    status(snapshot) {
      const age = hijack ? now() - hijack.id : -1
      const hijackShown = hijack && age >= 0 && age < toolRouteHijackNoticeTtlMs ? hijack : null
      const outageShown = snapshot.outage ? outage : null
      if (!snapshot.serverSwitching && !hijackShown && !outageShown) return undefined
      return {
        ...(snapshot.serverSwitching ? { serverSwitching: true as const } : {}),
        ...(outageShown ? { outage: outageShown } : {}),
        ...(hijackShown ? { hijack: hijackShown } : {}),
      }
    },
  }
}

export interface ToolRouteProbeRecord {
  ok: boolean
  kind?: string
  at: number
}

export interface ToolRouteReportInput {
  snapshot: ToolRouteSnapshot
  /** 最近一次读线路状态文件；还没读过给 null。 */
  lastStatus: { at: number; status: RouteStatus | null } | null
  /** 两条线路最近一次照工具的连法探测（tool-route-probe.ts）的结果。 */
  probes: Partial<Record<RelayEndpointId, ToolRouteProbeRecord>>
}

// 和设置里的叫法一样：只说线路1、线路2，不说在哪（yoyo 10-14）。默认那条（CF）是线路1，直连是线路2。
const reportLineNames: Readonly<Record<RelayEndpointId, string>> = { primary: '线路1', direct: '线路2' }
const reportChangeReasons: Readonly<Record<Exclude<ToolRouteChangeReason, 'recovered'>, string>> = {
  failed: '没连上',
  hijack: '的地址被指到了别处',
  incident: '服务端在处理故障',
  'payload-too-large': '上有个 Codex 对话太大、发不出去',
}

// 按这台电脑的时区说，和「星芒 AI 网络」那一项的应用线路换线时间同一个写法。
function reportTime(at: number): string {
  const date = new Date(at)
  return `${date.getMonth() + 1}月${date.getDate()}日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function describeToolRouteChange(change: ToolRouteChange): string {
  const from = reportLineNames[change.from]
  const to = reportLineNames[change.to]
  if (change.reason === 'recovered') return `${reportTime(change.at)}，${to}恢复稳定，换回${to}`
  return `${reportTime(change.at)}，${from}${reportChangeReasons[change.reason]}，改走${to}`
}

function describeProbe(record: ToolRouteProbeRecord): string {
  return `${reportTime(record.at)} ${record.ok ? '通' : `没通（${record.kind ?? 'unknown'}）`}`
}

/**
 * 「星芒 AI 网络」那一项导出报告里工具线路的几行（xm 三线路 C16）。只进导出的报告（检查页详情不列这些键），
 * 不带地址：状态文件里只取 incident 状态和洛杉矶那个域名指向哪台入口（lax / hkg 这类代号）。
 */
export function buildToolRouteReport(input: ToolRouteReportInput): Record<string, string> {
  const { snapshot, lastStatus, probes } = input
  const report: Record<string, string> = {
    toolLine: reportLineNames[snapshot.line],
    toolLineMode: snapshot.automatic ? '自动' : '固定',
  }
  if (snapshot.lastChange) {
    report.toolLastChange = describeToolRouteChange(snapshot.lastChange)
    if (snapshot.lastChange.trigger) report.toolLastChangeTrigger = snapshot.lastChange.trigger
  }
  if (snapshot.serverSwitching) report.toolServerSwitching = '是'
  if (snapshot.outage) report.toolOutage = snapshot.outage.reason
  if (!lastStatus) report.routeStatusFile = '还没读过'
  else if (!lastStatus.status) report.routeStatusFile = `${reportTime(lastStatus.at)} 读不到`
  else {
    report.routeStatusFile = `${reportTime(lastStatus.at)} 读得到`
    report.routeStatusIncident = lastStatus.status.incident.state
    const target = lastStatus.status.lines.direct?.target
    if (target) report.routeStatusDirectTarget = target
  }
  for (const line of ['direct', 'primary'] as const) {
    const record = probes[line]
    if (record) report[line === 'direct' ? 'toolProbeLosAngeles' : 'toolProbeCf'] = describeProbe(record)
  }
  return report
}
