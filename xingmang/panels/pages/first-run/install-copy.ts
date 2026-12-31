import type { FirstRunDiskSpace, FirstRunInstallState, InstallDownloadIssue } from '../../../core/first-run-contract'
import type { DesktopPlatform } from '../../app/types'
import type { IconName } from '../../ui/Icon'
import { describeProgress, installSpaceHint } from '../agents/agents-state'
import type { InstallDiskSpace, InstallFailure, InstallStage, InstallView, SendFailure } from './types'

export type InstallAction = 'install' | 'restart' | 'check-network' | 'show-steps' | 'topup' | 'sign-in'

export function installAccountAction(hint: 'sign-in' | 'topup', credited = false) {
  if (hint === 'sign-in') return { title: '请先登录', label: '去登录' }
  return credited
    ? { title: '余额已更新', label: '重试', detail: '现在可以继续了。' }
    : { title: '余额不足', label: '去充值' }
}

export interface InstallCopy {
  tone: 'plain' | 'waiting' | 'failed' | 'ready'
  icon: IconName | 'provider'
  title: string
  detail?: string
  spaceHint?: string
  downloadIssue?: InstallDownloadIssue
  actions: ReadonlyArray<{ id: InstallAction; label: string }>
}

/** 字跟“AI 智能体”那一页是同一份，同一次安装两边说法一样。 */
export function describeStage(stage: InstallStage): string {
  return describeProgress({ kind: 'running', step: stage, percent: null })
}

/** 拉丁字母开头的名字前面空一格，中文名字不空。 */
export function joinName(prefix: string, name: string): string {
  return `${prefix}${/^[A-Za-z]/.test(name) ? ' ' : ''}${name}`
}

export function appendToName(name: string, suffix: string): string {
  return `${name}${/[A-Za-z0-9]$/.test(name) ? ' ' : ''}${suffix}`
}

function authorizationName(platform: DesktopPlatform): string {
  return platform === 'windows' ? ' Windows 授权' : '系统授权'
}

interface FailureOptions {
  readonly platform: DesktopPlatform
  readonly downloadIssue?: InstallDownloadIssue
  readonly disk?: InstallDiskSpace
  readonly networkTimeout?: true
  /** 说不出类别时的那一句。 */
  readonly detail?: string
  /** 没做成的是更新时传“更新”。 */
  readonly verb?: '安装' | '更新'
}

export const downloadHelp: Readonly<Record<InstallDownloadIssue, { title: string; detail: string; steps: readonly string[] }>> = {
  'proxy-auth': {
    title: '代理需要认证', detail: '请先确认代理设置，或换用其他网络。',
    steps: ['打开电脑的网络设置，确认正在使用的代理。', '如果代理要求账号和密码，请联系网络管理员，或换用手机热点。', '网络恢复后，回到工具卡片重试。'],
  },
  'network-login': {
    title: '可能需要上网认证', detail: '下载时遇到了网页或跳转，请先在浏览器中确认。',
    steps: ['在浏览器中打开常用网站，查看是否需要上网认证。', '确认是所在网络的认证页后再登录，或换用手机热点。', '确认可以上网后，回到工具卡片重试。'],
  },
  'content-mismatch': {
    title: '下载内容不符', detail: '已停止安装，请换用可信网络后重试。',
    steps: ['请勿自行打开这次下载的文件。', '换用可信网络，再回到这里点「重试」。', '如果仍然提示内容不符，请联系客服。'],
  },
}

