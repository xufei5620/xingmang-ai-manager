import { cleanCloudServiceOrigin } from '../../../shared/network/cloud-service-url'

// XINGMANG-HOOK: M1-14a decloud guard
declare const __XINGMANG_ORCA_DECLOUD__: boolean | undefined

export function resolvePushGatewayOrigin(env: NodeJS.ProcessEnv, packaged: boolean): string {
  if (
    (typeof __XINGMANG_ORCA_DECLOUD__ !== 'undefined' && __XINGMANG_ORCA_DECLOUD__ === true) ||
    env.XINGMANG_ORCA_DECLOUD === '1'
  ) {
    throw new Error('Orca push gateway is disabled in Xingmang desktop build.')
  }
  return cleanCloudServiceOrigin(env.ORCA_PUSH_GATEWAY_URL, !packaged) ?? 'https://push.onorca.dev'
}
