import type { AntigravityService } from '../antigravity-service'
import { raceAbort } from '../bounded-response'
import { cliCatalog, isActiveProviderId, type ActiveProviderId } from '../catalog'
import type { InstallAccountCheck } from '../install-account-gate'
import type { RemoteFeatureGate } from '../remote-feature-gate'
import { toolInstallOffMessage, type RemoteFeatureTool } from '../remote-features'
import type { RendererMessageTarget, SystemService } from '../system-service'
import type { OrcaAdapterLease } from './orca'
import type { LocalOrcaTools } from './orca-tool-inspection'
import type { WorkbenchToolInstallation } from '../workbench-tool-state'

export interface OrcaToolInstallHost {
  currentLease(): OrcaAdapterLease | null
  /** 每次都向本机重新探测，不采用页面上次渲染时的状态。 */
  inspect(): Promise<Pick<LocalOrcaTools, 'cli' | 'desktops'>>
  inspectTerminalForInstall(id: ActiveProviderId | 'antigravity'): Promise<WorkbenchToolInstallation>
  remoteFeatures: Pick<RemoteFeatureGate, 'assertOn' | 'isOff'> & Partial<Pick<RemoteFeatureGate, 'subscribe'>>
  installAccountCheck: Pick<InstallAccountCheck, 'assertCanInstall'>
  service: Pick<SystemService, 'workbenchInstall'> & {
    antigravity?: Pick<AntigravityService, 'installForWorkbench'>
  }
}

type Tool = ActiveProviderId | 'antigravity'
type Choice = 'cli' | 'desktop' | 'recommended'
type InstallPart = Exclude<RemoteFeatureTool, 'workbuddy'>
const desktop: Readonly<Partial<Record<Tool, 'claudeDesktop' | 'codexDesktop' | 'antigravityDesktop'>>> = {
  claude: 'claudeDesktop', codex: 'codexDesktop', antigravity: 'antigravityDesktop',
}

function label(id: InstallPart): string {
  switch (id) {
    case 'antigravityCli': return 'Antigravity 命令行'
    case 'antigravityDesktop': return 'Antigravity'
    case 'codexDesktop': return 'Codex 桌面端'
    case 'claudeDesktop': return 'Claude Desktop'
    default: return cliCatalog[id].name
  }
}

function sameSession(a: OrcaAdapterLease, b: OrcaAdapterLease | null): boolean {
  return a.siteId === b?.siteId && a.userId === b.userId && a.sessionRevision === b.sessionRevision
}

function stale(): never {
  throw new Error('登录状态已变化，请重新检测工具。')
}

