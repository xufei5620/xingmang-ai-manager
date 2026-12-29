import type { UiResult } from '../../../core/common'

// 跟首页等余额一样留 15 秒。只用于可以再读的查询，写入或付款没回话不能据此当成失败。
export async function readResult<T>(read: () => Promise<UiResult<T>>, fallback = '暂时读不到，请稍后重试。'): Promise<UiResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<UiResult<never>>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: { code: 'READ_TIMEOUT', customerMessage: '读取超时，请重试。', retryable: true } }), 15_000)
  })
  try {
    const result = await Promise.race([read(), timeout])
    if (result.ok || result.error.customerMessage.trim()) return result
    return { ok: false, error: { ...result.error, customerMessage: fallback } }
  } catch {
    return { ok: false, error: { code: 'UNEXPECTED', customerMessage: fallback, retryable: true } }
  } finally {
    clearTimeout(timer)
  }
}
