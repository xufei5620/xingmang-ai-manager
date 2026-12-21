import {
  antigravityConfigMalformedMessage, isExternalAntigravityConfig, readAntigravityConfigBlocks,
} from '../../../../electron/antigravity-config-file'
import { antigravityEnvironmentLine, type AntigravityKeyResolver, type AntigravityService } from '../../../../electron/antigravity-service'

// The original installer backs up and replaces external gateways. The panel has no
// source switch to restore that backup, so installing must preserve those settings.
export async function guardAntigravityInstall(
  userHome: string,
  official: () => boolean,
  resolveKey: AntigravityKeyResolver,
  readBlocks = readAntigravityConfigBlocks,
  inspect?: AntigravityService['inspect'],
): Promise<AntigravityKeyResolver> {
  const keepGoogle = official()
  async function hasSettings(beforeDownload = false) {
    const blocks = await readBlocks({ homeDirectory: userHome }).catch((error: unknown) => {
      if (error instanceof Error && error.message === antigravityConfigMalformedMessage) throw new Error(antigravityConfigMalformedMessage)
      throw new Error('无法读取 Antigravity 的设置，已保留原配置。请检查后重试。')
    })
    if (isExternalAntigravityConfig(blocks, (values) => antigravityEnvironmentLine(values) !== null)) {
      // 补装另一端只装程序，已有自定义网关也可以保留。首次配置仍须先确认外部设置。
      if (beforeDownload && inspect) {
        const status = await inspect()
        if (status.cliInstalled || status.desktopInstalled) return true
      }
      throw new Error('Antigravity 已有自定义网关或模型设置，已保留原配置。请在 Antigravity 中确认设置后重试。')
    }
    return 'gateway' in blocks || 'models' in blocks
  }
  const preserve = !keepGoogle && await hasSettings(true)
  async function assertEmpty() {
    if (keepGoogle || official()) throw new Error('已保留 Antigravity 的 Google 账号。')
    if (preserve || await hasSettings()) throw new Error('已保留 Antigravity 的原配置。')
  }
  return async () => {
    // Even a recognized relay can belong to a previous account. Recheck on
    // both sides of the asynchronous key lookup for a fresh installation.
    await assertEmpty()
    const key = await resolveKey()
    await assertEmpty()
    return key
  }
}
