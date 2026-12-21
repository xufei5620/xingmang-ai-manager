import { isActiveProviderId } from '../../../electron/catalog'
import { isRecord } from '../../../electron/input-guards'
import type { IpcInvokeChannel } from '../../../electron/ipc-channel-policy'
import { allowedChannels } from '../contract'

// Restrict multi-purpose original operations to the part used by the new desktop UI.
// The shared handlers still validate their complete input shapes and account ownership.
export function panelOperationAllowed(channel: IpcInvokeChannel, args: readonly unknown[]): boolean {
  if (!allowedChannels.has(channel)) return false
  const [input, option] = args
  switch (channel) {
    case 'runtime:install-node':
      // No certificate repair or forced replacement from onboarding.
      return args.length === 0
    case 'cli:install':
    case 'cli:cancel-install':
      // A new catalog entry must not silently gain panel access. The host selects the version.
      return args.length === 1 && isActiveProviderId(input)
        && (input === 'claude' || input === 'codex' || input === 'grok')
    case 'antigravity:install':
      return args.length === 1 && (input === 'desktop' || input === 'cli')
    case 'antigravity:switch-source':
      return args.length === 1 && input === 'account'
    case 'desktop:launch-codex':
      return input === 'open'
    case 'external-clients:cancel-install':
    case 'external-clients:install':
      return input === 'claudeDesktop' && !requestsClose(option)
    case 'desktop:install-codex':
      return !requestsClose(input)
    case 'external-clients:launch':
      return input === 'claudeDesktop' || input === 'workbuddy'
    case 'config:configure-external-tool':
      return (input === 'claudeDesktop' || input === 'workbuddy')
        && isRecord(option) && option.automatic === true && isRecord(option.credential)
        && (option.credential.kind === 'account' || option.credential.kind === 'configured')
    case 'account:sync-managed-cli-keys':
      return args.length === 1 && isRecord(input) && Object.keys(input).length === 3
        && input.target === 'claudeDesktop' && (input.siteId === 'solov' || input.siteId === 'solov-api')
        && typeof input.userId === 'number' && Number.isSafeInteger(input.userId) && input.userId > 0
    case 'account:configure-managed-clis':
      return args.length === 1 && isRecord(input) && input.intent === undefined && input.confirmExpiredReplacement === undefined
        && input.mode === undefined && Array.isArray(input.providers) && input.providers.length === 1
        && isActiveProviderId(input.providers[0])
    default:
      return true
  }
}

function requestsClose(input: unknown): boolean {
  return isRecord(input) && input.closeRunning === true
}
