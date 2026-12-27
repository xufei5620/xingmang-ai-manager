import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { FailureLine } from '../settings/SettingsParts'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from '../settings/use-settings-action'
import { Avatar } from '../../ui/Avatar'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { acceptedAvatarTypes, clampCrop, findAvatarFileProblem, initialCrop, moveCrop, placeCrop, zoomCrop, type AvatarCrop, type ImageSize } from './avatar-crop'
import { fitPreset, presetAvatars, type PresetAvatarId } from './preset-avatars'
import './account.css'

/** 交给主进程的是原图和裁剪的位置，由它重新压成固定大小再存，只存在本机。 */
export type AvatarChoice =
  | { kind: 'initial' }
  | { kind: 'preset'; id: PresetAvatarId }
  | { kind: 'photo'; file: File; crop: AvatarCrop }

export type CurrentAvatar =
  | { kind: 'initial' }
  | { kind: 'preset'; id: PresetAvatarId }
  | { kind: 'image'; imageUrl: string }

type Draft = CurrentAvatar | {
  kind: 'photo'
  file: File
  /** 还没读出来是 null。 */
  imageUrl: string | null
  /** 图片读出来以前是 null。 */
  size: ImageSize | null
  crop: AvatarCrop
}

interface AvatarDialogProps {
  name: string
  current: CurrentAvatar
  /** 从资料页拖进来的那一张，或者预览里要先摆好的。 */
  initialPhoto?: { file: File; crop?: AvatarCrop }
  onSave(choice: AvatarChoice): Promise<SettingsActionResult>
  onClose(): void
}

const cropSize = 236
const previewSize = 148

function PresetPicture({ id, size }: { id: PresetAvatarId; size: number }) {
  const preset = presetAvatars.find((candidate) => candidate.id === id)
  if (!preset) return null
  return (
    <span className="account-preset-picture" style={{ width: size, height: size, background: preset.background }}>
      <img src={preset.imageUrl} {...fitPreset(preset, size)} alt="" />
    </span>
  )
}

/** 读成 data 地址再显示：正式窗口的页面限制里没有放行 blob 地址。 */
function readImageUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('unreadable image'))
    reader.onerror = () => reject(reader.error ?? new Error('unreadable image'))
    reader.readAsDataURL(file)
  })
}

