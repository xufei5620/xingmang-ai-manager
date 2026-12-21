import type { AntigravityProgress, DesktopAppUpdateRequest, InstallCancelResult } from '../../../../electron/ipc-contract'
import { installationQueueWaitingMessage } from '../../../../electron/installation-queue-copy'
import { installAccountGateNotice, resolveInstallAccountGate } from '../../../../src/renderer-v2/features/tools/install-gate'
import {
  clientProbe, codexProbe, desktopNotice,
  type DesktopId, type DesktopPanelProps, type Device, type Notice,
} from './model'

export type Action = 'install' | 'update' | 'open' | 'connect'

export interface Progress {
  label: string
  percent?: number
  cancel?: () => Promise<InstallCancelResult>
}

interface Operation extends Pick<DesktopPanelProps, 'api' | 'session' | 'capabilities' | 'onConnected'> {
  id: DesktopId
  device: Device
  action: Action
  current(): boolean
  show(progress: Progress): void
  listen(unsubscribe?: () => void): void
}

const antigravitySteps: Record<AntigravityProgress['phase'], string> = {
  queued: installationQueueWaitingMessage,
  preparing: '正在确认安装版本',
  downloading: '正在下载',
  verifying: '正在校验安装包',
  installing: '正在安装',
  configuring: '正在连接当前账号',
}

export function percentOf(value: number | null): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value) : undefined
}

function installerProgress(op: Operation, subscribe: (report: (event: {
  phase: string
  message: string
  percent: number | null
}) => void) => () => void, cancel: Progress['cancel']) {
  op.show({ label: '正在准备安装', cancel })
  op.listen(subscribe(({ phase, message, percent }) => {
    // 完成与错误以 invoke 返回为准。晚到的事件不能盖住后续的接入或重新检测。
    if (phase === 'completed' || phase === 'error') {
      op.show({ label: '正在确认安装结果' })
      return
    }
    // 安装器决定哪一步已经不可中断，不能从进度文字或阶段名推断。
    op.show({ label: desktopNotice(message, '正在安装').text, percent: percentOf(percent), cancel })
  }))
}

async function openDesktop(op: Operation): Promise<Notice | undefined> {
  const { id, api } = op
  op.show({ label: '正在打开' })
  if (id === 'codexDesktop') {
    op.listen(api.onCodexDesktopLaunchProgress(({ message }) => op.show({ label: desktopNotice(message, '正在打开').text })))
    const result = await api.launchCodexDesktop('open')
    if (result.chineseLocale && result.chineseLocale.status !== 'verified') {
      return desktopNotice(result.chineseLocale.message, '尚未确认 Codex 的中文界面是否生效。')
    }
  } else if (id === 'antigravity') {
    const result = await api.openAntigravityDesktop()
    if (result.closeFirst) return { text: '请先完全退出 Antigravity，再点击「打开」以使用新设置。' }
    if (!result.opened) return { text: 'Antigravity 未能打开，请重试。', error: true }
  } else {
    op.listen(api.onExternalClientLaunchProgress((event) => {
      if (event.tool === id) op.show({ label: '正在准备打开所需的程序', percent: percentOf(event.percent) })
    }))
    const result = await api.launchExternalClient(id)
    if (result.preparationSkipped === 'elevated') {
      return { text: '请先退出以管理员身份运行的星芒，直接双击启动后再打开 Claude Desktop。' }
    }
  }
}

async function checkBeforeInstall(op: Operation) {
  const { id, action, api, capabilities, device } = op
  // Windows 安装器本身有关闭进程的步骤。重查之后只在确认没运行时交给它。
  if (id !== 'codexDesktop' && action !== 'update') return
  op.show({ label: '正在确认应用状态' })
  const probe = id === 'codexDesktop'
    ? codexProbe(await api.getCodexDesktopStatus(), capabilities)
    : clientProbe('claudeDesktop', await api.scanExternalClients(true), capabilities)
  if (probe.error) throw new Error(probe.error)
  const now = probe.device
  if (!now || (action === 'install' ? !now.canInstall : !now.installed || !now.update
    || now.update.target !== device.update?.target || now.version !== device.version)) {
    throw new Error('安装状态或版本已变化，请重新确认。')
  }
  if (now.installed && now.running !== false) throw new Error('请先保存工作并完全退出应用，再重新检测。')
}

