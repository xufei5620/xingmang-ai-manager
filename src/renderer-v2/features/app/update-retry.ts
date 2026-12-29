import type { UpdateFailedStep, UpdateSnapshot } from '../../../../electron/ipc-contract'
import { isUpdateBelowRequiredVersion } from '../../../../electron/versions'
import { updateFailureLabel } from '../../registry/business'

/**
 * 更新失败后「再来一次」只有一套走法，版本更新卡的失败提示和首页右上的气泡都调这里，
 * 免得两处各写一遍、日后改了一处漏另一处。
 *
 * - 检查失败：重新检查。
 * - 下载失败（含说不清是哪一步的旧快照）：先重新检查再下。安装包被校验拒掉后更新器
 *   停在 error，直接 downloadUpdate 会被主进程顶回来，得先查出可下的东西。
 * - 安装失败：包已经下好并校验过，不必再下，回到「重启并安装」那个确认框，由客户
 *   保存好手头的东西再点。这一步不在这里直接装：重启会关掉他正开着的窗口。
 */
export interface UpdateRetryActions {
  check: () => void
  redownload: () => void
  confirmInstall: () => void
}

export function retryFailedUpdateStep(step: UpdateFailedStep | null | undefined, actions: UpdateRetryActions): void {
  if (step === 'check') { actions.check(); return }
  if (step === 'install') { actions.confirmInstall(); return }
  actions.redownload()
}

interface UpdateRetryApi {
  checkForUpdates: () => Promise<UpdateSnapshot>
  downloadUpdate: () => Promise<UpdateSnapshot>
}

export async function redownloadUpdate(api: UpdateRetryApi, previous: UpdateSnapshot | null): Promise<UpdateSnapshot> {
  const checked = await api.checkForUpdates()
  if (checked.phase !== 'available' || isUpdateBelowRequiredVersion(checked) || checked.needsDownloadConfirmation) return checked
  // “重新下载”只同意刚才失败的那一版。换版后即使开着自动下载，气泡也要给出手动确认入口。
  if (!checked.availableVersion || checked.availableVersion !== previous?.availableVersion) {
    return { ...checked, needsDownloadConfirmation: true }
  }
  return api.downloadUpdate()
}

/**
 * 同一个包装多少遍都一样、「重新安装」是死路的两种，版本更新卡和首页气泡都改给「打开下载页」，
 * 让客户手动装一次。按错误代码判断而不看 failedStep，哪一步报上来的都一样处理。两个代码都跟主进程
 * updater.ts 的字面量一致：
 * - Mac 校验新版本签名没通过（updateSignatureRejectedCode）。
 * - Windows 上 PowerShell 不让安装脚本运行，授权窗口根本不弹（updateHandoffBlockedCode）：开了应用管控的
 *   公司电脑，受限语言模式或组策略只许运行签了名的脚本。
 */
const manualReinstallCodes: readonly string[] = ['UPDATE_SIGNATURE_REJECTED', 'UPDATE_HANDOFF_BLOCKED']

export function updateNeedsManualReinstall(update: Pick<UpdateSnapshot, 'error'> | null | undefined): boolean {
  const code = update?.error?.code
  return code !== undefined && manualReinstallCodes.includes(code)
}

/**
 * 交接锁定时隐藏失败重试按钮（含手动重装兜底与低于最低版本但正交接的旧包）。
 * 版本更新卡和首页气泡共用此判断，避免在不能换包的窗口出现无效按钮。
 */
export function updateHidesRetryAction(
  update: Pick<UpdateSnapshot, 'phase' | 'error' | 'availableVersion' | 'rollback' | 'requiredVersion' | 'installHandoffLocked'> | null | undefined,
  manualReinstall = updateNeedsManualReinstall(update),
): boolean {
  return manualReinstall
    || (Boolean(update && isUpdateBelowRequiredVersion(update))
      && update?.phase === 'downloaded'
      && Boolean(update.installHandoffLocked))
}

/**
 * 失败提示中的主重试按钮文案：低于最低版本时非 check 失败一律显示「检查更新」，
 * 避免引导用户去安装或重下不合格的旧包。
 */
export function updateRetryButtonLabel(
  update: Pick<UpdateSnapshot, 'phase' | 'availableVersion' | 'rollback' | 'requiredVersion' | 'failedStep'> | null | undefined,
): string {
  if (Boolean(update && isUpdateBelowRequiredVersion(update)) && update?.failedStep !== 'check') {
    return '检查更新'
  }
  return updateFailureLabel(update?.failedStep).retry
}

/**
 * 版本更新卡和首页气泡要不要给「打开下载页」。除了上面那种，还有下载停住（主进程 updater.ts 的
 * downloadFailure，两边字面量要一致）：主进程已经自动换直连重下过一次还是停住，或者停住的那次
 * 一直收不了尾。有的公司网关、带下载查毒的代理会先把整个安装包扣住查完才放行，这种网络里再点
 * 「重新下载」多半还是一样，得让客户去下载页用浏览器下安装包。「重新下载」照留：换个网络、
 * 过一会儿再点也可能就好了。
 *
 * 检查挂住同理（主进程 updater.ts 的 reportCheckFailure，45 秒没动静被看门狗掐断）：连更新
 * 清单都拿不回来的网络，再点「重试」多半一样，给一条去下载页的退路，「重试」照留。
 */
export function updateOffersDownloadPage(update: Pick<UpdateSnapshot, 'error'> | null | undefined): boolean {
  const code = update?.error?.code
  return updateNeedsManualReinstall(update) || code === 'UPDATE_DOWNLOAD_STALLED' || code === 'UPDATE_CHECK_STALLED'
}

/**
 * 首页右上角的更新提示该不该为这次失败弹出来。开机和每 3 小时自己跑的那次检查没查成
 * （主进程在 error 上标了 automatic），客户什么都没点：断网时顶上已经挂着断网横幅，网络
 * 抖一下也不该凭空冒出一条红色「失败」。版本更新卡照常显示这次失败和「重试」，客户要看随时能看；
 * 客户自己点「检查更新」没查成的照旧弹。下载、安装失败不受影响。
 */
export function updateFailureBubbleQuiet(update: Pick<UpdateSnapshot, 'error'> | null | undefined): boolean {
  return update?.error?.automatic === true
}

/**
 * 开机那次检查超过时限只是放开了启动界面，真正的请求还在后台跑，算不上「失败」，
 * 气泡用提醒色，不用报错的红色。
 */
export function updateFailureTone(update: Pick<UpdateSnapshot, 'error'>): 'bad' | 'warn' {
  return update.error?.code === 'STARTUP_UPDATE_TIMEOUT' ? 'warn' : 'bad'
}
