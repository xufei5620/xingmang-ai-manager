import { createDesktopControl, type DesktopControl, type DesktopControlOptions } from '../../desktop-control/create-desktop-control'
import type { RemoteFeatureId } from '../../remote-features'
import type { DesktopControlService } from '../../ui-bridge/core/desktop-control-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

const remoteFeature: RemoteFeatureId = 'computer-use'

/** Mac 上用 root 跑的也算带着管理员权限。 */
function runsElevated({ platform, hostOptions }: UiDomainEnvironment): boolean {
  return platform === 'win32' ? hostOptions.windowsProcessElevated === true : process.getuid?.() === 0
}

/**
 * Linux 上也建：设置页要能写明为什么用不了。
 *
 * `create` 只给用例换。对话服务要的 `openChatAccess` 从 `onReady` 交出去，它那边怎么接见 docs/1.0/20 第 9 节。
 */
export function createDesktopControlRuntime(
  environment: UiDomainEnvironment,
  { create = createDesktopControl, onReady }: { readonly create?: (options: DesktopControlOptions) => DesktopControl, onReady?(control: Pick<DesktopControl, 'openChatAccess' | 'isOn'>): void } = {},
): UiDomainRuntime<DesktopControlService> {
  const { hostOptions, runtimeLog } = environment
  const { updaterService, remoteFeatures } = hostOptions
  let disposed = false

  const control = create({
    platform: environment.platform,
    userDataDirectory: environment.userDataDirectory,
    version: environment.launch.currentVersion,
    elevated: runsElevated(environment),
    remote: {
      isOff: () => updaterService.getState().featuresOff?.includes(remoteFeature) === true,
      async settled() {
        try {
          await remoteFeatures?.assertOn(remoteFeature, remoteFeature)
        } catch {
          // 这里只等状态文件第一次读完，关没关看上面那一句。
        }
      },
      subscribe: (listener) => updaterService.subscribe(() => listener()),
    },
    captureAccount: environment.captureAccount,
    mainWindow: environment.mainWindow,
    log: (level, event, message, detail) => runtimeLog.log(level, 'main', event, message, detail === undefined ? undefined : { detail }),
  })
  onReady?.(control)
  // 开机恢复登录还没做完时，这时的“没登录”不算数。
  void environment.accountSessionReady.then(() => (disposed ? undefined : control.refresh()))

  return {
    service: control.service,
    quiesce: control.quiesce,
    accountChanged: control.accountChanged,
    transitionSettled: control.transitionSettled,
    // 界面进程没了就没人看着了。
    rendererReleased: control.quiesce,
    prepareToQuit: control.quiesce,
    activeWork: control.activeWork,
    dispose() {
      disposed = true
      control.dispose()
    },
  }
}
