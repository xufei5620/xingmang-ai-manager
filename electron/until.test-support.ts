import { vi } from 'vitest'

/**
 * 等到为止。`vi.waitFor` 默认只等 1 秒，等的东西前面排着几次真写盘时，慢的电脑上就过了，
 * 红的是电脑慢，不是软件错。真等不到时，整条用例的时限会说。
 */
export function until<T>(check: () => T | Promise<T>): Promise<T> {
  return vi.waitFor(check, { timeout: 20_000 })
}
