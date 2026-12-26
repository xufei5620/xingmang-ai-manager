import type { WeixinLoginController } from '../codex-remote-weixin-login'
import type { WeixinLoginSnapshot } from '../codex-remote-weixin-login-state'
import type { RemoteControlScanSession, RemoteControlScanStep } from '../ui-bridge/core/remote-control-contract'
import type { SetTimer } from './channel-link'

const pollGapMs = 300

export interface WeixinScanOptions {
  readonly login: WeixinLoginController
  readonly setTimer: SetTimer
  onChanged(scan: RemoteControlScanSession): void
}

export type WeixinScanStart =
  | { readonly ok: true; readonly scan: RemoteControlScanSession }
  | { readonly ok: false; readonly message: string }

/** 微信扫码登录的一次：主进程自己接着问微信到哪一步了，界面只收步骤。 */
export interface WeixinScan {
  start(): Promise<WeixinScanStart>
  submitCode(scanId: string, code: string): RemoteControlScanSession | null
  cancel(scanId?: string): boolean
}

interface Active {
  readonly id: string
  step: RemoteControlScanStep
  stopTimer: (() => void) | null
}

export function toScanStep(snapshot: WeixinLoginSnapshot, previous: RemoteControlScanStep | null): RemoteControlScanStep {
  switch (snapshot.phase) {
    case 'waiting-scan':
      if (snapshot.qrImage && snapshot.expiresAt !== undefined) {
        return { kind: 'waiting', qrImageDataUrl: snapshot.qrImage, expiresAt: new Date(snapshot.expiresAt).toISOString() }
      }
      // 没换新的二维码时不带图，接着用手上那张。
      return previous?.kind === 'waiting' ? previous : { kind: 'expired' }
    case 'scanned':
      return { kind: 'scanned' }
    case 'need-verify-code':
      return { kind: 'needs-code', wrongCode: false }
    case 'verify-code-wrong':
      return { kind: 'needs-code', wrongCode: true }
    case 'confirmed':
      return { kind: 'done' }
    case 'failed':
    case 'cancelled':
      return { kind: 'expired' }
  }
}

function isLast(step: RemoteControlScanStep): boolean {
  return step.kind === 'done' || step.kind === 'expired' || step.kind === 'denied'
}

export function createWeixinScan({ login, setTimer, onChanged }: WeixinScanOptions): WeixinScan {
  let active: Active | null = null
  let attempt = 0

  function sessionOf(scan: Active): RemoteControlScanSession {
    return { scanId: scan.id, channel: 'weixin', step: scan.step }
  }

  function advance(scan: Active, snapshot: WeixinLoginSnapshot): void {
    const step = toScanStep(snapshot, scan.step)
    const changed = JSON.stringify(step) !== JSON.stringify(scan.step)
    scan.step = step
    if (isLast(step)) active = null
    if (changed) onChanged(sessionOf(scan))
    // 等客户输数字时不接着问：不带数字问一次，微信就当他没输。
    if (!isLast(step) && step.kind !== 'needs-code') {
      scan.stopTimer = setTimer(() => void ask(scan), Math.max(pollGapMs, snapshot.retryAfterMs))
    }
  }

  async function ask(scan: Active, code?: string): Promise<void> {
    scan.stopTimer?.()
    scan.stopTimer = null
    const snapshot = await login.poll(scan.id, code).catch((): WeixinLoginSnapshot => ({ loginId: scan.id, phase: 'failed', retryAfterMs: 0 }))
    if (active === scan) advance(scan, snapshot)
  }

  function cancel(scanId?: string): boolean {
    attempt += 1
    const scan = active
    if (!scan || (scanId !== undefined && scan.id !== scanId)) return false
    active = null
    scan.stopTimer?.()
    login.cancel(scan.id)
    return true
  }

  return {
    async start() {
      cancel()
      const mine = attempt
      const first = await login.start()
      if (mine !== attempt) {
        login.cancel(first.loginId)
        return { ok: false, message: '已取消。' }
      }
      const step = toScanStep(first, null)
      if (isLast(step)) return { ok: false, message: first.message ?? '暂时无法获取二维码，请稍后重试。' }
      const scan: Active = { id: first.loginId, step, stopTimer: null }
      active = scan
      scan.stopTimer = setTimer(() => void ask(scan), pollGapMs)
      return { ok: true, scan: sessionOf(scan) }
    },
    submitCode(scanId, code) {
      const scan = active
      if (!scan || scan.id !== scanId || scan.step.kind !== 'needs-code') return null
      scan.step = { kind: 'scanned' }
      void ask(scan, code)
      return sessionOf(scan)
    },
    cancel,
  }
}
