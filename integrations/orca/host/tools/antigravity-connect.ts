import type { AccountWorkGate } from '../../../../electron/account-work-gate'
import type { AntigravityService } from '../../../../electron/antigravity-service'
import { guardAntigravityInstall } from './antigravity-guard'
import type { LocalInventory } from './local-inventory'

interface Options {
  accountWork: AccountWorkGate
  userHome: string
  localInventory?: LocalInventory
  closed(): boolean
  official(): boolean
}

// Do not pass switchSource through. Its original contract also changes Google login
// preferences and can restore or replace a customer's existing gateway.
export function createLocalAntigravityConnection(
  service: AntigravityService,
  { accountWork, userHome, localInventory, closed, official }: Options,
): AntigravityService['switchSource'] {
  let configuring = false
  return async (target, resolve) => {
    if (target !== 'account' || !localInventory || closed()) throw new Error('当前工作台不支持配置本机的 Antigravity。')
    if (configuring) throw new Error('正在配置 Antigravity，请稍候。')
    const inventory = localInventory
    const work = accountWork.queue()
    configuring = true
    try {
      return await work.run(async () => {
        function assertCurrent() {
          if (closed() || !work.isCurrent()) throw new Error('工作台或账号已变化，请重试。')
          if (official()) throw new Error('已保留 Antigravity 的 Google 账号。')
        }
        async function checkLocal(configured: boolean) {
          assertCurrent()
          const status = await inventory.antigravity(await service.inspect())
          assertCurrent()
          if (status.supported !== true || status.cliInstalled !== true || status.official || status.configured !== configured
            || status.localCli?.found !== true || (!configured && status.localCli.canConfigure !== true)) {
            throw new Error('无法确认 Antigravity 的安装或配置状态，请重新检测。')
          }
          return status
        }
        await checkLocal(false)
        const guarded = await guardAntigravityInstall(userHome, official, async () => {
          await checkLocal(false)
          const key = await resolve()
          await checkLocal(false)
          return key
        })
        assertCurrent()
        await service.configure(async () => {
          const key = await guarded()
          assertCurrent()
          return key
        }, { onlyIfEmpty: true })
        // Native detection alone can miss an installation outside the isolated home.
        const status = await checkLocal(true)
        return { status, message: '已为当前工作台配置 Antigravity。' }
      })
    } finally {
      configuring = false
      work.release()
    }
  }
}
