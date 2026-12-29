import { useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { UiResult } from '../../../../core/common'
import type { DataTransfer } from '../../../pages/settings/DataPage'
import { TransferredDialog, TransferredText } from '../../../pages/settings/TransferredDialog'
import { readResult } from '../../../pages/shared/read-result'
import type { UiDomainApis } from '../../bridge'
import { useLoaded } from '../use-loaded'
import { createDeviceTransfer } from './device-transfer'

type Service = UiDomainApis['deviceData']

/** 一次打开只读一次。StrictMode 重挂订阅时共用进行中的读取，超时或完成后不缓存正文。 */
function useTransferredRead<T>(load: () => Promise<UiResult<T>>) {
  const read = useMemo(() => {
    let pending: Promise<UiResult<T>> | undefined
    return () => pending ??= readResult(load).finally(() => { pending = undefined })
  }, [load])
  return useLoaded(read, { timeout: 'per-page' })
}

function ConversationText({ service, id, onClose }: { service: Service; id: string; onClose(): void }) {
  const load = useCallback(() => service.readTransferred({ id }), [service, id])
  const { data, retry } = useTransferredRead(load)
  return (
    <TransferredText
      conversation={data.status === 'ready' ? data.value : undefined}
      failure={data.status === 'failed' ? data.message : undefined}
      onRetry={retry}
      onClose={onClose}
    />
  )
}

function Transferred({ service, onClose }: { service: Service; onClose(): void }) {
  const [selected, setSelected] = useState<string>()
  const load = useCallback(() => service.listTransferred(), [service])
  const { data, retry } = useTransferredRead(load)
  return (
    <TransferredDialog
      items={data.status === 'ready' ? data.value.items : undefined}
      failure={data.status === 'failed' ? data.message : undefined}
      onRetry={retry}
      onRead={setSelected}
      onClose={onClose}
    >
      {selected !== undefined && <ConversationText key={selected} service={service} id={selected} onClose={() => setSelected(undefined)} />}
    </TransferredDialog>
  )
}

export function useDeviceTransfer(service: Service, onImported: () => void): DataTransfer | undefined {
  const controller = useMemo(() => createDeviceTransfer(service), [service])
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  useLayoutEffect(() => controller.dismiss, [controller])
  if (!service.chooseTransfer || !service.exportTransfer || !service.importTransfer || !service.cancelTransfer || !service.readTransferred || !service.listTransferred) return undefined
  return {
    ...state,
    exportParts: [
      { id: 'settings', label: '设置', detail: '可迁移的偏好设置，不含本机隐私选项', selectedByDefault: true },
      { id: 'conversations', label: '对话记录', detail: '当前账号的对话正文，包括经典版对话和已导入的只读副本' },
    ],
    exportHandlers: { format: 'json', onStart: controller.save },
    importHandlers: { onChoose: controller.choose, onImport: (choice) => void controller.submit(choice, onImported) },
    onDismiss: controller.dismiss,
    renderTransferred: (onClose) => <Transferred service={service} onClose={onClose} />,
  }
}
