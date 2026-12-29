import { useCallback, useEffect, useRef, useState } from 'react'
import type { UiResult } from '../../../core/common'
import type {
  RemoteControlChannelId,
  RemoteControlDomainService,
  RemoteControlErrorCode,
  RemoteControlPreferences,
  RemoteControlSnapshot,
} from '../../../core/remote-control-contract'
import type { BackTarget } from '../../ui/BackButton'
import { newerSnapshot, type PhoneChannelAction } from './phone-status'
import { FeishuFormDialog, ManageDialog, PairingDialog, ScanDialog } from './PhoneDialogs'
import { PhonePage } from './PhonePage'

interface PhoneRemoteProps {
  service: RemoteControlDomainService
  back: BackTarget
  /** 没做成的原因，外壳用提示条显示。 */
  onProblem(message: string): void
}

type OpenDialog = { kind: 'feishu-form' | 'scan' | 'pairing' | 'manage'; channel: RemoteControlChannelId }

const generalProblem = '操作未完成，请稍后重试'

/** 把遥控服务接到页面上。所有判断都在主进程，这里只显示快照、转发点击。 */
export function PhoneRemote({ service, back, onProblem }: PhoneRemoteProps) {
  const [snapshot, setSnapshot] = useState<RemoteControlSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyChannel, setBusyChannel] = useState<RemoteControlChannelId | null>(null)
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const mounted = useRef(false)

  const accept = useCallback((next: RemoteControlSnapshot) => {
    setSnapshot((current) => newerSnapshot(current, next))
    setLoadError(null)
  }, [])

  const load = useCallback(async () => {
    const result = await service.getSnapshot().catch(() => null)
    if (!mounted.current) return
    if (result?.ok) accept(result.data)
    else setLoadError(result?.error.customerMessage ?? '暂时无法读取遥控设置，请稍后重试')
  }, [service, accept])

  useEffect(() => {
    mounted.current = true
    const unsubscribe = service.subscribe((event) => { if (event.type === 'snapshot-changed') accept(event.snapshot) })
    void load()
    return () => {
      mounted.current = false
      unsubscribe()
    }
  }, [service, accept, load])

  async function run(operation: Promise<UiResult<RemoteControlSnapshot, RemoteControlErrorCode>>, channel?: RemoteControlChannelId): Promise<boolean> {
    if (channel) setBusyChannel(channel)
    const result = await operation.catch(() => null)
    if (!mounted.current) return false
    if (channel) setBusyChannel(null)
    if (result?.ok) accept(result.data)
    else onProblem(result?.error.customerMessage ?? generalProblem)
    return result?.ok ?? false
  }

  function connect(channel: RemoteControlChannelId) {
    const scans = channel === 'weixin' || snapshot?.feishuScanAvailable
    setDialog({ kind: scans ? 'scan' : 'feishu-form', channel })
  }

  async function pair(channel: RemoteControlChannelId) {
    if (await run(service.startPairing({ channel }), channel)) setDialog({ kind: 'pairing', channel })
  }

  function act(channel: RemoteControlChannelId, action: PhoneChannelAction) {
    switch (action) {
      case 'connect':
      case 'sign-in':
        return connect(channel)
      case 'enable':
        return void run(service.setEnabled({ channel, enabled: true }), channel)
      case 'reconnect':
        return void run(service.reconnect({ channel }), channel)
      case 'show-pairing':
        return void pair(channel)
    }
  }

  async function finishConnecting(channel: RemoteControlChannelId) {
    // 连好以后的快照可能还没推过来，先问一次再决定要不要配对。
    const result = await service.getSnapshot().catch(() => null)
    if (!mounted.current) return
    if (result?.ok) accept(result.data)
    const state = result?.ok ? result.data.channels.find((entry) => entry.channel === channel) : undefined
    setDialog(state && !state.boundPerson ? { kind: 'pairing', channel } : null)
  }

  async function closePairing(channel: RemoteControlChannelId) {
    setDialog(null)
    if (snapshot?.channels.some((entry) => entry.channel === channel && entry.pairing)) await run(service.cancelPairing({ channel }))
  }

  function changePreferences(change: Partial<RemoteControlPreferences>) {
    void run(service.updatePreferences(change))
  }

  const current = dialog && snapshot?.channels.find(({ channel }) => channel === dialog.channel)
  return (
    <>
      <PhonePage
        snapshot={snapshot}
        loadError={loadError}
        busyChannel={busyChannel}
        back={back}
        onReload={() => void load()}
        onAction={act}
        onManage={(channel) => setDialog({ kind: 'manage', channel })}
        onPreferenceChange={changePreferences}
      />
      {dialog?.kind === 'feishu-form' && (
        <FeishuFormDialog
          service={service}
          onScanInstead={snapshot?.feishuScanAvailable ? () => setDialog({ kind: 'scan', channel: 'feishu' }) : undefined}
          onConnected={(next) => { accept(next); void finishConnecting('feishu') }}
          onError={onProblem}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'scan' && (
        <ScanDialog
          key={dialog.channel}
          channel={dialog.channel}
          service={service}
          onManualInstead={dialog.channel === 'feishu' ? () => setDialog({ kind: 'feishu-form', channel: 'feishu' }) : undefined}
          onDone={() => void finishConnecting(dialog.channel)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'pairing' && current && (
        <PairingDialog
          channel={current}
          busy={busyChannel !== null}
          autoStart={snapshot?.preferences?.autoStart ?? null}
          onAutoStartChange={(autoStart) => changePreferences({ autoStart })}
          onNewCode={() => void run(service.startPairing({ channel: current.channel }), current.channel)}
          onClose={() => void closePairing(current.channel)}
        />
      )}
      {dialog?.kind === 'manage' && current && (
        <ManageDialog
          channel={current}
          busy={busyChannel !== null}
          autoStart={snapshot?.preferences?.autoStart ?? null}
          onAutoStartChange={(autoStart) => changePreferences({ autoStart })}
          onChangePhone={() => void pair(current.channel)}
          onTurnOff={(confirmedTaskId) => {
            setDialog(null)
            void run(service.setEnabled({ channel: current.channel, enabled: false, ...(confirmedTaskId ? { confirmedTaskId } : {}) }), current.channel)
          }}
          onDisconnect={() => { setDialog(null); void run(service.disconnect({ channel: current.channel }), current.channel) }}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  )
}
