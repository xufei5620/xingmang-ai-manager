import type { UiLegacyAvatarEntry } from '../../ui-bridge/core/avatar-contract'
import { avatarsDomain } from '../../ui-bridge/domains/avatars'

const waitMilliseconds = 3_000

// 新旧界面同一个来源，旧头像还在浏览器存储里。新界面自己不许碰存储（verify-panels-boundary），由主进程用这段写死的话读一次。
const readStoredAvatars = `Object.keys(localStorage)
  .filter((name) => name.startsWith('xingmang-v2-avatar:'))
  .slice(0, 64)
  .map((name) => ({ name, value: localStorage.getItem(name) }))`

/** 旧界面存下的头像。页面还没好、读不出来就抛出去，由叫的人决定下次再来。交回来的照样当外来的数据核对。 */
export async function readLegacyAvatars(contents: { executeJavaScript(code: string): Promise<unknown> }): Promise<ReadonlyArray<UiLegacyAvatarEntry>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('旧头像读取超时')), waitMilliseconds)
  })
  try {
    const entries = await Promise.race([contents.executeJavaScript(readStoredAvatars), timeout])
    return avatarsDomain.methods.importLegacyAvatars.input({ entries }).entries
  } finally {
    clearTimeout(timer)
  }
}
