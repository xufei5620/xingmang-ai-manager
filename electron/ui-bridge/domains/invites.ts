import type { InvitesDomainService } from '../core/invites-contract'
import { fail, requireEnumValue, requireFinitePositive, requirePlainObject } from '../validators'
import { defineUiDomain } from './define'

/** 邀请图片是 326 × 512 的卡片放大画的，正常不到 3 MB。 */
export const maximumInviteImageBytes = 12 * 1024 * 1024
const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const transferKinds: ReadonlySet<'all' | 'amount'> = new Set(['all', 'amount'] as const)

function parseInviteImage(value: unknown): { readonly png: Uint8Array } {
  const { png } = requirePlainObject(value, ['png'], '邀请图片')
  if (!(png instanceof Uint8Array) || png.byteLength < pngSignature.length || png.byteLength > maximumInviteImageBytes
    || pngSignature.some((byte, index) => png[index] !== byte)) fail('邀请图片格式错误')
  // 另抄一份：传过来的可能只是一大块内存里的一段。
  return { png: new Uint8Array(png) }
}

export const invitesDomain = defineUiDomain<InvitesDomainService>()({
  id: 'invites',
  events: 'account',
  methods: {
    getSummary: { log: 'quiet-success', input: 'none' },
    transferReward: {
      log: 'normal',
      input(value) {
        const kind = requireEnumValue(requirePlainObject(value, ['kind', 'amount'], '转入返利').kind, transferKinds, '转入方式')
        if (kind === 'all') {
          requirePlainObject(value, ['kind'], '转入返利')
          return { kind }
        }
        return { kind, amount: requireFinitePositive(requirePlainObject(value, ['kind', 'amount']).amount, '转入金额') }
      },
    },
    copyCode: { log: 'normal', input: 'none' },
    copyLink: { log: 'normal', input: 'none' },
    // 图片是界面交来的，不碰账号；保存框开着的时候也不该拦住换账号。
    copyImage: { log: 'secret', login: 'optional', input: parseInviteImage },
    saveImage: { log: 'secret', login: 'optional', input: parseInviteImage },
  },
})
