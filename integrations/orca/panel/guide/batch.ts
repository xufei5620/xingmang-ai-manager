import { installAccountGateIn } from '../../../../electron/install-account-gate-copy'
import type { SetupTool } from '../../setup'
import type { CliController, CliId } from '../cli/controller'
import type { DesktopController } from '../desktop/controller'
import type { DesktopPanelProps } from '../desktop/model'
import { cliIds, companionFor, desktopId, setupAction, setupRow, type SetupRow } from './model'

type Status = 'waiting' | 'running'
type BatchState = Partial<Record<SetupTool, Status>>

interface Step {
  tool: SetupTool
  action: 'install' | 'connect'
  needsNode?: boolean
  preserveConfig?: boolean
  cancelled?: boolean
}

interface Plan {
  steps: Step[]
  running?: Step
  index: number
}

interface GroupProgress {
  tool: SetupTool
  phase: 'waiting' | Step['action']
  index: number
  total: number
}

function accountExpired(message = '') {
  return /(?:账号|登录状态|登录|会话)已(?:变化|失效|过期)|请(?:先|重新)登录/.test(message)
}

function accountBlocked(row: SetupRow) {
  return row.notice?.recharge || [row.error, row.notice?.text].some((message) =>
    message && (installAccountGateIn(message) || accountExpired(message) || /无法确认当前账号的安装资格|当前账号不具备下载资格/.test(message)))
}