export function AvatarDialog({ name, current, initialPhoto, onSave, onClose }: AvatarDialogProps) {
  const [draft, setDraft] = useState<Draft>(current)
  const currentAvatar = useRef(current)
  currentAvatar.current = current
  const [failure, setFailure] = useState<string>()
  const [dropping, setDropping] = useState(false)
  const [grabbing, setGrabbing] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const { pending, run } = useSettingsAction()
  /** 正在存的那一张不能再改。按钮靠 `pending` 置灰，拖动、滚轮、拖进来和选文件的窗口靠它挡。 */
  const saving = useRef(false)

  function replaceDraft(next: Draft) {
    setDraft(next)
    setFailure(undefined)
  }

  function chooseFile(file: File | undefined, crop?: AvatarCrop) {
    if (!file || saving.current) return
    const problem = findAvatarFileProblem(file)
    if (problem) setFailure(problem)
    else replaceDraft({ kind: 'photo', file, imageUrl: null, size: null, crop: crop ?? initialCrop })
  }

  useEffect(() => {
    if (initialPhoto) chooseFile(initialPhoto.file, initialPhoto.crop)
    // 只在打开的那一刻用一次；开着的时候外面再传进来新的也不替换客户正在调的这一张。
  }, [])

  const photo = draft.kind === 'photo' ? draft : null
  const photoFile = photo?.file

  useEffect(() => {
    if (!photoFile) return undefined
    let current = true
    function giveUp() {
      if (!current) return
      replaceDraft(currentAvatar.current)
      setFailure('图片无法读取，请更换图片')
    }
    readImageUrl(photoFile).then((imageUrl) => {
      if (current) setDraft((now) => now.kind === 'photo' && now.file === photoFile ? { ...now, imageUrl } : now)
    }, giveUp)
    return () => {
      current = false
    }
  }, [photoFile])

  const changed = draft.kind === 'photo' ? draft.size !== null : draft.kind !== current.kind || (draft.kind === 'preset' && current.kind === 'preset' && draft.id !== current.id)

  function changeCrop(change: (size: ImageSize, crop: AvatarCrop) => AvatarCrop) {
    if (saving.current) return
    setDraft((now) => now.kind === 'photo' && now.size ? { ...now, crop: change(now.size, now.crop) } : now)
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    if (!photo?.size || saving.current || event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const box = handle.getBoundingClientRect().width || cropSize
    let lastX = event.clientX
    let lastY = event.clientY
    function move(moved: globalThis.PointerEvent) {
      const deltaX = (moved.clientX - lastX) / box
      const deltaY = (moved.clientY - lastY) / box
      lastX = moved.clientX
      lastY = moved.clientY
      changeCrop((size, crop) => moveCrop(size, crop, deltaX, deltaY))
    }
    function stop() {
      handle.removeEventListener('pointermove', move)
      setGrabbing(false)
    }
    handle.focus({ preventScroll: true })
    handle.setPointerCapture(event.pointerId)
    handle.addEventListener('pointermove', move)
    handle.addEventListener('lostpointercapture', stop, { once: true })
    setGrabbing(true)
  }

  function moveByKey(event: KeyboardEvent<HTMLDivElement>) {
    const steps: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [-.03, 0], ArrowRight: [.03, 0], ArrowUp: [0, -.03], ArrowDown: [0, .03] }
    const step = steps[event.key]
    if (!step) return
    event.preventDefault()
    changeCrop((size, crop) => moveCrop(size, crop, step[0], step[1]))
  }

  async function save() {
    const choice: AvatarChoice | null = draft.kind === 'photo' ? { kind: 'photo', file: draft.file, crop: draft.crop } : draft.kind === 'image' ? null : draft
    if (!choice || saving.current) return
    setFailure(undefined)
    saving.current = true
    const result = await run(() => onSave(choice))
    saving.current = false
    if (!result) return
    if (result.ok) onClose()
    else setFailure(result.message)
  }

  const dropHandlers = {
    onDragOver(event: DragEvent) {
      event.preventDefault()
      setDropping(!saving.current)
    },
    onDragLeave() {
      setDropping(false)
    },
    onDrop(event: DragEvent) {
      event.preventDefault()
      setDropping(false)
      chooseFile(event.dataTransfer.files[0])
    },
  }
  const placed = photo?.size ? placeCrop(photo.size, photo.crop, cropSize) : null

  return (
    <SettingsSubdialog
      label="更换头像"
      width={640}
      top={206}
      className="account-avatar-dialog"
      onClose={onClose}
      footer={<div className="account-avatar-footer"><span>头像仅保存在本机</span><Button variant="quiet" onClick={onClose}>取消</Button><Button variant="primary" disabled={!changed || pending} onClick={() => void save()}>保存</Button></div>}
    >
      <h2>更换头像</h2>
      <div className="account-avatar-editor">
        {photo
          ? (
            <div
              className={classNames('account-crop', 'photo', grabbing && 'grabbing', dropping && 'dropping')}
              role="img"
              tabIndex={0}
              aria-label="拖动图片调整位置，也可使用方向键"
              onPointerDown={drag}
              onKeyDown={moveByKey}
              onWheel={(event) => changeCrop((size, crop) => zoomCrop(size, crop, crop.zoom * (event.deltaY < 0 ? 1.06 : .94)))}
              {...dropHandlers}
            >
              {photo.imageUrl && <img
                key={photo.imageUrl}
                src={photo.imageUrl}
                alt=""
                draggable={false}
                style={placed ?? { visibility: 'hidden' }}
                onLoad={(event) => {
                  const { naturalWidth: width, naturalHeight: height } = event.currentTarget
                  setDraft((now) => now.kind === 'photo' ? { ...now, size: { width, height }, crop: clampCrop({ width, height }, now.crop) } : now)
                }}
                onError={() => {
                  replaceDraft(current)
                  setFailure('图片已损坏，请更换图片')
                }}
              />}
              <i />
            </div>
          )
          : (
            <div className={classNames('account-crop', dropping && 'dropping')} {...dropHandlers}>
              {draft.kind === 'preset' ? <PresetPicture id={draft.id} size={previewSize} /> : <Avatar name={name} imageUrl={draft.kind === 'image' ? draft.imageUrl : undefined} size={previewSize} />}
            </div>
          )}
        <div className="account-avatar-options">
          {photo && (
            <>
              <div className="account-zoom">
                <Icon name="image" size={15} />
                <input type="range" min={1} max={3} step={.01} aria-label="缩放" disabled={pending} value={photo.crop.zoom} onChange={(event) => {
                  const zoom = Number(event.target.value)
                  changeCrop((size, crop) => zoomCrop(size, crop, zoom))
                }} />
                <Icon name="image" size={22} />
              </div>
              <p>拖动图片调整位置</p>
            </>
          )}
          <Button className="account-upload" variant={photo ? 'plain' : 'primary'} disabled={pending} onClick={() => fileInput.current?.click()}><Icon name="upload" size={17} />{photo ? '重新选择' : '上传图片'}</Button>
          <input
            ref={fileInput}
            hidden
            type="file"
            accept={acceptedAvatarTypes}
            onChange={(event) => {
              chooseFile(event.target.files?.[0])
              // 清掉，不然再选同一张不会有反应。
              event.target.value = ''
            }}
          />
          <FailureLine message={failure} />
          <h3>预设头像</h3>
          <div className="account-presets" role="group" aria-label="预设头像">
            {presetAvatars.map((preset) => (
              <button key={preset.id} type="button" disabled={pending} title={preset.name} aria-label={preset.name} aria-pressed={draft.kind === 'preset' && draft.id === preset.id} style={{ background: preset.background }} onClick={() => replaceDraft({ kind: 'preset', id: preset.id })}>
                <img src={preset.imageUrl} {...fitPreset(preset, 44)} alt="" />
              </button>
            ))}
          </div>
          {draft.kind !== 'initial' && <button type="button" className="xm-link account-use-initial" disabled={pending} onClick={() => replaceDraft({ kind: 'initial' })}><span>使用昵称首字<span>{`“${[...name.trim()][0]?.toUpperCase() ?? ''}”`}</span></span></button>}
        </div>
      </div>
    </SettingsSubdialog>
  )
}
