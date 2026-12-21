import { activeProviderIds, type ActiveProviderId } from '../../../../electron/catalog'
import { installationQueueWaitingMessage } from '../../../../electron/installation-queue-copy'
import type { AccountSessionState, AntigravityProgress, NodeRuntimeInstallResult, PlatformCapabilities } from '../../../../electron/ipc-contract'
import { createLatestRequest } from '../../../../src/renderer-v2/latest-request'
import type { PanelApi } from '../../contract'
import { connectAccountTools } from '../connect'
import { connectIdentity } from '../connect/policy'
import { desktopNotice, type Notice } from '../desktop/model'
import { percentOf } from '../desktop/operations'
import { antigravityCliProbe, cliProbe, cliProgress, type CliId, type CliRow } from './model'

export type { CliId, CliRow } from './model'
export type CliController = ReturnType<typeof createCliController>

interface Options {
  api: PanelApi
  session: AccountSessionState
  capabilities: PlatformCapabilities
  onInstalled?: (id: CliId) => void
}

type Rows = Partial<Record<CliId, CliRow>>
type Progress = NonNullable<CliRow['progress']>

interface Job {
  stop?: () => void
  cancellation?: Promise<boolean>
}

const ids: CliId[] = [...activeProviderIds, 'antigravity']
const antigravitySteps: Record<AntigravityProgress['phase'], string> = {
  queued: installationQueueWaitingMessage, preparing: '正在确认安装版本', downloading: '正在下载',
  verifying: '正在校验安装包', installing: '正在安装', configuring: '正在连接当前账号',
}

async function readCliConfig(api: PanelApi) {
  // 安装扫描独立于配置。任一项读不到时，仍要等扫描结果，但本次操作不能写配置。
  try {
    const [config, settings] = await Promise.all([api.getConfig(), api.getSettings()])
    return { config, settings }
  } catch { return undefined }
}

