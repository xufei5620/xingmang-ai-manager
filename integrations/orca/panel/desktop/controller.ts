import { createLatestRequest } from '../../../../src/renderer-v2/latest-request'
import {
  antigravityProbe, clientProbe, codexProbe, desktopNotice, visibleTools,
  type DesktopId, type DesktopPanelProps, type Notice, type Probe, type UpdateOffer,
} from './model'
import { runDesktopAction, type Action, type Progress } from './operations'

interface Row extends Probe {
  progress?: Progress
  cancelling?: boolean
  notice?: Notice
}

interface Job {
  stop?: () => void
  cancellation?: Promise<boolean>
}

type Rows = Partial<Record<DesktopId, Row>>

export function createDesktopController({ api, capabilities, session }: Pick<DesktopPanelProps, 'api' | 'capabilities' | 'session'>) {
  const ids = visibleTools(capabilities)
  const clients = ids.filter((id) => id === 'claudeDesktop' || id === 'workbuddy')
  const reads = { codexDesktop: createLatestRequest(), external: createLatestRequest(), antigravity: createLatestRequest() }
  const jobs = new Map<DesktopId, Job>()
  const listeners = new Set<() => void>()
  let rows: Rows = Object.fromEntries(ids.map((id) => [id, { pending: true }]))
  let active = false

  function patch(id: DesktopId, fields: Partial<Row>) {
    if (!active) return
    rows = { ...rows, [id]: { ...rows[id], ...fields } }
    listeners.forEach((fn) => fn())
  }

  // 两个外部客户端共用一次正式检测。其它应用独立返回，慢的那一家不挡住已确认的操作。
  async function scan(group: keyof typeof reads, manual = false) {
    const targets = group === 'external' ? clients : [group]
    if (!active || !targets.length || (group !== 'external' && !ids.includes(group))) return
    const current = reads[group].begin()
    for (const id of targets) patch(id, { pending: true, ...(manual && !jobs.has(id) ? { notice: undefined } : {}) })
    function finish(id: DesktopId, result: Probe) {
      if (current()) patch(id, { pending: false, device: undefined, hidden: false, error: undefined, ...result })
    }
    try {
      if (group === 'external') {
        const results = await api.scanExternalClients(true)
        for (const id of clients) finish(id, clientProbe(id, results, capabilities))
      } else if (group === 'codexDesktop') {
        const status = await (manual ? api.checkCodexDesktopUpdate() : api.getCodexDesktopStatus())
        finish(group, codexProbe(status, capabilities))
      } else {
        finish(group, antigravityProbe(await api.inspectAntigravity(), session))
      }
    } catch (cause) {
      const error = desktopNotice(cause, '检测未完成，请重试。').text
      for (const id of targets) finish(id, { error })
    }
  }

  function refresh(id?: DesktopId, manual = true) {
    if (id) return scan(id === 'claudeDesktop' || id === 'workbuddy' ? 'external' : id, manual)
    return Promise.all([scan('external', manual), scan('codexDesktop', manual), scan('antigravity', manual)])
  }

  function start() {
    active = true
    const stop: Array<() => void> = []
    if (clients.length) stop.push(api.onExternalClientsChanged(() => void scan('external')))
    if (ids.includes('antigravity')) stop.push(api.onAntigravitySettingsFollowed(() => void scan('antigravity')))
    void refresh(undefined, false)
    return () => {
      active = false
      Object.values(reads).forEach((request) => request.invalidate())
      stop.forEach((unsubscribe) => unsubscribe())
      jobs.forEach((job) => job.stop?.())
      jobs.clear()
    }
  }

  async function run(id: DesktopId, action: Action, onConnected: DesktopPanelProps['onConnected'], confirmed?: UpdateOffer) {
    const row = rows[id]
    if (!active || !row?.device || row.pending || jobs.has(id)) return
    if (action === 'update' && (!confirmed || row.device.update !== confirmed)) return
    const job: Job = {}
    jobs.set(id, job)
    const current = () => active && jobs.get(id) === job
    patch(id, { notice: undefined, cancelling: false })
    let notice: Notice | undefined
    try {
      notice = await runDesktopAction({
        id, action, api, capabilities, session, current, device: row.device,
        onConnected: async (tool) => {
          if (job.cancellation && await job.cancellation) return
          if (current()) await onConnected(tool)
        },
        show: (progress) => { if (current()) patch(id, { progress }) },
        listen: (unsubscribe) => {
          job.stop?.()
          if (current()) job.stop = unsubscribe
          else unsubscribe?.()
        },
      })
    } catch (cause) {
      // IPC 可能先回安装中止，再回取消是否受理。拒绝取消不能吞掉真正的安装失败。
      const cancelled = job.cancellation && await job.cancellation
      notice = cancelled ? { text: action === 'update' ? '更新已取消' : '安装已取消' }
        : desktopNotice(cause, action === 'open' ? '无法打开应用，请重新检测。' : '操作未完成，请重试。')
    } finally {
      if (current()) {
        job.stop?.()
        job.stop = undefined
        patch(id, { progress: { label: '正在重新检测' }, cancelling: false, notice })
        await refresh(id, false)
        if (current()) {
          jobs.delete(id)
          patch(id, { progress: undefined })
        }
      }
    }
  }

  function cancel(id: DesktopId) {
    const job = jobs.get(id)
    const request = rows[id]?.progress?.cancel
    if (!active || !job || !request || job.cancellation) return
    patch(id, { cancelling: true, notice: undefined })
    job.cancellation = (async () => {
      try {
        const result = await request()
        if (result.cancelled) return true
        throw new Error(result.reason || '此步骤无法取消。')
      } catch (cause) {
        if (jobs.get(id) === job && rows[id]?.progress?.cancel === request) {
          patch(id, { cancelling: false, notice: desktopNotice(cause, '取消未成功，请稍后重试。') })
        }
        return false
      }
    })()
    void job.cancellation.then((accepted) => {
      if (!accepted && jobs.get(id) === job) {
        job.cancellation = undefined
        patch(id, { cancelling: false })
      }
    })
  }

  return {
    ids, start, refresh, run, cancel,
    snapshot: () => rows,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export type DesktopController = ReturnType<typeof createDesktopController>
