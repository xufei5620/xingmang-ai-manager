import { useEffect, useState } from 'react'
import type { UiResult } from '../../core/common'
import { createHostActionRunner, type HostActionResult } from '../pages/shared/host-action'

/** 每种打开动作各用一份。同一目标只等正在打开的这一次，换了登录就不再提示上一次的结果。 */
export function createOpenActions() {
  const runner = createHostActionRunner(() => undefined)

  async function open(target: string, send: () => Promise<UiResult<unknown>>, notify?: (text: string) => void, fallback = '操作未完成，请重试'): Promise<void> {
    const result = await runner.run(target, async (): Promise<HostActionResult> => {
      const reply = await send()
      if (reply.ok) return { ok: true }
      if (reply.error.code === 'ACCOUNT_SWITCHED') return { ok: false, canceled: true }
      return { ok: false, message: reply.error.customerMessage }
    }, fallback)
    if (result && !result.ok) notify?.(result.message)
  }

  return { open, reset: runner.reset }
}

/** 领域接口和登录绑定。用不随登录更换的窗口接口时，另传这次登录的代次。 */
export function useOpenActions(scope: object, sessionRevision?: number | null) {
  const [actions] = useState(createOpenActions)
  useEffect(() => actions.reset, [actions, scope, sessionRevision])
  return actions.open
}
