import type { DesktopControlService } from '../../../core/desktop-control-contract'
import type { UiDomainApi } from '../bridge'

// 单独一个文件：主进程的对账用例（electron/ui-bridge/ui-bridge.test.ts）也要看到它，它不认界面组件。
declare module '../bridge' {
  interface UiDomainApis { readonly desktopControl: UiDomainApi<DesktopControlService> }
}
