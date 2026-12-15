import type { AccountSourceTarget, ExternalClientSourceSwitchResult, ExternalClientStatus, ProviderConfigSummary } from '../../../../electron/ipc-contract'
import { Button, Dialog } from '../../ui'
import { spacedName } from './model'

type CcSwitchMark = Pick<ProviderConfigSummary, 'ccSwitchLeftover'> | undefined

/**
 * CC Switch 用「转发」方式接管的那份（ccSwitchLeftover 为 proxy）：它退出时会把自己选的那家写回去，
 * 先恢复、再请客户退出它，恢复就白做了（读 CC Switch 4.0.54 源码得出，没在真机上演过）。
 * 所以点「一键恢复」先弹框请客户退出 CC Switch，客户点「继续恢复」才动手（yoyo 2026-12-13「先退再恢复」）。
 */
export function needsCcSwitchExitFirst(config: CcSwitchMark): boolean {
  return config?.ccSwitchLeftover === 'proxy'
}

/**
 * 普通方式（ccSwitchLeftover 为 provider）恢复完再提醒一句：CC Switch 只在客户切换时才写，
 * 不会自己改回来，但客户在它里面再点一次就又改掉了。刚照着上面那个框退出过 CC Switch 的不再提醒。
 */
export function remindsAfterCcSwitchRestore(config: CcSwitchMark, afterCcSwitchExit: boolean): boolean {
  return !afterCcSwitchExit && config?.ccSwitchLeftover === 'provider'
}

/**
 * Claude Desktop 正在用 CC Switch 加的那份（主进程只认它固定的编号，ccSwitchProfile）时点「一键恢复」：恢复成了也弹
 * 同一个「已恢复为当前账号」框（0.2.27 复查 L3）。客户在 CC Switch 里再点一次就又被接管，跟命令行工具一样要提醒。
 * 没有「请先退出 CC Switch」那一问：CC Switch 退出时写回的那一套不含 Claude Desktop（读 CC Switch 4.0.54 源码，#2366）。
 * 星芒那份用不上了、要客户在配置框里重新保存一次的（reconnect）这一回还没恢复，不弹。
 */
export function remindsAfterExternalCcSwitchRestore(status: Pick<ExternalClientStatus, 'ccSwitchProfile'> | undefined, target: AccountSourceTarget, outcome: ExternalClientSourceSwitchResult['outcome'] | undefined): boolean {
  return target === 'account' && status?.ccSwitchProfile === true && outcome === 'switched'
}

export function ccSwitchExitFirstText(name: string): string {
  return `${spacedName(name)}目前通过 CC Switch 转发。CC Switch 退出时会再次修改设置，请先完全退出 CC Switch（包括托盘图标），再点击「继续恢复」。`
}

export function CcSwitchExitFirstDialog({ name, onCancel, onContinue }: { name: string; onCancel: () => void; onContinue: () => void }) {
  return <Dialog open title="请先退出 CC Switch" onClose={onCancel} width={480} testId="cc-switch-exit-first"
    footer={<>
      <Button onClick={onCancel} testId="cc-switch-exit-first-cancel">取消</Button>
      <Button variant="primary" onClick={onContinue} testId="cc-switch-exit-first-continue">继续恢复</Button>
    </>}>
    <p>{ccSwitchExitFirstText(name)}</p>
  </Dialog>
}

export function CcSwitchRestoredDialog({ onClose }: { onClose: () => void }) {
  return <Dialog open title="已恢复为当前账号" onClose={onClose} width={480} testId="cc-switch-reminder"
    footer={<Button variant="primary" onClick={onClose}>知道了</Button>}>
    <p>之后如在 CC Switch 中再次切换，设置会再次被修改。如不再使用 CC Switch，建议将其退出。</p>
  </Dialog>
}
