// 主窗口业务通道的处理器：Antigravity（命令行 agy 和桌面端）的检测、一键装、带着设置打开、切换账号。
// 密钥在这里按需签（手里有账号的只有这一层），交给 antigravity-service.ts 去写；明文不回渲染层（I3）。
import { resolveAntigravityManagedKey, type AntigravityManagedKey } from '../../account-cli-provisioner'
import type { AccountSourceTarget } from '../../account-source-switch'
import type { QueuedAccountWork } from '../../account-work-gate'
import type { AntigravityProgress, AntigravityService, AntigravityTarget } from '../../antigravity-service'
import { handOffInstallCancellation, installCheckSignal } from '../../install-cancellation'
import { runWhenOn } from '../../remote-feature-gate'
import { toolInstallOffMessage, toolLaunchOffMessage } from '../../remote-features'
import { createInstallFailureObserver } from '../../usage-stats'
import { parseWorkspace } from '../parsers/tools'
import type { IpcHandlerContext } from './context'
import type { LaunchWorkspaceGuard } from './launch'

const antigravityNames = { cli: 'Antigravity 命令行', desktop: 'Antigravity' } as const
const signInFirstMessage = '请先登录账号，再设置 Antigravity'

export function parseAntigravityTarget(value: unknown): AntigravityTarget {
  if (value !== 'cli' && value !== 'desktop') throw new Error('未知的 Antigravity 安装项')
  return value
}

export function parseAntigravitySourceTarget(value: unknown): AccountSourceTarget {
  if (value !== 'account' && value !== 'official') throw new Error('未知的账号来源')
  return value
}

export function registerAntigravityHandlers(ctx: IpcHandlerContext, workspaceGuard: LaunchWorkspaceGuard, caller?: 'agents'): () => void {
  const { options, registerTrustedHandler, service, accountService, automaticProvisioning, explicitProvisioning } = ctx
  const recordInstallFailure = createInstallFailureObserver(options.observeOperation)

  function antigravity(): AntigravityService {
    if (!service.antigravity) throw new Error('当前版本不支持 Antigravity')
    return service.antigravity
  }

  // 仅主进程内部登记的处理器能收到刚刚确认过的配置指纹，经典界面的 IPC 契约不变。
  function confirmedLaunch(value: unknown): string | undefined {
    if (value === undefined) return undefined
    if (caller !== 'agents' || typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('账号确认参数无效')
    return value
  }

  // 客户亲手点的安装、打开才签：读坏的额度记录可以清掉再签，同「重新写入密钥」（explicitProvisioning）。
  function resolveKey(): Promise<AntigravityManagedKey> {
    if (!accountService.getSessionState().account?.userId) return Promise.reject(new Error(signInFirstMessage))
    return resolveAntigravityManagedKey(explicitProvisioning, service, options.managedCliKeys)
  }

  // 换了账号、换了线路以后主进程自己跟（antigravity-service.ts 的 follow）：不是客户点的，走自动签发那一档，
  // 读坏的额度记录照旧停下、不清（同登录后那一轮同步）。撤通道时收回。
  service.antigravity?.bindFollowKey(() => {
    if (!accountService.getSessionState().account?.userId) return Promise.reject(new Error(signInFirstMessage))
    return resolveAntigravityManagedKey(automaticProvisioning, service, options.managedCliKeys)
  })

  // 点的时候是哪个账号先记下（scoped-queued，同 cli:launch）：排着队换了账号就不替上一个账号打开。
  async function forClickedAccount<T>(open: (accountWork: QueuedAccountWork | undefined) => Promise<T>): Promise<T> {
    const accountWork = options.accountWork?.queue()
    if (!accountWork) return open(undefined)
    try {
      return await open(accountWork)
    } finally {
      accountWork.release()
    }
  }

  registerTrustedHandler('antigravity:inspect', () => antigravity().inspect())

  registerTrustedHandler('antigravity:install', (event, target: unknown) => {
    const parsed = parseAntigravityTarget(target)
    const sender = event.sender
    function report(progress: AntigravityProgress): void {
      if (!sender.isDestroyed()) sender.send('antigravity:install-progress', progress)
    }
    const feature = parsed === 'cli' ? 'install:antigravityCli' : 'install:antigravityDesktop'
    return runWhenOn(options.remoteFeatures, feature, toolInstallOffMessage(antigravityNames[parsed]), async () => {
      await ctx.assertInstallAccount(parsed === 'cli' ? 'antigravityCli' : 'antigravityDesktop', installCheckSignal(sender))
      const signal = handOffInstallCancellation(sender)
      const installer = antigravity()
      if (!options.observeOperation) return signal ? installer.install(parsed, resolveKey, report, signal) : installer.install(parsed, resolveKey, report)
      return installer.install(parsed, resolveKey, report, signal ?? undefined, (error) => {
        recordInstallFailure(parsed === 'cli' ? 'antigravity' : 'antigravity-desktop', error)
      })
    })
  })

  registerTrustedHandler('antigravity:open-desktop', (_event, guard: unknown) => {
    const fingerprint = confirmedLaunch(guard)
    return forClickedAccount(async (accountWork) => (
      runWhenOn(options.remoteFeatures, 'launch:antigravityDesktop', toolLaunchOffMessage(antigravityNames.desktop), () => (
        fingerprint ? antigravity().openDesktop(resolveKey, accountWork, fingerprint) : antigravity().openDesktop(resolveKey, accountWork)
      ))
    ))
  })

  // 切回官方账号不用登录星芒（不签密钥）；改用当前账号要先登录，同 Claude Desktop 卡上的切换。
  registerTrustedHandler('antigravity:switch-source', (_event, target: unknown, guard: unknown) => {
    const parsed = parseAntigravitySourceTarget(target)
    if (guard !== undefined && (caller !== 'agents' || guard !== true || parsed !== 'account')) throw new Error('账号切换参数无效')
    if (parsed === 'account' && !accountService.getSessionState().account?.userId) throw new Error('请先登录账号，再改用当前账号')
    return guard ? antigravity().switchSource(parsed, resolveKey, true) : antigravity().switchSource(parsed, resolveKey)
  })

  // 开之前跟别的命令行工具一样，主目录、桌面这一类先问一句（#2375 B05）；关着的工具不先弹文件夹的问题，所以排在开关后面。
  // 客户最后没选文件夹就不打开，什么也不签、不写。
  registerTrustedHandler('antigravity:open-cli', (event, workspace: unknown, guard: unknown) => {
    const fingerprint = confirmedLaunch(guard)
    const target = parseWorkspace(workspace, service.readStoredConfig().workspace, process.platform)
    return forClickedAccount(async (accountWork) => (
      runWhenOn(options.remoteFeatures, 'launch:antigravityCli', toolLaunchOffMessage(antigravityNames.cli), async () => {
        const folder = await workspaceGuard.confirmNewLaunchWorkspace(event, target)
        if (folder === null) return
        return fingerprint ? antigravity().openCli(folder, resolveKey, accountWork, fingerprint) : antigravity().openCli(folder, resolveKey, accountWork)
      })
    ))
  })

  return () => {
    service.antigravity?.bindFollowKey(null)
  }
}
