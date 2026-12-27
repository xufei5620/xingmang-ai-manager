import { useEffect, useState } from 'react'
import type { StoragePlace } from '../../../core/storage-contract'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { FailureLine } from '../settings/SettingsParts'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction } from '../settings/use-settings-action'
import { describePlace, type StorageFolderService } from './storage-copy'
import './storage.css'

interface ChooseFolderDialogProps {
  service: Pick<StorageFolderService, 'listPlaces' | 'browseForPlace' | 'chooseFolder'>
  isWindows: boolean
  /** 已经有一个文件夹了，选好以后要把作品复制过去。 */
  replacing: boolean
  /** 原来的硬盘不在了，换新位置继续用。打开前客户已经确认过一次，点「确认更换」是第二次。 */
  lost?: boolean
  /** 重装过、作品还在别的文件夹里的，从这里去找回。 */
  onFind?(): void
  onClose(): void
}

export function ChooseFolderDialog({ service, isWindows, replacing, lost = false, onFind, onClose }: ChooseFolderDialogProps) {
  const [places, setPlaces] = useState<readonly StoragePlace[]>()
  const [listed, setListed] = useState(false)
  const [selectedId, setSelectedId] = useState<string>()
  const [syncAccepted, setSyncAccepted] = useState(false)
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const selected = places?.find(({ placeId }) => placeId === selectedId)
  const canConfirm = !!selected && !selected.current && (!selected.syncedBy || syncAccepted)

  useEffect(() => {
    // A progress update can recreate the service. Keep this dialog’s list
    // and selection: a second enumeration gives the same places new ids.
    if (listed) return
    let current = true
    void service.listPlaces().then((result) => {
      if (!current) return
      setListed(true)
      setPlaces((picked) => {
        const known = picked ?? []
        const choices = result.ok ? result.data : []
        const alreadyPicked = known.some((place) => place.current)
        return [...choices.filter((place) => !alreadyPicked || !place.current), ...known]
      })
      if (result.ok) {
        const initial = replacing ? result.data.find((place) => place.current) : result.data[0]
        setSelectedId((id) => id ?? initial?.placeId)
      } else setFailure(result.error.customerMessage)
    }, () => {
      if (current) setPlaces((picked) => picked ?? [])
    })
    return () => { current = false }
  }, [service, replacing, listed])

  function select(placeId: string) {
    setSelectedId(placeId)
    setSyncAccepted(false)
    setFailure(undefined)
  }

  async function browse() {
    setFailure(undefined)
    const outcome = await run(async () => {
      const result = await service.browseForPlace()
      if (!result.ok) return { ok: false, message: result.error.customerMessage }
      const place = result.data
      if (place) {
        setPlaces((known) => [...(known ?? []).filter((entry) => !place.current || !entry.current), place])
        select(place.placeId)
      }
      return { ok: true }
    })
    if (outcome && !outcome.ok) setFailure(outcome.message)
  }

  async function confirm() {
    if (!canConfirm) return
    setFailure(undefined)
    const outcome = await run(async () => {
      const result = await service.chooseFolder({ placeId: selected.placeId, syncedConfirmed: syncAccepted, lostConfirmed: lost })
      return result.ok ? { ok: true } : { ok: false, message: result.error.customerMessage }
    })
    if (outcome?.ok) onClose()
    else if (outcome) setFailure(outcome.message)
  }

  return (
    <SettingsSubdialog
      label="选择素材文件夹"
      width={560}
      top={150}
      onClose={onClose}
      footer={(
        <>
          <Button disabled={pending} onClick={() => void browse()}><Icon name="folder-search" size={16} />选择其他位置</Button>
          <span className="xm-spacer" />
          <Button variant="primary" disabled={pending || !canConfirm} onClick={() => void confirm()}>{lost ? '确认更换' : replacing ? '更换' : '使用此位置'}</Button>
        </>
      )}
    >
      <h2>选择素材文件夹</h2>
      <p className="settings-lead">{lost ? '新作品保存到这里。以后接回原来的硬盘，里面的作品会重新显示。' : replacing ? '现有作品会复制到新位置，原文件夹保留。' : '生成的图片和视频保存在此处，之后可以更换。'}</p>
      <div className="settings-card" role="radiogroup" aria-label="素材文件夹位置">
        {places?.map((place) => (
          <button
            key={place.placeId}
            type="button"
            role="radio"
            aria-checked={place.placeId === selectedId}
            className="settings-row storage-place"
            disabled={pending}
            onClick={() => select(place.placeId)}
          >
            <Icon name="hard-drive" size={19} />
            <span className="settings-row-text"><span>{place.displayLocation}</span><small>{describePlace(place, isWindows)}</small></span>
            <i aria-hidden="true" />
          </button>
        ))}
        {!places && <p className="storage-note" role="status">正在查找可用位置</p>}
        {places?.length === 0 && !failure && <p className="storage-note">没有找到合适的位置，请选择其他位置</p>}
      </div>
      {selected?.syncedBy && !selected.current && (
        <button type="button" role="checkbox" aria-checked={syncAccepted} className="settings-check-line storage-sync" onClick={() => setSyncAccepted(!syncAccepted)}>
          <i><Icon name="check" size={13} /></i>
          <span>此位置由 {selected.syncedBy} 同步，作品可能被上传、移走或占用。仍要使用</span>
        </button>
      )}
      {onFind && <p className="storage-note">作品在另一个文件夹里？<Button disabled={pending} onClick={onFind}>找回原文件夹</Button></p>}
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}
