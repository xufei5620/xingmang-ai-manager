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

const legacyPrefix = 'xingmang-v2-avatar:'
const importedKey = 'xingmang-1.0-avatars-imported'

/** 旧界面存在这里的头像，第一次打开 1.0 时交给主程序。存好了才记一笔，没存成下次再来；旧的不删，退回旧版还用得着。 */
export async function importLegacyAvatars(service: Pick<UiDomainApis['avatars'], 'importLegacyAvatars'>, storage: Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>): Promise<void> {
  try {
    if (storage.getItem(importedKey) !== null) return
    const entries: Array<{ name: string; value: string }> = []
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index)
      const value = name?.startsWith(legacyPrefix) ? storage.getItem(name) : null
      if (name !== null && value !== null) entries.push({ name, value })
    }
    if (entries.length > 0 && !(await service.importLegacyAvatars({ entries })).ok) return
    storage.setItem(importedKey, '1')
  } catch {
    // 带不过来就先显示名字首字，不耽误别的。
  }
}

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
    void importLegacyAvatars(service, window.localStorage).then(() => settle(() => service.getAvatar())).then((result) => { if (result.ok && latest === 0) show(result.data) })
    return () => {
      latest = -1
      unsubscribe()
    }
  }, [service])
  return shown
}
