import type { AccessDomainService } from '../../../../core/access-contract'
import type { AvatarDomainService } from '../../../../core/avatar-contract'
import type { CloseWindowDomainService } from '../../../../core/close-window-contract'
import type { DeviceDataDomainService } from '../../../../core/device-data-contract'
import type { SettingsDomainService } from '../../../../core/settings-contract'
import type { UpdatesDomainService } from '../../../../core/updates-contract'
import type { UiDomainApi } from '../../bridge'

// 单独一个文件：主进程的对账用例（electron/ui-bridge/ui-bridge.test.ts）也要看到这几个，它不认界面组件。
declare module '../../bridge' {
  interface UiDomainApis {
    readonly access: UiDomainApi<AccessDomainService>
    readonly avatars: UiDomainApi<AvatarDomainService>
    readonly closeWindow: UiDomainApi<CloseWindowDomainService>
    readonly deviceData: UiDomainApi<DeviceDataDomainService>
    readonly settings: UiDomainApi<SettingsDomainService>
    readonly updates: UiDomainApi<UpdatesDomainService>
  }
}