export function createSetupBatch(cli: CliController, desktop: DesktopController) {
  const listeners = new Set<() => void>()
  const plans = new Map<CliId, Plan>()
  let state: BatchState = {}
  let active = false
  let tail: Promise<void> | undefined

  function publish() {
    state = {}
    for (const { steps, running } of plans.values()) {
      for (const { tool } of steps) state[tool] = running?.tool === tool ? 'running' : 'waiting'
    }
    listeners.forEach((fn) => fn())
  }

  function group(primary: CliId): GroupProgress | undefined {
    const plan = plans.get(primary)
    if (!plan) return
    const { steps, running, index } = plan
    // Codex 的两个入口共用一份配置，首选命令行。只有它不能执行时才轮到桌面端。
    const shared = primary === 'codex' && steps.filter((step) => step.action === 'connect').length === 2
    return { tool: steps[0].tool, phase: running?.action ?? 'waiting', index, total: index + steps.length - Number(shared) }
  }

  function clear() {
    plans.clear()
    publish()
  }

  function start() {
    active = true
    // 账号变化时 CLI 控制器先作废快照，组件的卸载通知可能晚一步。
    const unsubscribe = cli.subscribe(() => {
      if (plans.size && cliIds.some((id) => accountExpired(cli.snapshot()[id]?.error))) clear()
    })
    return () => {
      active = false
      unsubscribe()
      tail = undefined
      clear()
    }
  }

  function read(tool: SetupTool) {
    return setupRow(tool, cli.snapshot(), desktop.snapshot(), desktop.ids)
  }

  async function run(primary: CliId, choices: readonly SetupTool[], onConnected: DesktopPanelProps['onConnected']) {
    const companion = companionFor[primary]
    if (!active || !cliIds.includes(primary) || plans.has(primary)) return
    const installs: Step[] = []
    const connections: Step[] = []
    const shared = primary === 'codex' ? read(primary) : undefined
    const keepShared = shared?.preserveConfig || shared?.configured
      || (shared?.codexDesktopStatus && shared.codexDesktopStatus !== 'connect')
    for (const tool of [primary, companion]) {
      if (!tool || !choices.includes(tool)) continue
      const row = read(tool)
      const action = setupAction(row)
      if (!action) continue
      if (action === 'install') installs.push({ tool, action, needsNode: row.needsNode, preserveConfig: row.preserveConfig })
      if (primary === 'antigravity') {
        // 两端的安装器自己处理首次设置。只有点击时已安装并选中的命令行可以单独配置工作台。
        if (tool === 'antigravity' && action === 'connect') connections.push({ tool, action })
      } else if (!row.preserveConfig && !keepShared) {
        connections.push({ tool, action: 'connect' })
      }
    }
    const plan: Plan = { steps: [...installs, ...connections], index: 0 }
    if (!plan.steps.length) return
    plans.set(primary, plan)

    // 切换到另一家后提交的任务也按顺序执行。取消后重选同一工具时，旧任务不能占用新任务的位置。
    const previous = tail
    const first = plan.steps[0]
    const work = (previous ?? Promise.resolve()).then(async () => {
      while (active && plans.get(primary) === plan) {
        const step = plan.steps[0]
        const { tool, action } = step
        const current = () => active && plans.get(primary) === plan && plan.steps[0] === step
        const app = desktopId(tool)
        let allowConnection = false
        try {
          if (accountExpired(read(primary).error)) { clear(); return }
          if (previous || step !== first) {
            const next = read(tool)
            if (next.progress || next.cancelling || (!next.pending && setupAction(next) !== action)) continue
            if (app) await desktop.refresh(app, false)
            else await cli.refresh(primary)
          }
          if (!current()) continue
          const row = read(tool)
          if (accountExpired(read(primary).error)) { clear(); return }
          if (setupAction(row) !== action || (row.needsNode && !step.needsNode)
            || (step.preserveConfig && !row.preserveConfig)) continue
          plan.running = step
          publish()
          if (!current() || step.cancelled) continue
          if (app) {
            await desktop.run(app, action, async (id) => {
              if (!current() || step.cancelled || id !== app || row.preserveConfig || accountExpired(read(primary).error)) return
              if (action === 'install' && app !== 'antigravity') allowConnection = true
              else await onConnected(id)
            })
          } else if (action === 'install' && primary !== 'antigravity') {
            await cli.run(primary, action, () => { allowConnection = true })
          } else {
            await cli.run(primary, action)
          }
          if (current() && (accountExpired(read(primary).error) || accountBlocked(read(tool)))) { clear(); return }
          // 刚装好桌面端时，只有命令行的检测知道共用配置是否就绪。没有后续连接就单独刷新一次。
          if (current() && tool === 'codexDesktop' && action === 'install' && !step.cancelled && read(tool).installed
            && !plan.steps.some((next) => next.action === 'connect') && !read(primary).notice) await cli.refresh('codex')
        } catch {
          // 控制器负责展示各项结果。未处理的异常不能被当成完成并继续执行下一项。
          if (!current()) continue
          clear()
          return
        } finally {
          if (current()) {
            plan.steps.shift()
            if (plan.running) {
              plan.index++
              if (primary === 'codex' && action === 'connect') plan.steps = []
              plan.running = undefined
            }
            // 安装失败、取消、状态变化或发现已有设置时，不从事后的检测结果推断有权连接。
            if (action === 'install' && !allowConnection) {
              // Codex 安装时发现了应保留的设置，桌面端也不能替它写共用配置。
              const keepBoth = tool === 'codex' && (read(tool).installed || read(tool).preserveConfig)
              plan.steps = plan.steps.filter((next) => next.tool !== tool && !(keepBoth && next.action === 'connect'))
            }
            if (!plan.steps.length) plans.delete(primary)
            publish()
          }
        }
      }
    })
    tail = work
    publish()
    try { await work }
    finally { if (tail === work) tail = undefined }
  }

  function cancelSteps(primary: CliId, tool?: SetupTool) {
    const plan = plans.get(primary)
    if (!plan) return
    const { running } = plan
    plan.steps = plan.steps.filter((step) => step === running || (tool && step.tool !== tool))
    if (!plan.steps.length) plans.delete(primary)
    if (running && (!tool || running.tool === tool)) {
      running.cancelled = true
      if (running.action === 'install' && (tool || read(running.tool).progress?.cancellable)) {
        const app = desktopId(running.tool)
        if (app) desktop.cancel(app)
        else cli.cancel(primary)
      }
    }
    publish()
  }

  function cancel(tool: SetupTool) {
    const primary = cliIds.find((id) => id === tool || companionFor[id] === tool)
    if (primary) cancelSteps(primary, tool)
  }

  return {
    start, run, cancel, group, cancelGroup: (primary: CliId) => cancelSteps(primary),
    snapshot: () => state,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}

export type SetupBatch = ReturnType<typeof createSetupBatch>
