import type { ChatBillingSourceKind } from '../ui-bridge/core/chat-contract'
import type {
  FirstRunCustomerKind,
  FirstRunDefaultResolutionTier,
  FirstRunDefaultToolResolution,
} from '../ui-bridge/core/first-run-contract'

export const builtinDefaultProviderId = 'dsh'

export interface FirstRunProvider {
  readonly id: string
  readonly displayName: string
  readonly homepageFeatured: boolean
  readonly availability: 'ready' | 'not-installed' | 'not-configured' | 'unsupported-on-platform' | 'unavailable'
  readonly billingSource: { readonly activeSource: ChatBillingSourceKind | null }
}

export interface FirstRunCustomerProfile {
  readonly customerKind: FirstRunCustomerKind
  /** 客户自己点过的默认工具。 */
  readonly explicitDefaultProviderId: string | null
  /** 最近一次真的用过的工具。 */
  readonly lastUsedProviderId: string | null
}

export function providerBillingSource(provider: FirstRunProvider): ChatBillingSourceKind {
  return provider.billingSource.activeSource ?? 'xingmang-account'
}

/**
 * 首页默认用哪一家（docs/1.0/16-first-run.md §4）。只有新客户那几级、而且那家还没装，才允许自动装；
 * 老客户的前三级一次都不下载。没有型号的不能用时换一家，但从不换收费来源。
 */
export function resolveDefaultTool(
  profile: FirstRunCustomerProfile,
  providers: readonly FirstRunProvider[],
): FirstRunDefaultToolResolution {
  function choose(
    provider: FirstRunProvider,
    resolutionTier: FirstRunDefaultResolutionTier,
    options: { autoInstall?: boolean; showInstall?: boolean; notice?: string } = {},
  ): FirstRunDefaultToolResolution {
    return {
      customerKind: profile.customerKind,
      effectiveProviderId: provider.id,
      billingSourceKind: providerBillingSource(provider),
      resolutionTier,
      autoInstallAllowed: options.autoInstall === true,
      showInstallAction: options.showInstall === true,
      notice: options.notice ?? null,
    }
  }

  function installable(provider: FirstRunProvider | undefined): provider is FirstRunProvider {
    return provider?.availability === 'ready' || provider?.availability === 'not-installed'
  }

  const explicit = providers.find((provider) => provider.id === profile.explicitDefaultProviderId)
  // 只有自己选过、现在用不了的才说一声；没选过的客户不用知道本来会先挑哪一家。
  function fallbackNotice(provider: FirstRunProvider): string | undefined {
    if (profile.explicitDefaultProviderId === null) return undefined
    return `${explicit ? `${explicit.displayName} ` : '所选工具'}暂时无法使用，已改用 ${provider.displayName}。`
  }
  const featured = providers.filter((provider) => provider.homepageFeatured)

  if (profile.customerKind === 'returning') {
    if (explicit?.availability === 'ready') return choose(explicit, 'returning-explicit-ready')
    // 自己选过、后来又卸掉的：留着这个选择，等客户点「安装」，不替他装回来。
    if (explicit?.availability === 'not-installed') {
      return choose(explicit, 'returning-explicit-uninstalled-awaiting-install', { showInstall: true })
    }
    const recent = providers.find((provider) => provider.id === profile.lastUsedProviderId)
    if (recent?.availability === 'ready') return choose(recent, 'returning-recent-ready', { notice: fallbackNotice(recent) })
    const installed = featured.find((provider) => provider.availability === 'ready')
    if (installed) return choose(installed, 'returning-installed-ready', { notice: fallbackNotice(installed) })
  } else if (installable(explicit)) {
    return choose(explicit, explicit.id === builtinDefaultProviderId ? 'new-builtin-dsh' : 'new-fallback-ready', {
      autoInstall: explicit.availability === 'not-installed',
    })
  }

  const builtin = providers.find((provider) => provider.id === builtinDefaultProviderId)
  if (installable(builtin)) {
    return choose(builtin, 'new-builtin-dsh', {
      autoInstall: builtin.availability === 'not-installed', notice: fallbackNotice(builtin),
    })
  }
  const ready = featured.find((provider) => provider.availability === 'ready')
  if (ready) return choose(ready, 'new-fallback-ready', { notice: fallbackNotice(ready) })
  const missing = featured.find((provider) => provider.availability === 'not-installed')
  if (missing) {
    return choose(missing, 'new-fallback-installable', {
      autoInstall: true,
      notice: fallbackNotice(missing),
    })
  }
  return {
    customerKind: profile.customerKind,
    effectiveProviderId: null,
    billingSourceKind: null,
    resolutionTier: 'none-available',
    autoInstallAllowed: false,
    showInstallAction: false,
    notice: '当前账号暂无可用工具，请联系客服。',
  }
}