async function connect(op: Operation): Promise<Notice | undefined> {
  if (!op.current()) return
  op.listen()
  op.show({ label: '正在检查账号连接' })
  try {
    await op.onConnected(op.id)
  } catch (cause) {
    const warning = desktopNotice(cause, '未能连接当前账号，请重试。')
    return { ...warning, text: (op.action === 'install' ? '应用已安装。' : '') + warning.text }
  }
}

async function installDesktop(op: Operation): Promise<Notice | undefined> {
  const { api, id, action, capabilities } = op
  await checkBeforeInstall(op)
  if (!op.current()) return
  const update: DesktopAppUpdateRequest | undefined = action === 'update' && capabilities.isMac
    ? { update: true, closeRunning: false } : undefined
  if (id === 'codexDesktop') {
    installerProgress(op, (report) => api.onCodexDesktopInstallProgress(report), () => api.cancelCodexDesktopInstall())
    const result = update ? await api.installCodexDesktop(update) : await api.installCodexDesktop()
    if (result.action === 'unchanged') return { text: '安装器未更改当前版本。' }
    if (result.action === 'installed' && action === 'install') {
      const warning = await connect(op)
      if (warning) return warning
    }
    if (result.storeNewerVersion) return { text: 'Microsoft Store 有更新版本，当前安装包尚未同步。' }
  } else if (id === 'claudeDesktop') {
    installerProgress(op, (report) => api.onExternalClientInstallProgress((event) => {
      if (event.tool === 'claudeDesktop') report(event)
    }), () => api.cancelExternalClientInstall('claudeDesktop'))
    const result = update ? await api.installExternalClient(id, update) : await api.installExternalClient(id)
    if (!result.installed || result.tool !== id || result.cachedAt || result.detectionError) {
      throw new Error('安装器已结束，尚未确认安装结果。')
    }
    if (action === 'install') return connect(op)
  } else if (id === 'antigravity') {
    op.show({ label: antigravitySteps.preparing })
    op.listen(api.onAntigravityInstallProgress((event) => {
      if (event.target === 'desktop') op.show({ label: antigravitySteps[event.phase], percent: percentOf(event.percent) })
    }))
    const result = await api.installAntigravity('desktop')
    if (!result.status.desktopInstalled) throw new Error('尚未确认 Antigravity 安装结果。')
    // 安装器自己处理设置。上层检查现状并保留 Google 登录，不要求它切换来源。
    const notice = await connect(op)
    if (notice) return notice
    if (result.configureError) {
      const warning = desktopNotice(result.configureError, '未能写入连接设置，打开时会重试。')
      return { ...warning, text: '应用已安装。' + warning.text }
    }
  }
}

export async function runDesktopAction(op: Operation): Promise<Notice | undefined> {
  const { device, action, id, session } = op
  if (!op.current()) return
  if (action === 'open' && device.installed && device.canOpen) return openDesktop(op)
  if (id === 'workbuddy') return
  const authenticated = Boolean(session.authenticated && session.account)
  if (action === 'connect') {
    if (authenticated && device.installed && device.canConnect) return connect(op)
    return
  }
  if (action !== 'install' && action !== 'update') return
  if (action === 'install' ? device.installed || !device.canInstall : !device.installed || !device.update || id === 'antigravity') return
  // 订阅可抵扣用量，不能从 session.account.quota 推断余额不足。安装器会核对余额与订阅。
  const gate = resolveInstallAccountGate({ authenticated, restoring: Boolean(session.restoring), walletEmpty: false })
  if (gate) return { text: installAccountGateNotice(gate), error: true }
  return installDesktop(op)
}
