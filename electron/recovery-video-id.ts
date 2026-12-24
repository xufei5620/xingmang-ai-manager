import { isRecoveryUuid } from './recovery-inbox-v1'

// A routing label, never a capability. The two versions share delivery IDs,
// while the existing asset protocol only accepts 32-byte base64url IDs.
const prefix = Buffer.from('xm:recovered:v1:', 'ascii')
const commonPrefix = prefix.toString('base64url').slice(0, -1)

export function recoveryVideoId(deliveryId: string): string {
  if (!isRecoveryUuid(deliveryId)) throw new Error('找回记录编号无效')
  return Buffer.concat([prefix, Buffer.from(deliveryId.replaceAll('-', ''), 'hex')]).toString('base64url')
}

// Reserve malformed IDs under this prefix too. They must never fall back to
// a same-named classic file, even if the recovery resolver is unavailable.
export function hasRecoveryVideoPrefix(assetId: string): boolean {
  return typeof assetId === 'string' && assetId.startsWith(commonPrefix) && /^[A-Za-z0-9_-]{43}$/.test(assetId)
    && Buffer.from(assetId, 'base64url').subarray(0, prefix.length).equals(prefix)
}

export function recoveryDeliveryId(assetId: string): string | null {
  if (!hasRecoveryVideoPrefix(assetId)) return null
  const bytes = Buffer.from(assetId, 'base64url')
  if (bytes.toString('base64url') !== assetId) return null
  const hex = bytes.toString('hex', prefix.length)
  const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  return isRecoveryUuid(id) ? id : null
}

export function assertMutableAssetId(assetId: string): void {
  if (hasRecoveryVideoPrefix(assetId)) throw new Error('找回的视频为只读，请另存一份后再操作')
}