/** 只安装，不启动、不签密钥、不改配置。外部配置需用户另行授权。 */
export function createOrcaToolInstaller(host: OrcaToolInstallHost) {
  const active = new Map<Tool, {
    lease: OrcaAdapterLease
    choice: Choice
    target: RendererMessageTarget
    task: Promise<void>
  }>()

  async function run(id: Tool, choice: Choice, target: RendererMessageTarget, lease: OrcaAdapterLease) {
    const current = () => !target.isDestroyed() && sameSession(lease, host.currentLease())
    const check = () => { if (!current()) stale() }
    const cli = id === 'antigravity' ? 'antigravityCli' : id
    const app = desktop[id]
    const parts: InstallPart[] = []
    if (choice !== 'desktop') parts.push(cli)
    if (choice !== 'cli' && app) parts.push(app)
    for (const part of parts) {
      check()
      const snapshot = await host.inspect()
      check()
      const state = part === 'antigravityDesktop' ? snapshot.desktops.antigravity
        : part === 'codexDesktop' || part === 'claudeDesktop' ? snapshot.desktops[part] : snapshot.cli[id]
      if (state.installation === 'installed') continue
      if (part === app && choice === 'recommended' && state.installation === 'unsupported') continue
      const name = label(part)
      if (state.installation === 'unsupported') throw new Error(`当前系统不支持安装 ${name}。`)
      if (state.installation !== 'not-detected') throw new Error(`${name} 检测未完成，请重新检测。`)

      const feature = `install:${part}` as const
      const message = toolInstallOffMessage(name)
      // 每个组件只受自己的开关控制，校验和下载期间撤权，临交付时仍能同步停止。
      const transfer = new AbortController()
      // 原生 Grok 在安装文件和 PATH 均核验成功后同步通知。之后只剩清理临时文件，
      // 这时切号不能再回滚，也不再把已完成的安装报成失败；进度仍只发给本次登录。
      let committed = false
      const permitted = () => !transfer.signal.aborted && current() && !host.remoteFeatures.isOff(feature)
      const output: RendererMessageTarget = {
        isDestroyed: () => !permitted(),
        send(channel, payload) { if (permitted()) target.send(channel, payload) },
      }
      function assertCurrent() {
        transfer.signal.throwIfAborted()
        check()
        if (host.remoteFeatures.isOff(feature)) throw new Error(message)
      }
      async function terminalInstalled() {
        assertCurrent()
        const status = await raceAbort(host.inspectTerminalForInstall(id), transfer.signal)
        assertCurrent()
        if (status === 'installed') return true
        if (status === 'not-detected') return false
        throw new Error(`${name} 检测未完成，请重新检测。`)
      }
      async function assertAllowed() {
        transfer.signal.throwIfAborted()
        check()
        const firstRead = host.remoteFeatures.assertOn(feature, message)
        if (firstRead) await raceAbort(firstRead, transfer.signal)
        assertCurrent()
        // 余额读取可能和别的任务共用。只结束当前任务的等待。
        await raceAbort(host.installAccountCheck.assertCanInstall(), transfer.signal)
        assertCurrent()
      }

      // 远程开关有通知。窗口和租约只有同步查询接口，传输停在等响应时也要能撤销。
      // 这里只查内存中的失效条件，不轮询账号接口或本机进程。
      const recheck = () => {
        if (committed || transfer.signal.aborted) return
        try { assertCurrent() } catch (error) { transfer.abort(error) }
      }
      const unsubscribe = host.remoteFeatures.subscribe?.(recheck)
      const watch = setInterval(recheck, 200)
      watch.unref()
      try {
        await assertAllowed()
        assertCurrent()
        if (part === 'antigravityCli' || part === 'antigravityDesktop') {
          if (!host.service.antigravity) throw new Error('Antigravity 安装服务暂不可用。')
          await host.service.antigravity.installForWorkbench(
            part === 'antigravityCli' ? 'cli' : 'desktop',
            part === 'antigravityCli' ? async () => {
              await assertAllowed()
              if (await terminalInstalled()) throw new Error('已检测到 Antigravity 命令行，请重新检测。')
            } : assertAllowed,
            progress => output.send('antigravity:install-progress', progress),
            assertCurrent,
            transfer.signal,
            assertAllowed,
          )
        } else {
          const install = host.service.workbenchInstall
          if (!install) throw new Error('安装服务暂不可用，请稍后重试。')
          if (part === 'codexDesktop' || part === 'claudeDesktop') {
            await install[part](output, assertAllowed, transfer.signal)
          } else {
            await install.cli(part, output, assertAllowed, terminalInstalled, transfer.signal, () => { committed = true })
          }
        }
        if (!committed) assertCurrent()
      } finally {
        clearInterval(watch)
        unsubscribe?.()
      }
    }
  }

  return async function install(id: unknown, choice: unknown, target: RendererMessageTarget): Promise<void> {
    if ((!isActiveProviderId(id) && id !== 'antigravity')
      || (choice !== 'cli' && choice !== 'desktop' && choice !== 'recommended')
      || (choice === 'desktop' && !desktop[id])) throw new Error('当前工具不支持这项安装。')
    const owner = host.currentLease()
    if (!owner || (owner.siteId !== 'xm' && owner.siteId !== 'api') || !Number.isSafeInteger(owner.userId)
      || owner.userId <= 0 || !Number.isSafeInteger(owner.sessionRevision) || owner.sessionRevision < 0) stale()
    const lease = { ...owner }
    const previous = active.get(id)
    if (previous) {
      if (previous.target !== target || previous.choice !== choice || !sameSession(previous.lease, lease)) {
        throw new Error('该工具正在安装中，请稍后再试。')
      }
      return previous.task
    }
    // 同步占位之后才做第一次探测。完成、失败或取消时都释放这一组。
    const task = Promise.resolve().then(() => run(id, choice, target, lease)).finally(() => active.delete(id))
    active.set(id, { lease, choice, target, task })
    return task
  }
}