/** 首页和“AI 智能体”两页的失败说法都从这里出。 */
export function describeFailure(failure: InstallFailure, { platform, disk, networkTimeout, downloadIssue, detail = '请重试。', verb = '安装' }: FailureOptions): Omit<InstallCopy, 'tone' | 'icon'> {
  const authorization = authorizationName(platform)
  const retry = { id: 'install', label: '重试' } as const
  if (downloadIssue && (failure === 'network' || failure === 'damaged')) {
    const help = downloadHelp[downloadIssue]
    return {
      title: help.title, detail: help.detail, downloadIssue,
      actions: [retry, { id: 'check-network', label: '检测网络' }, { id: 'show-steps', label: '查看步骤' }],
    }
  }
  switch (failure) {
    case 'network':
      return {
        title: networkTimeout ? '网络连接超时' : '网络连接中断',
        detail: networkTimeout ? '请检查网络后重试。' : `恢复连接后可继续${verb}。`,
        actions: [retry, { id: 'check-network', label: '检测网络' }],
      }
    case 'blocked':
      return { title: '安装文件被安全软件拦截', detail: '请在安全软件中允许星芒 AI，然后重试。', actions: [retry, { id: 'show-steps', label: '查看步骤' }] }
    case 'file-busy':
      return { title: '安装文件被占用', detail: '请关闭正在使用它的程序后重试。', actions: [retry] }
    case 'file-access':
      return { title: '无法访问安装文件', detail: '请检查文件夹权限后重试。', actions: [retry] }
    case 'permission-check':
      return { title: '无法确认安装目录权限', detail: '请检查文件夹权限后重试。', actions: [retry] }
    case 'permission-timeout':
      return { title: '核对安装权限超时', detail: '请稍后重试。', actions: [retry] }
    case 'runtime-timeout':
      return { title: '检查运行环境超时', detail: '请稍后重试。', actions: [retry] }
    case 'disk':
      return {
        title: disk?.volume ? appendToName(disk.volume, '空间不足') : '磁盘空间不足',
        detail: disk ? `需要 ${disk.required}，剩余 ${disk.available}。` : '清理空间后重试。',
        actions: [retry],
      }
    case 'authorization':
      return { title: `未获得${authorization}`, detail: `需要授权后才能${verb}，请重新授权，并在弹出的窗口中${platform === 'windows' ? '选择“是”' : '确认'}。`, actions: [{ id: 'install', label: '重新授权' }] }
    case 'administrator':
      return {
        title: '需要管理员账号',
        detail: `请使用管理员账号登录${platform === 'windows' ? ' Windows ' : '电脑'}安装一次，再切换回此账号重试。公司电脑请联系 IT。`,
        actions: [retry],
      }
    case 'damaged':
      return { title: '安装文件不完整', detail: '已清理，请重试。', actions: [retry] }
    case 'unknown':
      return { title: `${verb}未完成`, detail, actions: [retry] }
  }
}

/** 对话里有一条还没发的话：重启以后它就没了，要先告诉客户。 */
export const restartWithMessageDetail = '重启后即可使用。待发送的内容会放回首页输入框，需要再次点击发送。'

export function describeSetupSend(configuration: 'retry' | 'recheck' | 'catalog', hasAddition = false): string {
  return `${configuration === 'retry' ? '配置' : '检测'}成功后自动发送${hasAddition ? '这条消息和补充要求' : '等待中的消息'}`
}

