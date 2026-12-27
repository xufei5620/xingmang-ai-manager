import type { UiResult } from '../../core/common'
import type {
  RemoteControlChannelId,
  RemoteControlChannelSnapshot,
  RemoteControlDomainService,
  RemoteControlErrorCode,
  RemoteControlEvent,
  RemoteControlScanSession,
  RemoteControlScanStep,
  RemoteControlSnapshot,
} from '../../core/remote-control-contract'

const emptyChannel = { customerMessage: null, boundPerson: null, pairing: null, pairingLocked: false } as const

export const samplePerson = { displayName: '林晓', idTail: '7f3a', boundAt: '2026-12-20T02:00:00.000Z' }

export const phoneSample: RemoteControlSnapshot = {
  lease: null,
  revision: 1,
  unavailableReason: null,
  channels: [
    { ...emptyChannel, channel: 'feishu', state: 'connected', boundPerson: samplePerson },
    { ...emptyChannel, channel: 'weixin', state: 'not-connected' },
  ],
  preferences: { notifyOnRequest: true, notifyOnComplete: true, viewOnly: false, autoStart: false },
  credentialsSessionOnly: false,
  feishuScanAvailable: false,
}

/** 只画几个角，看得出是二维码、扫不出东西。 */
const sampleQr = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h21v21H0z"/><path d="M1 1h7v7H1zM13 1h7v7h-7zM1 13h7v7H1zM10 2h1v3h-1zM10 7h2v2h-2zM2 10h3v1H2zM9 10h4v1H9zM15 10h4v2h-4zM10 13h2v3h-2zM14 14h2v2h-2zM18 14h2v1h-2zM13 18h3v2h-3zM18 17h2v3h-2z"/><path fill="#fff" d="M2 2h5v5H2zM14 2h5v5h-5zM2 14h5v5H2z"/><path d="M3 3h3v3H3zM15 3h3v3h-3zM3 15h3v3H3z"/></svg>')}`

type Reply<T> = UiResult<T, RemoteControlErrorCode>

function ok<T>(data: T): Reply<T> {
  return { ok: true, data }
}

/**
 * 预览和用例用的假服务：不连飞书、微信，点一下就往下走一步。
 * App Secret 填 `wrong` 会被拒绝；扫码每次推送由 `advanceScan` 往前走。
 */
export function createSamplePhoneService(initial: RemoteControlSnapshot = phoneSample) {
  let snapshot = initial
  let scan: RemoteControlScanSession | null = null
  let count = 0
  const listeners = new Set<(event: RemoteControlEvent) => void>()

  function emit(event: RemoteControlEvent) {
    for (const listener of listeners) listener(event)
  }

  function change(channel: RemoteControlChannelId, next: Partial<RemoteControlChannelSnapshot>): RemoteControlSnapshot {
    snapshot = { ...snapshot, revision: snapshot.revision + 1, channels: snapshot.channels.map((entry) => entry.channel === channel ? { ...entry, ...next } : entry) }
    emit({ type: 'snapshot-changed', sessionRevision: 1, snapshot })
    return snapshot
  }

  function newPairing() {
    return { pairing: { code: '482913', expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }, pairingLocked: false }
  }

  function setStep(step: RemoteControlScanStep): RemoteControlScanSession | null {
    if (!scan) return null
    if (step.kind === 'done') change(scan.channel, { state: 'pairing', customerMessage: null, ...newPairing() })
    scan = { ...scan, step }
    emit({ type: 'scan-changed', sessionRevision: 1, scan })
    return scan
  }

  const service: RemoteControlDomainService = {
    getSnapshot: async () => ok(snapshot),
    startScan: async ({ channel }) => {
      scan = { scanId: `scan-${++count}`, channel, step: { kind: 'waiting', qrImageDataUrl: sampleQr, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() } }
      return ok(scan)
    },
    submitScanCode: async ({ scanId, code }) => {
      const next = setStep(code === '1234' ? { kind: 'done' } : { kind: 'needs-code', wrongCode: true })
      return next?.scanId === scanId ? ok(next) : { ok: false, error: { code: 'INVALID_INPUT', customerMessage: '二维码已过期，请重新扫码', retryable: false } }
    },
    cancelScan: async ({ scanId }) => {
      const cancelled = scan?.scanId === scanId
      if (cancelled) scan = null
      return ok({ cancelled })
    },
    connectFeishuManually: async ({ appSecret }) => appSecret === 'wrong'
      ? { ok: false, error: { code: 'CREDENTIAL_INVALID', customerMessage: 'App ID 或 App Secret 不正确，请核对后重试', retryable: false } }
      : ok(change('feishu', { state: 'pairing', customerMessage: null, ...newPairing() })),
    openFeishuConsole: async () => ok({ opened: true }),
    setEnabled: async ({ channel, enabled }) => ok(change(channel, { state: enabled ? 'connected' : 'off' })),
    startPairing: async ({ channel }) => ok(change(channel, newPairing())),
    cancelPairing: async ({ channel }) => ok(change(channel, { pairing: null, pairingLocked: false })),
    disconnect: async ({ channel }) => ok(change(channel, { ...emptyChannel, state: 'not-connected' })),
    reconnect: async ({ channel }) => ok(change(channel, { state: 'connected', customerMessage: null })),
    updatePreferences: async (preferences) => {
      snapshot = { ...snapshot, revision: snapshot.revision + 1, preferences: snapshot.preferences && { ...snapshot.preferences, ...preferences } }
      return ok(snapshot)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  return {
    service,
    change,
    advanceScan: setStep,
    /** 相当于客户在手机上发对了配对码。 */
    pairPhone: (channel: RemoteControlChannelId) => change(channel, { state: 'connected', pairing: null, boundPerson: { ...samplePerson, boundAt: new Date().toISOString() } }),
  }
}

export type SamplePhoneService = ReturnType<typeof createSamplePhoneService>
