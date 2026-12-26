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
  readonly models?: readonly unknown[]
}

export interface FirstRunCustomerProfile {
  readonly customerKind: FirstRunCustomerKind
  /** 客户自己点过的默认工具。 */
  readonly explicitDefaultProviderId: string | null
  /** 最近一次真的用过的工具。 */
  readonly lastUsedProviderId: string | null
}

export function unreachableToolMessage(provider: FirstRunProvider): string {
  return `${provider.displayName} 暂时无法连接，请稍后重试。`
}

export function providerBillingSource(provider: FirstRunProvider): ChatBillingSourceKind {
  return provider.billingSource.activeSource ?? 'xingmang-account'
}

/**
 * 首页默认用哪一家（docs/1.0/16-first-run.md §4）。只有新客户那几级、而且那家还没装，才允许自动装；
 * 老客户有选择、使用记录或者装好的工具时一次都不下载。没有型号的不能用时换一家，但从不换收费来源。
 * 只是一时连不上（断网、服务出错）的不算不能用：留着那一家，连上以后接着用。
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
  function keepUnreachable(provider: FirstRunProvider): FirstRunDefaultToolResolution {
    return choose(provider, provider === explicit ? 'returning-explicit-ready' : provider === recent ? 'returning-recent-ready' : 'returning-installed-ready', {
      notice: unreachableToolMessage(provider),
    })
  }

  const recent = providers.find((provider) => provider.id === profile.lastUsedProviderId)
  const featured = providers.filter((provider) => provider.homepageFeatured)

  if (explicit?.availability === 'unavailable') return keepUnreachable(explicit)
  if (profile.customerKind === 'returning') {
    if (explicit?.availability === 'ready') return choose(explicit, 'returning-explicit-ready')
    // 自己选过、后来又卸掉的：留着这个选择，等客户点「安装」，不替他装回来。
    if (explicit?.availability === 'not-installed') {
      return choose(explicit, 'returning-explicit-uninstalled-awaiting-install', { showInstall: true })
    }
    if (recent?.availability === 'unavailable') return keepUnreachable(recent)
    if (recent?.availability === 'ready') return choose(recent, 'returning-recent-ready', { notice: fallbackNotice(recent) })
    const installed = featured.find((provider) => provider.availability === 'ready')
    if (installed) return choose(installed, 'returning-installed-ready', { notice: fallbackNotice(installed) })
    if (recent?.availability === 'not-installed') {
      return choose(recent, 'returning-explicit-uninstalled-awaiting-install', { showInstall: true, notice: fallbackNotice(recent) })
    }
    // 连不上时分不清装没装，不能当成一家都没有。
    const unreachable = featured.find((provider) => provider.availability === 'unavailable')
    if (unreachable) return keepUnreachable(unreachable)
  } else if (installable(explicit)) {
    return choose(explicit, explicit.id === builtinDefaultProviderId ? 'new-builtin-dsh' : 'new-fallback-ready', {
      autoInstall: explicit.availability === 'not-installed',
    })
  }

  // 老客户选过、用过，只是那一家已经用不了：下面几级照样挑一家，但要他自己点「安装」。
  const mayAutoInstall = profile.customerKind === 'new' || (profile.explicitDefaultProviderId === null && profile.lastUsedProviderId === null)
  function chooseMissing(provider: FirstRunProvider, resolutionTier: FirstRunDefaultResolutionTier): FirstRunDefaultToolResolution {
    return choose(provider, resolutionTier, { autoInstall: mayAutoInstall, showInstall: !mayAutoInstall, notice: fallbackNotice(provider) })
  }

  const builtin = providers.find((provider) => provider.id === builtinDefaultProviderId)
  if (builtin?.availability === 'ready') return choose(builtin, 'new-builtin-dsh', { notice: fallbackNotice(builtin) })
  if (builtin?.availability === 'not-installed') return chooseMissing(builtin, 'new-builtin-dsh')
  const ready = featured.find((provider) => provider.availability === 'ready')
  if (ready) return choose(ready, 'new-fallback-ready', { notice: fallbackNotice(ready) })
  const missing = featured.find((provider) => provider.availability === 'not-installed')
  if (missing) return chooseMissing(missing, 'new-fallback-installable')
  return {
    customerKind: profile.customerKind,
    effectiveProviderId: null,
    billingSourceKind: null,
    resolutionTier: 'none-available',
    autoInstallAllowed: false,
    showInstallAction: false,
    notice: providers.some((provider) => provider.availability === 'unavailable')
      ? '工具暂时无法连接，请稍后重试。'
      : '当前账号暂无可用工具，请联系客服。',
  }
}