/** 首页底边那一条和对话里那张卡说的是同一件事，字从这一处出。 */
export function describeInstall(view: InstallView, name: string, platform: DesktopPlatform, targetId?: string): InstallCopy {
  const authorization = authorizationName(platform)
  switch (view.status) {
    case 'missing':
      return {
        tone: 'plain', icon: 'provider',
        title: view.interrupted ? appendToName(name, '上次没装完') : joinName('本机尚未安装', name),
        spaceHint: installSpaceHint(targetId),
        actions: [{ id: 'install', label: view.interrupted ? '继续安装' : '安装' }],
      }
    case 'queued':
      return { tone: 'plain', icon: 'provider', title: joinName('等待安装', name), detail: '前一项安装完成后自动开始。', actions: [] }
    case 'checking':
      return { tone: 'plain', icon: 'provider', title: joinName('正在检测', name), actions: [] }
    case 'installing':
      if (view.stage === 'cancelling' || view.stage === 'configure') return { tone: 'plain', icon: 'provider', title: name, actions: [] }
      return { tone: 'plain', icon: 'provider', title: joinName('正在安装', name), actions: [] }
    case 'needs-authorization':
      return {
        tone: 'waiting', icon: 'shield-check', title: appendToName(joinName('安装', name), `需要${authorization}`),
        detail: '要先装好运行环境。不安装时，仍可使用其他已安装的 AI。',
        spaceHint: installSpaceHint(targetId),
        actions: [{ id: 'install', label: '继续安装' }],
      }
    case 'authorizing':
      return { tone: 'waiting', icon: 'shield-check', title: `等待${authorization}`, detail: platform === 'windows' ? '请在弹出的窗口中选择“是”' : '请在弹出的窗口中确认', actions: [] }
    case 'restart':
      return { tone: 'waiting', icon: 'refresh-cw', title: '需要重启电脑', detail: '重启后即可使用。', actions: [{ id: 'restart', label: '立即重启' }] }
    case 'unreachable':
      return { tone: 'waiting', icon: 'refresh-cw', title: appendToName(name, '暂时无法连接'), detail: '请稍后重试。', actions: [{ id: 'install', label: '重试' }] }
    case 'failed':
      if (view.configuration) {
        return {
          tone: 'failed', icon: 'triangle-alert', title: appendToName(name, view.configuration === 'catalog' ? '模型列表未就绪' : '配置未完成'),
          detail: view.detail,
          actions: [{ id: 'install', label: view.configuration === 'retry' ? '重试配置' : '重新检测' }],
        }
      }
      if (view.actionHint) {
        const { title, label, detail = view.detail } = installAccountAction(view.actionHint, view.credited)
        return { tone: 'failed', icon: 'triangle-alert', title, detail, actions: [{ id: view.actionHint, label }] }
      }
      const copy = describeFailure(view.failure, { platform, disk: view.disk, detail: view.detail, networkTimeout: view.networkTimeout, downloadIssue: view.downloadIssue })
      return {
        tone: 'failed', icon: 'triangle-alert', ...copy,
        ...(view.onAgentsPage ? { actions: [{ id: 'install', label: '去安装' }, ...(copy.downloadIssue ? copy.actions.slice(1) : [])] } : {}),
      }
    case 'ready':
      return { tone: 'ready', icon: 'circle-check', title: appendToName(name, '已就绪'), detail: '可以开始对话。', actions: [] }
  }
}

export function describeSendFailure(failure: Exclude<SendFailure, 'balance'>): { title: string; detail: string } {
  switch (failure) {
    case 'network':
      return { title: '网络连接中断', detail: '恢复连接后可重新发送。' }
    case 'allowance':
      return { title: '对话密钥额度不足', detail: '请在设置中检查密钥的额度上限，或等额度恢复后再发送。' }
    case 'subscription':
      return { title: '订阅额度暂不可用', detail: '请检查订阅或调整扣费顺序，然后重新发送。' }
    case 'model-temporary':
      return { title: '当前模型暂时不可用', detail: '请换一个模型，或稍后重新发送。' }
    case 'model':
      return { title: '请选择模型', detail: '选择后可重新发送。' }
    case 'permission':
      return { title: '请选择权限', detail: '选择后可重新发送。' }
    case 'skill':
      return { title: '没有找到所选的技能', detail: '消息没有发送，请撤回后重新选择技能。' }
    case 'configuration':
      return { title: '工具配置未完成', detail: '内容已保留。点击“重新发送”会先重新配置，成功后再发送。' }
    case 'service':
      return { title: '服务暂时不可用', detail: '内容已保留，可稍后重新发送。' }
    case 'unconfirmed':
      return { title: '未能确认是否已发送', detail: '消息可能已经发出，请先核对对话。' }
  }
}

/** 装得越多，出来的小鸟越多。百分比每一步都从头算，所以按走到哪一步出，不然会越装越少。 */
export function countBirds(view: InstallView): number {
  if (view.status === 'ready') return 4
  if (view.status === 'installing') return { runtime: 1, cancelling: 1, download: 2, 'official-download': 2, install: 3, configure: 4 }[view.stage]
  if (view.status === 'failed') return countByPercent(view.percent ?? 0)
  if (view.status === 'missing' || view.status === 'restart' || view.status === 'unreachable') return 0
  return view.status === 'authorizing' ? 3 : 1
}

function countByPercent(percent: number): number {
  return 1 + [25, 50, 75].filter((step) => percent >= step).length
}

/** 主程序说的原因换成画面那几类。 */
export const installFailures: Readonly<Record<NonNullable<FirstRunInstallState['failureKind']>, InstallFailure>> = {
  network: 'network',
  'antivirus-or-permission': 'blocked',
  'file-busy': 'file-busy',
  'file-access': 'file-access',
  'permission-check': 'permission-check',
  'permission-timeout': 'permission-timeout',
  'runtime-timeout': 'runtime-timeout',
  'disk-space': 'disk',
  'elevation-declined': 'authorization',
  'integrity-or-trust': 'damaged',
  unknown: 'unknown',
}

