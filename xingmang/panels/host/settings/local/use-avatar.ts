import { useEffect, useState } from 'react'
import type { UiAvatar } from '../../../../core/avatar-contract'
import type { UiDomainApis } from '../../bridge'
import { settle } from '../use-loaded'
import { buildAvatarUrl } from './avatar-image'
import type {} from './domains'

export interface ShownAvatar {
  readonly avatar: UiAvatar
  readonly imageUrl?: string
}

const initialAvatar: ShownAvatar = { avatar: { kind: 'initial' } }

/** 当前账号的头像，改了跟着变。没登录、没接通时不给 `service`，显示名字首字。 */
export function useAvatar(service: UiDomainApis['avatars'] | null): ShownAvatar {
  const [shown, setShown] = useState<ShownAvatar>(initialAvatar)
  useEffect(() => {
    setShown(initialAvatar)
    if (!service) return undefined
    let latest = 0
    function show(avatar: UiAvatar): void {
      const mine = latest += 1
      void buildAvatarUrl(avatar).then((imageUrl) => { if (mine === latest) setShown({ avatar, imageUrl }) })
    }
    const unsubscribe = service.subscribe(({ avatar }) => show(avatar))
    void settle(() => service.getAvatar()).then((result) => { if (result.ok && latest === 0) show(result.data) })
    return () => {
      latest = -1
      unsubscribe()
    }
  }, [service])
  return shown
}
