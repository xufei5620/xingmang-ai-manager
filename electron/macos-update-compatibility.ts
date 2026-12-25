import { compareVersionNumbers, parseUpdateVersion } from './versions'

// 1.0 主应用的产品版本下限。助手的 13.5 和更新清单里的 Darwin 内核版本都不能拿来替代它。
const minimumMacosForV1 = [13, 4] as const

/** 只限制经典版跨到新版。经典版自身的修补包和回退包继续按原来的规则检查。 */
export function resolveMacosUpdateBlock(
  currentVersion: string,
  targetVersion: string,
  readSystemVersion: () => string | null = () => process.getSystemVersion(),
): { code: string; message: string } | null {
  if (parseUpdateVersion(currentVersion)?.[0] !== 0 || (parseUpdateVersion(targetVersion)?.[0] ?? 0) < 1) return null

  let version = ''
  try {
    version = readSystemVersion()?.trim() ?? ''
  } catch {
    // 读不到也不能猜系统够新。重新检查时再读一次，不把底层异常带到界面。
  }
  const parts = /^([1-9]\d{0,2})\.(\d{1,3})(?:\.\d{1,3})?$/.exec(version)
  const requirement = `新版星芒需要 macOS ${minimumMacosForV1.join('.')} 或更高版本。`
  if (!parts) return {
    code: 'UPDATE_MACOS_VERSION_UNKNOWN',
    message: `无法确认这台 Mac 的系统版本，已暂停下载。${requirement}请继续使用星芒经典版 0.2.28，稍后重新检查更新。`,
  }
  if (compareVersionNumbers([Number(parts[1]), Number(parts[2])], minimumMacosForV1) >= 0) return null
  return {
    code: 'UPDATE_MACOS_TOO_OLD',
    message: `这台 Mac 运行的是 macOS ${version}，${requirement}请继续使用星芒经典版 0.2.28，无需卸载。升级 macOS 后可重新检查更新。`,
  }
}
