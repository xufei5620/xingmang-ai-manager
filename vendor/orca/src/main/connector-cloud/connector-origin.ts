import { cleanCloudServiceOrigin } from '../../shared/network/cloud-service-url'

// The connector's canonical host. connector.onorca.dev still serves the same service, so released
// desktops that default to it keep working.
// XINGMANG-HOOK: M1-14a decloud guard
declare const __XINGMANG_ORCA_DECLOUD__: boolean | undefined

export const DEFAULT_CONNECTOR_ORIGIN = 'https://connector.orca.dev'

export function resolveConnectorOrigin(env: NodeJS.ProcessEnv, packaged: boolean): string {
  if (
    (typeof __XINGMANG_ORCA_DECLOUD__ !== 'undefined' && __XINGMANG_ORCA_DECLOUD__ === true) ||
    env.XINGMANG_ORCA_DECLOUD === '1'
  ) {
    throw new Error('Orca connector cloud is disabled in Xingmang desktop build.')
  }
  return cleanCloudServiceOrigin(env.ORCA_CONNECTOR_URL, !packaged) ?? DEFAULT_CONNECTOR_ORIGIN
}