/** 往多了说会让客户腾少了空间，所以“需要”往上进，“剩余”往下舍。 */
export function formatGigabytes(bytes: number, round: 'up' | 'down'): string {
  const tenths = bytes / 1024 ** 3 * 10
  return `${((round === 'up' ? Math.ceil(tenths) : Math.floor(tenths)) / 10).toFixed(1)} GB`
}

export function toInstallDisk({ volumeLabel, requiredBytes, availableBytes }: FirstRunDiskSpace): InstallDiskSpace {
  return { volume: volumeLabel, required: formatGigabytes(requiredBytes, 'up'), available: formatGigabytes(availableBytes, 'down') }
}

function readPercent(state: FirstRunInstallState): number | null {
  const percent = state.progressPercent
  return typeof percent === 'number' && Number.isFinite(percent) ? Math.round(Math.min(100, Math.max(0, percent))) : null
}

function retryOnAgentsPage({ retryPage, failureKind }: FirstRunInstallState): boolean {
  // 首页按这个标记同时决定按钮文字和点击去向。提示直接重试的两种失败不用回原卡片。
  const failure = installFailures[failureKind ?? 'unknown']
  return retryPage === 'agents' && failure !== 'unknown' && failure !== 'damaged'
}

/**
 * 主程序给的安装状态换成画面要的样子。`showInstallAction` 是客户自己选过、又卸载了的那一家：
 * 不自动装回来，只给一个按钮。没有要说的就返回 undefined。
 */
export function readInstallView(state: FirstRunInstallState, showInstallAction: boolean): InstallView | undefined {
  const percent = readPercent(state)
  switch (state.phase) {
    case 'idle':
      if (showInstallAction) return { status: 'missing', ...(state.interrupted ? { interrupted: true } : {}) }
      return state.retryable ? { status: 'unreachable' } : undefined
    case 'checking':
      return state.step ? { status: 'installing', stage: state.step, percent } : { status: 'checking' }
    case 'queued':
      return { status: 'queued' }
    case 'waiting-elevation':
      return { status: state.requiresElevationConfirmation ? 'needs-authorization' : 'authorizing' }
    case 'installing-runtime':
      return { status: 'installing', stage: state.step === 'cancelling' ? 'cancelling' : 'runtime', percent }
    case 'installing-tool':
      return { status: 'installing', stage: state.step ?? 'download', percent }
    case 'verifying':
      return { status: 'installing', stage: state.step ?? 'configure', percent }
    case 'needs-restart':
      return { status: 'restart' }
    case 'failed':
      if (state.actionHint === 'configure-tool') {
        return {
          status: 'failed', failure: 'unknown', percent,
          configuration: state.catalogUnavailable ? 'catalog' : state.retryable ? 'retry' : 'recheck',
          detail: state.customerMessage,
          ...(state.problemCode ? { problemCode: state.problemCode } : {}),
        }
      }
      return {
        status: 'failed',
        ...(state.actionHint === 'sign-in' || state.actionHint === 'topup' ? { actionHint: state.actionHint } : {}),
        // 重新授权也没用的，是这个电脑账号自己没有管理员权限。
        failure: state.failureKind === 'elevation-declined' && !state.retryable ? 'administrator' : installFailures[state.failureKind ?? 'unknown'],
        ...(state.failureKind === 'network' && state.networkTimeout ? { networkTimeout: true } : {}),
        ...(state.downloadIssue ? { downloadIssue: state.downloadIssue } : {}),
        percent,
        ...(state.problemCode ? { problemCode: state.problemCode } : {}),
        ...((state.failureKind ?? 'unknown') === 'unknown' && state.customerMessage ? { detail: state.customerMessage.replace(/^安装未完成，/, '') } : {}),
        ...(state.diskSpace ? { disk: toInstallDisk(state.diskSpace) } : {}),
        ...(retryOnAgentsPage(state) ? { onAgentsPage: true } : {}),
      }
    case 'ready':
      return { status: 'ready' }
  }
}
