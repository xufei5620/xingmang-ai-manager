import type { DesktopBlockedAppKind } from '../ui-bridge/core/desktop-control-contract'
import { classifyBlockedProgram, type BlockedProgram, type BlockedProgramGroup, type OwnProgram } from './blocked-programs'
import { buildProgramIdentity, type ProgramIdentity } from './program-identity'
import type { AgentFailureCode, AgentObservation, AgentTarget, AgentWindow, AgentWindowOwner } from './protocol'
import { classifyWebAddress, findSensitiveScreenText } from './sensitive-screens'

/**
 * 每一个动作之前都从头核一遍：还是不是客户允许的那个窗口、有没有碰到禁止的东西、
 * 要点的位置上面是不是它。助手动手之前自己照同样的规矩再核一次，两边都过了才动。
 */

export interface TargetRules {
  readonly platform: 'win32' | 'darwin'
  readonly own: OwnProgram
  /**
   * 许不许操作网页，见 settings.ts。不许的时候只要读到网址就停：名单里没有的浏览器、套着网页的软件都靠这一条拦。
   * 许了以后网址读不出来照样不动。
   */
  readonly browsers: boolean
}

export type TargetAction =
  /** 看：读控件、截图。 */
  | { readonly type: 'look' }
  /** 点、滚：`pointed` 是有没有指定位置，指定了就要知道那个位置上面是谁。 */
  | { readonly type: 'input', readonly pointed: boolean }

export type TargetVerdict =
  | { readonly ok: true }
  | { readonly ok: false, readonly code: AgentFailureCode, readonly blocked?: DesktopBlockedAppKind, readonly group?: BlockedProgramGroup }

function findBlockedProgram(window: AgentWindow, rules: TargetRules): BlockedProgram | null {
  const found = classifyBlockedProgram({ ...window, platform: rules.platform }, rules.own)
  return found?.group === 'browser' && rules.browsers ? null : found
}

function isBrowser(window: AgentWindow, rules: TargetRules): boolean {
  return classifyBlockedProgram({ ...window, platform: rules.platform }, rules.own)?.group === 'browser'
}

function identityOf(window: AgentWindow, platform: TargetRules['platform']): ProgramIdentity | null {
  return buildProgramIdentity({ ...window, platform })
}

export interface OperableWindow {
  readonly identity: ProgramIdentity
  readonly target: AgentTarget
}

/** 认出这个窗口是哪个软件的。有管理员权限的、认不出来的给 null。 */
export function identifyWindow(window: AgentWindow, platform: TargetRules['platform']): OperableWindow | null {
  // 有管理员权限的窗口，普通权限的程序本来就动不了它；读不出来的也不碰。
  const identity = window.elevated === false ? identityOf(window, platform) : null
  if (!identity) return null
  return {
    identity,
    target: {
      windowId: window.windowId, processId: window.processId, processStartedAt: window.processStartedAt,
      program: identity.program, signer: identity.signer, digest: identity.digest,
    },
  }
}

/** 能不能拿来问客户。只看软件本身，不看它现在开着哪一页。 */
export function inspectOperableWindow(window: AgentWindow, rules: TargetRules): OperableWindow | { readonly blocked: DesktopBlockedAppKind, readonly group: BlockedProgramGroup } | null {
  const found = findBlockedProgram(window, rules)
  return found ? { blocked: found.kind, group: found.group } : identifyWindow(window, rules.platform)
}

function sameOwner(owner: AgentWindowOwner | null, target: AgentTarget): boolean {
  return owner?.windowId === target.windowId && owner.processId === target.processId
}

function refuse(code: AgentFailureCode, blocked?: DesktopBlockedAppKind, group?: BlockedProgramGroup): TargetVerdict {
  return { ok: false, code, ...(blocked ? { blocked } : {}), ...(group ? { group } : {}) }
}

export function checkTarget(target: AgentTarget, seen: AgentObservation, action: TargetAction, rules: TargetRules): TargetVerdict {
  // 锁屏、管理员确认框出来时屏幕上是系统的画面，最先看。说不准也当成是。
  if (seen.session !== 'unlocked') return refuse('blocked_session', 'system')
  const { window, popup } = seen
  if (window.windowId !== target.windowId || window.processId !== target.processId) return refuse('target_gone')
  if (window.processStartedAt !== target.processStartedAt) return refuse('target_changed')
  // 弹出来的小窗口也照样核：登录框、宏编辑器、付款确认都是这么弹出来的。
  for (const shown of popup ? [window, popup] : [window]) {
    const program = findBlockedProgram(shown, rules)
    if (program) return refuse('blocked_app', program.kind, program.group)
    const title = findSensitiveScreenText(shown.title)
    if (title) return refuse('blocked_title', title)
  }
  if (popup && popup.processId !== target.processId) return refuse('target_covered')
  if (window.elevated !== false || (popup && popup.elevated !== false)) return refuse('blocked_elevated', 'system')
  const identity = identityOf(window, rules.platform)
  if (!identity || identity.program !== target.program || identity.signer !== target.signer || identity.digest !== target.digest) return refuse('target_changed')
  if (seen.webAddress !== null || isBrowser(window, rules)) {
    const page = classifyWebAddress(seen.webAddress ?? '')
    // 地址读不出来的归在“系统”里，但反正网页都不让动时，跟客户说的是“里面是网页”。
    if (page && (rules.browsers || page !== 'system')) return refuse('blocked_title', page)
    if (!rules.browsers) return refuse('blocked_app', 'system', 'browser')
  }
  if (seen.passwordVisible !== false) return refuse('blocked_password', 'sign-in')
  if (seen.fileDialog) return refuse('file_dialog')
  if (seen.minimized || !sameOwner(seen.foreground, target)) return refuse('target_not_foreground')
  // 操作条盖在最上面，AI 点到它就等于替客户点“提交”，所以位置上面是谁必须对得上。
  if (action.type === 'input' && action.pointed && !sameOwner(seen.owner, target)) return refuse(seen.owner ? 'target_covered' : 'outside_window')
  return { ok: true }
}
