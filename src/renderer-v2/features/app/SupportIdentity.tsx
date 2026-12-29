import type { AccountSessionState } from '../../../../electron/ipc-contract'
import { createBundleRedactor, ReportPrivacyError } from '../../../../electron/diagnostic-bundle/redactor'
import { redactReportText as redactDisplayText } from '../../business-common'
import { calendarDaysBefore, formatClockTime } from '../../calendar-time'
import { Button } from '../../ui'
import type { WindowOs } from './window-os'

const osLabels: Record<WindowOs, string> = { win: 'Windows', mac: 'macOS', linux: 'Linux' }
const supportGuard = createBundleRedactor({ userHome: '', codexHome: '', identityNames: [], secrets: [] })

function redactReportText(text: string): string {
  const safe = supportGuard.text(redactDisplayText(text))
  return supportGuard.isClean(safe) ? safe : '[REDACTED]'
}

export interface SupportIdentityInput {
  signedIn: boolean
  account: Pick<NonNullable<AccountSessionState['account']>, 'userId' | 'username'> | null | undefined
  version: string | undefined
  os: WindowOs
  /** 只有 Linux 用：发行版和芯片（「Ubuntu 24.04.1 LTS · 64 位」）。光写 Linux 客服还得再问一轮。 */
  systemDetail?: string | undefined
}

/** 只检查即将写入的完整客服文本。检查没过时，保留用户剪贴板原来的内容。 */
export async function copySupportText(text: string, current?: () => boolean): Promise<void> {
  if (!canCopySupportText(text)) throw new ReportPrivacyError()
  // Only the main process knows the current machine and configured values.
  // A missing acknowledgement or a change of owner must not allow a write.
  if (typeof window !== 'undefined') {
    let checked = false
    try {
      const result = await window.xingmang?.copyFeedbackReport({ verifySupportText: text })
      checked = result?.supportTextChecked === true
    } catch {
      // A bridge failure must take the private path, never the manual-copy fallback.
    }
    if (!checked) throw new ReportPrivacyError()
  }
  if (current && !current()) throw new ReportPrivacyError()
  await navigator.clipboard.writeText(text)
}

function canCopySupportText(text: string): boolean {
  return !!text.trim() && !/^\[REDACTED\]$/m.test(text) && supportGuard.text(text) === text && supportGuard.isClean(text)
}

export function supportCopyFailure(error: unknown, text: string) {
  return error instanceof ReportPrivacyError
    ? { state: 'withheld' as const, text: '内容未通过隐私检查，已停止复制。' }
    : { state: 'failed' as const, text }
}

/** 「复制给客服」里 Linux 后面括号那一段，和检查页「操作系统」一项同一套叫法。 */
export function linuxSystemDetail(systemLabel: string | undefined, architecture: string | undefined): string | undefined {
  const chip = architecture === 'arm64' ? 'ARM 芯片' : architecture === 'x64' ? '64 位' : architecture
  const detail = [systemLabel, chip].filter(Boolean).join(' · ')
  return detail || undefined
}

function supportSystemLabel(input: SupportIdentityInput): string {
  return input.os === 'linux' && input.systemDetail ? `Linux（${redactReportText(input.systemDetail)}）` : osLabels[input.os]
}

/**
 * 客服每次都要先问一轮「账号是什么、用的哪一版、Windows 还是 Mac」，小白常答不上
 * 版本号。这一行让用户原样复制发过去。只写账号名、账号 ID、版本和系统：不写邮箱，
 * 也不写站点名（界面以「当前账号」为主语）。历史账号那边拿不到可靠的数字 ID 时
 * 只写账号名，不拿 0 或 NaN 冒充。
 */
export function buildSupportIdentityLine(input: SupportIdentityInput): string {
  const app = input.version ? `星芒AI管理工具 ${redactReportText(input.version)}` : '星芒AI管理工具'
  return redactReportText([supportAccountLabel(input), app, supportSystemLabel(input)].join(' · '))
}

function supportAccountLabel(input: SupportIdentityInput): string {
  const username = input.signedIn ? input.account?.username.trim() : undefined
  // 有的历史账号拿邮箱当账号名，已掩码的邮箱也不能把域名带进身份行。
  const name = username && /[@＠]/.test(username) ? '[REDACTED_EMAIL]' : redactReportText(username ?? '')
  const id = input.signedIn ? input.account?.userId : undefined
  return !name ? '未登录'
    : typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? `账号 ${name}（ID ${id}）` : `账号 ${name}`
}

