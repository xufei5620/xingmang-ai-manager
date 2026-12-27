import path from 'node:path'
import { nativeImage } from 'electron'
import { AvatarError, createAvatarRecompressor, createAvatarStore, type AvatarOwner, type AvatarStore } from '../../adapters/account-avatar'
import { accountRealms } from '../../realm-account'
import { savedAccountId } from '../../saved-accounts'
import type { UiAvatar, UiAvatarChangedEvent, UiAvatarErrorCode, AvatarDomainService } from '../../ui-bridge/core/avatar-contract'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import { readLegacyAvatars } from './legacy-avatars'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

const originBySite: Readonly<Record<UiAccountLease['siteId'], string>> = {
  xm: accountRealms['xm-account'].origin,
  api: accountRealms['api-account'].origin,
}

function ownerOf({ siteId, userId }: UiAccountLease): AvatarOwner {
  return { origin: originBySite[siteId], userId }
}

export function createAvatarStoreFor(userDataDirectory: string, recompress = createAvatarRecompressor(nativeImage)): AvatarStore {
  return createAvatarStore({ directory: path.join(userDataDirectory, 'avatars'), allowedOrigins: Object.values(originBySite), recompress })
}

export function createAvatarsRuntime(
  environment: UiDomainEnvironment,
  store: AvatarStore = createAvatarStoreFor(environment.userDataDirectory),
): UiDomainRuntime<AvatarDomainService> {
  const listeners = new Set<(event: UiAvatarChangedEvent) => void>()

  async function settle<T>(operation: () => Promise<T>): Promise<UiResult<T, UiAvatarErrorCode>> {
    try {
      return { ok: true, data: await operation() }
    } catch (error) {
      if (!(error instanceof AvatarError)) throw error
      return { ok: false, error: { code: error.code, customerMessage: error.message, retryable: error.code === 'SAVE_FAILED' } }
    }
  }

  // 公用部分已经挡住了没登录和换过账号的请求；走到这里还拿不到，就是正在换。
  function requireAccount() {
    const account = environment.captureAccount()
    if (!account) throw new AvatarError('SAVE_FAILED', '账号正在切换，请稍后重试')
    return account
  }

  let importing: Promise<void> | null = null

  /** 界面第一次来要头像时，先把旧界面的带过来。1.0 里设过的不会被盖掉，每次打开带一次就够；没带成的下次来要时再试。 */
  function importOnce(): Promise<void> {
    importing ??= (async () => {
      const window = environment.mainWindow()
      if (!window || window.isDestroyed()) return
      const entries = await readLegacyAvatars(window.webContents)
      if (entries.length > 0) await store.importLegacy(entries)
    })().catch((error: unknown) => {
      importing = null
      environment.runtimeLog.exception('main', 'avatars.legacy-import-failed', error)
    })
    return importing
  }

  return {
    service: {
      getAvatar: () => settle(async () => {
        await importOnce()
        const { origin, userId } = ownerOf(requireAccount().lease)
        return store.read(savedAccountId(origin, userId))
      }),
      setAvatar: (input) => settle(async () => {
        const account = requireAccount()
        const avatar = await store.write(ownerOf(account.lease), input)
        if (account.isCurrent()) {
          for (const listener of listeners) listener({ type: 'avatar-changed', sessionRevision: account.lease.sessionRevision, avatar })
        }
        return avatar
      }),
      listSavedAvatars: ({ savedAccountIds }) => settle(() => Promise.all(savedAccountIds.map(async (id) => ({
        savedAccountId: id,
        // 一张读不出来就画首字，不耽误账号列表。
        avatar: await store.read(id).catch((): UiAvatar => ({ kind: 'initial' })),
      })))),
      importLegacyAvatars: ({ entries }) => settle(() => store.importLegacy(entries)),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    dispose: () => listeners.clear(),
  }
}