export function createCliController({ api, session, capabilities, onInstalled }: Options) {
  const owner = connectIdentity(session)
  const listeners = new Set<() => void>()
  const jobs = new Map<CliId, Job>()
  const reads = new Map(ids.map((id) => [id, createLatestRequest()]))
  let rows: Rows = Object.fromEntries(ids.map((id) => [id, { pending: true }]))
  let preparing: Promise<NodeRuntimeInstallResult> | undefined
  let active = false

  function set(id: CliId, row: CliRow) {
    rows = { ...rows, [id]: row }
    listeners.forEach((fn) => fn())
  }

  async function inspect(targets: CliId[]): Promise<Rows> {
    const results: Rows = {}
    if (!active) return results
    try {
      if (!owner) throw new Error('请登录后再操作。')
      if (targets[0] === 'antigravity') {
        if (capabilities.platform === 'linux' || !['arm64', 'x64'].includes(capabilities.architecture)) {
          return { antigravity: { canInstall: false, detail: '此设备暂不支持 Antigravity。' } }
        }
        return { antigravity: antigravityCliProbe(await api.inspectAntigravity()) }
      }
      const [system, profile] = await Promise.all([api.scanSystem(), readCliConfig(api)])
      for (const id of targets) {
        if (id !== 'antigravity') results[id] = cliProbe(id, capabilities, owner.site, system, profile?.config, profile?.settings)
      }
    } catch (cause) {
      const error = desktopNotice(cause, '未能完成工具检测，请重试。').text
      for (const id of targets) results[id] = { error }
    }
    return results
  }

  async function scan(group: CliId[]) {
    const targets = group.filter((id) => reads.has(id) && !jobs.has(id))
    if (!active || !targets.length) return
    const checks = targets.map((id) => ({ id, current: reads.get(id)!.begin() }))
    for (const id of targets) set(id, { pending: true })
    const results = await inspect(targets)
    for (const { id, current } of checks) {
      if (current()) set(id, { pending: false, ...results[id] })
    }
  }

  async function refresh(id?: CliId) {
    if (id) return scan([id])
    await Promise.all([scan([...activeProviderIds]), scan(['antigravity'])])
  }

  function stop() {
    active = false
    reads.forEach((read) => read.invalidate())
    jobs.forEach((job) => job.stop?.())
    jobs.clear()
  }

  function observe(next: AccountSessionState) {
    if (!active || connectIdentity(next)?.scope === owner?.scope) return
    stop()
    rows = Object.fromEntries(ids.map((id) => [id, { error: '账号已变化，操作已停止。' }]))
    listeners.forEach((fn) => fn())
  }

  function start() {
    active = true
    const unsubscribe = api.onAccountSessionChanged(observe)
    const unfollow = api.onAntigravitySettingsFollowed(() => void refresh('antigravity'))
    void refresh()
    return () => {
      stop()
      unsubscribe()
      unfollow()
    }
  }

  async function run(id: CliId, action: 'install' | 'connect', deferConnection?: () => void) {
    const initial = rows[id]
    const allowed = (row: CliRow) => action === 'install' ? row.canInstall : action === 'connect' && row.canConnect
    if (!active || !owner || !initial || initial.pending || jobs.has(id) || !allowed(initial)) return
    const job: Job = {}
    const current = () => active && jobs.get(id) === job
    jobs.set(id, job)
    reads.get(id)!.invalidate()
    const show = (progress: Progress) => {
      if (current()) set(id, { ...rows[id], progress })
    }
    async function confirm() {
      if (!current()) return false
      const next = await api.getAccountSession()
      if (current()) observe(next)
      return current()
    }
    // 一段安装只订阅它自己的事件。卸载、切换账号、进入下一步后，迟到的通知也必须失效。
    async function step<T>(listen: (report: (progress: Progress) => void) => () => void, install: () => Promise<T>) {
      let listening = true
      const unsubscribe = listen((progress) => { if (listening) show(progress) })
      job.stop = () => {
        listening = false
        job.stop = undefined
        unsubscribe()
      }
      try {
        if (!current()) throw new Error('操作已停止。')
        return await install()
      } finally { job.stop?.() }
    }
    async function prepareNode() {
      const label = '正在准备 Node.js 运行环境'
      show({ label })
      const result = await step((report) => api.onNodeRuntimeInstallProgress(({ percent }) => {
        report({ label, percent: percentOf(percent) })
      }), () => {
        preparing ??= api.installNodeRuntime().finally(() => { preparing = undefined })
        return preparing
      })
      if (!result.installed) throw new Error('未能确认 Node.js 安装结果，请重新检测。')
      return result.systemRestartRequired
    }
    async function installCli(provider: ActiveProviderId) {
      show({ label: '正在安装', cancellable: true })
      let complete = false
      await step((report) => api.onInstallProgress((event) => {
        if (event.provider !== provider) return
        // Windows 在 Claude 安装成功后可能继续装 Git。此时安装器已封住取消，后续输出不能再放开按钮。
        if (complete) return
        complete = event.state === 'success' || event.state === 'error'
        if (event.state === 'success' && provider === 'claude' && capabilities.platform === 'windows') {
          report({ label: '正在检查并准备 Git' })
          return
        }
        const progress = cliProgress(event)
        if (progress) report(progress)
      }), () => api.installCli(provider))
    }
    async function installAntigravity() {
      show({ label: antigravitySteps.preparing })
      const result = await step((report) => api.onAntigravityInstallProgress((event) => {
        if (event.target === 'cli') report({ label: antigravitySteps[event.phase], percent: percentOf(event.percent) })
      }), () => api.installAntigravity('cli'))
      if (!result.status.cliInstalled) throw new Error('尚未确认 Antigravity 命令行工具安装结果。')
      if (result.configureError) return desktopNotice(result.configureError, '已安装，尚未连接当前账号。')
    }

    let notice: Notice | undefined
    let checked: CliRow | undefined
    let attempted = false
    async function preflight() {
      checked = (await inspect([id]))[id]
      if (!current() || !checked || checked.error) return
      if (action === 'install' && checked.needsNode && !initial?.needsNode) {
        notice = { text: '现在还需要准备 Node.js 运行环境，请确认后再安装。' }
        return
      }
      if (!allowed(checked) || (id === 'antigravity' && checked.preserveConfig !== initial?.preserveConfig)) {
        notice = { text: '工具状态已变化，请重新确认。' }
        return
      }
      if (await confirm()) return checked
    }
    set(id, { ...initial, progress: { label: '正在检查工具状态' }, notice: undefined })
    try {
      const before = await preflight()
      if (!before || !current()) return
      if (action === 'install') {
        let preserve = initial.preserveConfig || before.preserveConfig
        if (before.needsNode) {
          checked = undefined
          if (await prepareNode()) {
            notice = { text: 'Node.js 已安装，请重启电脑后再安装命令行工具。' }
            return
          }
          if (!current()) return
          // 准备运行环境可能耗时数分钟。期间另装了同一工具，就不能把这次操作变成重装。
          const afterNode = await preflight()
          if (!afterNode || !current()) return
          if (afterNode.needsNode) {
            notice = { text: '尚未检测到可用的 Node.js，请重新检测后再安装工具。', error: true }
            return
          }
          preserve ||= afterNode.preserveConfig
        }
        checked = undefined
        attempted = true
        if (id === 'antigravity') notice = await installAntigravity()
        else await installCli(id)
        if (!current()) return
        show({ label: '正在确认安装结果' })
        const cancelled = job.cancellation && await job.cancellation
        if (!await confirm()) return
        checked = (await inspect([id]))[id]
        if (!current()) return
        if (cancelled) {
          notice = { text: checked?.installed ? '已安装，已取消后续连接。' : '安装已取消。' }
          return
        }
        if (!checked?.installed) {
          notice = { text: '尚未确认安装结果，请重新检测。', error: true }
          return
        }
        // Configuring a local Antigravity binary needs its own explicit click, even after an install.
        if (id === 'antigravity' || preserve || !checked.canConnect) return
        // 引导页等同一家的安装全部结束后再连接。只在本次安装确实成功且允许配置时交回这一步。
        if (deferConnection) return deferConnection()
      }
      if (!current()) return
      show({ label: '正在连接当前账号' })
      checked = undefined
      attempted = true
      if (id === 'antigravity') {
        await api.switchAntigravitySource('account')
        if (!await confirm()) return
        show({ label: '正在确认工作台配置' })
        checked = (await inspect([id]))[id]
        if (!checked?.installed || !checked.configured) {
          notice = { text: '暂时无法确认 Antigravity 的工作台配置，请重新检测。', error: true }
        }
        return
      }
      const result = await connectAccountTools(api, session, id, current)
      if (result.warnings.length || !result.connected.length) {
        notice = desktopNotice(result.warnings[0], '未能确认工具连接，请重新检测。')
      }
    } catch (cause) {
      const cancelled = job.cancellation && await job.cancellation
      notice = cancelled ? { text: '安装已取消。' } : desktopNotice(cause, '操作未完成，请重试。')
    } finally {
      if (current()) {
        if (!checked) {
          show({ label: '正在重新检测' })
          checked = (await inspect([id]))[id]
        }
        if (current()) {
          jobs.delete(id)
          set(id, { pending: false, ...checked, notice })
          if (active && attempted && checked?.installed && (action === 'install' || checked.configured)) onInstalled?.(id)
        }
      }
    }
  }

  function cancel(id: CliId) {
    const job = jobs.get(id)
    if (!active || id === 'antigravity' || !job || job.cancellation || rows[id]?.cancelling || !rows[id]?.progress?.cancellable) return
    set(id, { ...rows[id], cancelling: true, notice: undefined })
    if (!active || jobs.get(id) !== job) return
    const request = async () => {
      const result = await api.cancelCliInstall(id)
      if (!result.cancelled) throw new Error(result.reason || '此步骤无法取消。')
      return true
    }
    job.cancellation = request().catch((cause) => {
      if (jobs.get(id) === job) {
        job.cancellation = undefined
        set(id, { ...rows[id], cancelling: false, notice: desktopNotice(cause, '未能取消，请重试。') })
      }
      return false
    })
  }

  return {
    start, run, cancel, refresh,
    snapshot: () => rows,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}
