import type { DESKTOP_CONTROL_NOTICE, DesktopApp, DesktopBlockedAppKind, DesktopControlActivity, DesktopControlSettings, DesktopControlState } from '../../../core/desktop-control-contract'
import type { BlockedAppKind, OperatedApp } from '../../pages/desktop-control/types'
import type { DesktopControlState as PageState } from '../../pages/settings/DesktopControlPage'

/** 接口里的说法和画面上的说法不全一样，都在这里换。 */

/** 界面只能引接口的类型，所以这句再写一遍；跟接口里那句差一个字就编译不过。 */
export const desktopControlNotice: typeof DESKTOP_CONTROL_NOTICE = '操作时看到的窗口内容会发给正在对话的 AI。Claude、Codex 会在这台电脑上保存对话记录，里面有窗口的截图。'

const blockedKinds: Readonly<Record<DesktopBlockedAppKind, BlockedAppKind>> = { payment: 'payment', 'sign-in': 'password', system: 'system' }

export function toBlockedKind(kind: DesktopBlockedAppKind): BlockedAppKind {
  return blockedKinds[kind]
}

export function toOperatedApp({ id, name, iconUrl }: DesktopApp): OperatedApp {
  return { id, name, ...(iconUrl ? { iconUrl } : {}) }
}

/** 设置页画得出来的那几种。用不了的没有这一页，只写原因。 */
export function toPageState(state: DesktopControlState): PageState | { readonly status: 'unavailable', readonly message: string } {
  return state
}

/** 输入框那一排里“电脑操控”的样子。没开就引客户去设置，开了才能在这条对话里选。 */
export function toComposerState(settings: DesktopControlSettings | null, chosen: boolean): 'off' | 'ready' | 'on' {
  if (settings?.state.status !== 'on') return 'off'
  return chosen ? 'on' : 'ready'
}

export type DesktopRequest = Extract<DesktopControlActivity, { readonly kind: 'request' }>

/** 等着客户回答的那一次，放在输入框的位置。过了时间的不再给点，主进程那边也不认了。 */
export function pendingRequest(activity: DesktopControlActivity | undefined, now: number): DesktopRequest | null {
  return activity?.kind === 'request' && Date.parse(activity.expiresAt) > now ? activity : null
}
