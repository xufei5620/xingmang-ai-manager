import { createDesktopBucketTicketSigner, type DesktopBucketTicketSignerOptions } from '../../../../electron/desktop-bucket-ticket'
import { DesktopBucketUnavailableError, type DesktopBucketObjectSigner } from '../../../../electron/desktop-package-bucket'
import { createInstallAccountCheck, InstallAccountGateError, type InstallAccountCheckDependencies } from '../../../../electron/install-account-gate'
import type { RealmAccountSiteId } from '../../../../electron/realm-account-service'

export interface OrcaToolIdentity {
  siteId: RealmAccountSiteId
  userId: number
  revision: number
}

interface OrcaInstallDependencies extends Pick<InstallAccountCheckDependencies,
  'readBalance' | 'readSubscription' | 'supportsSubscriptions' | 'sessionSettled' | 'sessionPending'>,
  Pick<DesktopBucketTicketSignerOptions, 'authorize' | 'fetch'> {
  identity(): OrcaToolIdentity | null
}

export function orcaToolScope(identity: OrcaToolIdentity | null): string | null {
  if (!identity) return null
  const { siteId, userId, revision } = identity
  if ((siteId !== 'solov' && siteId !== 'solov-api') || !Number.isSafeInteger(userId) || userId <= 0
    || !Number.isSafeInteger(revision) || revision < 0) throw new Error('工具账号状态无效，请重新登录。')
  return JSON.stringify([siteId, userId, revision])
}

/** Both the five-minute allowance and signed URLs end at the session boundary, even on a re-login. */
export function createOrcaInstallAccess(deps: OrcaInstallDependencies) {
  let closed = false
  const scope = () => closed ? null : orcaToolScope(deps.identity())
  const check = createInstallAccountCheck({
    accountScope: scope,
    supportsSubscriptions: deps.supportsSubscriptions,
    readBalance: deps.readBalance,
    readSubscription: deps.readSubscription,
    sessionSettled: deps.sessionSettled,
    sessionPending: deps.sessionPending,
  })
  function signerFor(siteId: RealmAccountSiteId): DesktopBucketObjectSigner {
    return createDesktopBucketTicketSigner({
      site: siteId === 'solov' ? 'xm' : 'api',
      accountScope: () => !closed && deps.identity()?.siteId === siteId ? scope() : null,
      authorize: (call, rejected) => {
        if (closed || deps.identity()?.siteId !== siteId) throw new DesktopBucketUnavailableError('下载期间账号已变化。')
        return deps.authorize(call, rejected)
      },
      fetch: deps.fetch,
    })
  }
  const signers = { solov: signerFor('solov'), 'solov-api': signerFor('solov-api') }
  async function assertCanInstall(): Promise<void> {
    const before = scope()
    const verdict = await check.verdict()
    if (verdict === 'login-required') throw new InstallAccountGateError('login')
    if (verdict === 'balance-empty') throw new InstallAccountGateError('recharge')
    if (!before || before !== scope() || verdict !== 'allowed') {
      throw new Error('无法确认当前账号的安装资格，请稍后重试。')
    }
  }
  async function allowsBucketObjects(): Promise<boolean> {
    try {
      await assertCanInstall()
      return true
    } catch {
      return false
    }
  }
  const signer: DesktopBucketObjectSigner = {
    async signedUrlFor(key, options) {
      const identity = closed ? null : deps.identity()
      const initial = orcaToolScope(identity)
      if (!identity || !await allowsBucketObjects() || initial !== scope()) {
        throw new DesktopBucketUnavailableError('当前账号不具备下载资格。')
      }
      const signed = await signers[identity.siteId].signedUrlFor(key, options)
      // The original transitional null return means a public bucket request. Orca has no public mode.
      if (!signed || initial !== scope()) throw new DesktopBucketUnavailableError('没有取得当前账号的临时下载地址。')
      return signed
    },
  }
  return { assertCanInstall, allowsBucketObjects, signer, dispose() { closed = true } }
}
