import { useEffect, useState } from 'react'
import type { MailDomainService } from '../../../core/mail-contract'
import type { MailReading } from '../../pages/bots/mail-bot'
import type { UiDomainApi } from '../bridge'

type MailSource = Pick<UiDomainApi<MailDomainService>, 'getState' | 'subscribe'>

/** 账号还没接好，不算读失败：接好以后主进程会告诉页面，换了登录会换一份接口重读。 */
const notReadyCodes: ReadonlySet<string> = new Set(['UNAUTHENTICATED', 'ACCOUNT_SWITCHED'])
const unknown: MailReading = { kind: 'unknown' }

/** 先听变化再读一次现状；读的时候已经听到新的了，慢的那份不盖上去。返回停下来的办法。 */
export function watchMail(service: MailSource, onChange: (reading: MailReading) => void): () => void {
  let isRunning = true
  let hasHeard = false
  let isWaitingForAccount = false
  function finish(reading: MailReading): void {
    if (isRunning && !hasHeard) onChange(reading)
  }
  function read(): void {
    service.getState().then(
      (result) => {
        if (!result.ok && notReadyCodes.has(result.error.code)) isWaitingForAccount = true
        else finish(result.ok ? { kind: 'known', state: result.data } : { kind: 'failed' })
      },
      () => finish({ kind: 'failed' }),
    )
  }
  const unsubscribe = service.subscribe((event) => {
    if (!isRunning || event.type !== 'state') return
    if (isWaitingForAccount) {
      // 账号刚接好时发来的这一份，主进程还没问过邮件停没停用。读的时候会问。
      isWaitingForAccount = false
      read()
      return
    }
    hasHeard = true
    onChange({ kind: 'known', state: event.state })
  })
  read()
  return () => {
    isRunning = false
    unsubscribe()
  }
}

/** 邮件没开放、没登录时不给 `service`。换了人马上清掉，同一个人续期不闪。 */
export function useMailReading(service: MailSource | null, accountScope: object): MailReading {
  const [known, setKnown] = useState({ accountScope, reading: unknown })
  useEffect(() => {
    if (!service) return undefined
    return watchMail(service, (reading) => setKnown({ accountScope, reading }))
  }, [service, accountScope])
  return service && known.accountScope === accountScope ? known.reading : unknown
}
