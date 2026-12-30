import type { CanvasOutput } from '../../../core/canvas-contract'
import { chargeLabel } from './generation-options'
import type { ChargeState } from './types'

/** 之前的版本没有查账标记。已扣费、已退款只会出现在核过账的图片上，未扣费还可能是没发出去。 */
export function checkedPictureCharge({ status, charge, chargeChecked, cancelled }: CanvasOutput): Exclude<ChargeState, 'unknown'> | undefined {
  if (status !== 'failed' || cancelled) return undefined
  if (charge === 'charged' || charge === 'refunded' || (charge === 'not-charged' && chargeChecked)) return charge
  return undefined
}

export function pictureReceipt(charge: Exclude<ChargeState, 'unknown'>, message?: string): string {
  const reason = message || (charge === 'charged' ? '图找不回来，请联系客服。' : '没找到图。')
  return chargeLabel(charge) + '。' + reason
}
