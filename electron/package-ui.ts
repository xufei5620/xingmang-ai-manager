export type PackageUi = 'classic' | '1.0'

export interface PackageUiMetadata {
  readonly xingmangUi?: unknown
  readonly xingmangLocalBuild?: unknown
  readonly xingmangTestingBuild?: unknown
}

export interface ActiveUiModeInput {
  readonly isPackaged: boolean
  readonly metadata: PackageUiMetadata
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly trialPreference?: PackageUi | null
}

export interface ActiveUiModeResolution {
  readonly packagedUi: PackageUi
  readonly trialSwitchAllowed: boolean
  readonly activeUi: PackageUi
}

/**
 * 仅精确等于 '1.0' 时识别为 1.0 新界面；缺失、损坏或任何其他值都回退经典界面。
 */
export function resolvePackageUiMetadata(value: unknown): PackageUi {
  return value === '1.0' ? '1.0' : 'classic'
}

/**
 * 解析当前启动应打开的界面以及是否允许在托盘里试用切换：
 * - 打包后的程序绝不认环境变量 XINGMANG_UI，只认写进 app.asar package.json 的 xingmangUi；
 * - 仅打包为 1.0 的本地构建/测试包允许托盘切换，正式客户包（localBuild 与 testingBuild 均为 false）
 *   不可切换且忽略盘上残留的试用偏好；
 * - 源码/开发运行可通过 XINGMANG_UI=1.0 开启新界面并允许切换（同样尊重有效试用偏好）。
 */
export function resolveActiveUiMode(input: ActiveUiModeInput): ActiveUiModeResolution {
  const packagedUi: PackageUi = input.isPackaged
    ? resolvePackageUiMetadata(input.metadata.xingmangUi)
    : input.env?.XINGMANG_UI?.trim() === '1.0'
      ? '1.0'
      : resolvePackageUiMetadata(input.metadata.xingmangUi)

  const trialSwitchAllowed = packagedUi === '1.0' && (
    !input.isPackaged
    || input.metadata.xingmangLocalBuild === true
    || input.metadata.xingmangTestingBuild === true
  )

  const activeUi: PackageUi = trialSwitchAllowed && input.trialPreference
    ? input.trialPreference
    : packagedUi

  return { packagedUi, trialSwitchAllowed, activeUi }
}