/**
 * 一次失败里客服要的几样东西。`reason` 是错误框认出来的那句（认不出时为空），
 * `detail` 是被兜底句换掉的原话（见 business-common 的 operationFailureFrom）。
 */
export interface SupportFailure {
  at: Date
  /** 用户点的是哪件事（「打开 Codex 桌面端」）；确认框之类没有名字的操作缺省。 */
  action?: string | undefined
  message: string
  reason?: string | undefined
  detail?: string | undefined
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function supportTime(at: Date): string {
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/**
 * 「复制给客服」一次带走的内容：你是谁、哪一版、什么系统、什么时候、做了什么、为什么
 * 没成。以前这几样分在帮助框、错误框和反馈页三处，客户只能截图。
 *
 * 原话可能是一段嵌套 JSON，加上「原话」等标签后检查器就不能逐层解析了。
 * 所以每一项先单独脱敏，拼成整段后再检查一次（I13）。
 */
export function buildSupportBundle(input: SupportIdentityInput, failure: SupportFailure): string {
  const lines = [
    '星芒AI管理工具 · 给客服的信息',
    supportAccountLabel(input),
    `版本 ${redactReportText(input.version ?? '未知')} · ${supportSystemLabel(input)}`,
    `时间 ${supportTime(failure.at)}`,
  ]
  if (failure.action) lines.push(`做什么：${redactReportText(failure.action)}`)
  const outcome = supportOutcome(failure)
  if (outcome) lines.push(`结果：${redactReportText(outcome)}`)
  const reason = supportReason(failure)
  if (reason) lines.push(`原因：${redactReportText(reason)}`)
  if (failure.detail) lines.push(`原话：${redactReportText(failure.detail)}`)
  return redactReportText(lines.join('\n'))
}

/** 上屏那句只是「{动作}没有完成」时不再重复一遍；主进程写好的中文整句才算结果。 */
function supportOutcome(failure: SupportFailure): string | undefined {
  return failure.action && failure.message === `${failure.action}没有完成` ? undefined : failure.message
}

function supportReason(failure: SupportFailure): string | undefined {
  return failure.reason ?? (failure.detail ? '未能识别问题类型，原始信息如下' : undefined)
}

/**
 * 帮助框身份行下面那一行：「最近一次出错：14:37 打开 Codex 桌面端：……」。不是今天出的错带上哪天：
 * 「最近一次出错：昨天 14:37 ……」，免得客户把昨天那次当成刚才的（D60）。
 */
export function buildLastFailureLine(failure: SupportFailure, now = Date.now()): string {
  const days = calendarDaysBefore(failure.at.getTime(), now)
  const earlier = days !== null && days > 0 ? formatClockTime(failure.at.getTime(), now) : null
  const time = earlier ?? `${pad(failure.at.getHours())}:${pad(failure.at.getMinutes())}`
  const what = redactReportText(failure.action ?? failure.message)
  const why = failure.reason ?? (failure.action ? supportOutcome(failure) : undefined) ?? failure.detail
  return redactReportText(why ? `最近一次出错：${time} ${what}：${redactReportText(why)}` : `最近一次出错：${time} ${what}`)
}

/**
 * testIdPrefix：反馈与客服页的「联系客服」卡上也有这一行，帮助与客服弹窗叠在那一页上面时两份同时在，
 * 测试按前缀分开认。缺省 = 帮助弹窗那一份（support）。
 */
export function SupportIdentity({ line, lastFailure, onCopy, testIdPrefix = 'support' }: { line: string; lastFailure?: string | undefined; onCopy: () => void; testIdPrefix?: string }) {
  const canCopy = canCopySupportText(lastFailure ? `${line}\n${lastFailure}` : line)
  return <div className="v2-support-identity" data-testid={`${testIdPrefix}-identity`}>
    <p>联系客服时请一并提供：</p>
    <div><code data-testid={`${testIdPrefix}-identity-line`}>{line}</code><Button size="sm" disabled={!canCopy} onClick={canCopy ? onCopy : undefined}>复制</Button></div>
    {lastFailure && <p data-testid={`${testIdPrefix}-last-failure`}>{lastFailure}</p>}
  </div>
}
