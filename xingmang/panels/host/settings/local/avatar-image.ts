import type { UiAvatar } from '../../../../core/avatar-contract'
import { placeCrop, type AvatarCrop } from '../../../pages/account/avatar-crop'
import type { AvatarChoice } from '../../../pages/account/AvatarDialog'
import { fitPreset, presetAvatars, type PresetAvatarId } from '../../../pages/account/preset-avatars'

const avatarSize = 256

function createDrawing(): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas')
  canvas.width = avatarSize
  canvas.height = avatarSize
  const context = canvas.getContext('2d')
  if (!context) throw new Error('canvas is unavailable')
  context.imageSmoothingQuality = 'high'
  return { canvas, context }
}

const presetUrls = new Map<PresetAvatarId, Promise<string>>()

async function drawPreset(id: PresetAvatarId): Promise<string> {
  const preset = presetAvatars.find((candidate) => candidate.id === id)
  if (!preset) throw new Error('unknown preset avatar')
  const picture = new Image()
  picture.src = preset.imageUrl
  await picture.decode()
  const { canvas, context } = createDrawing()
  const { width, height } = fitPreset(preset, avatarSize)
  context.fillStyle = preset.background
  context.fillRect(0, 0, avatarSize, avatarSize)
  context.drawImage(picture, (avatarSize - width) / 2, avatarSize * .91 - height, width, height)
  return canvas.toDataURL('image/png')
}

/** 头像要显示的图。名字首字没有图；预设的画一次就记着，画不出来退回名字首字。 */
export async function buildAvatarUrl(avatar: UiAvatar): Promise<string | undefined> {
  if (avatar.kind === 'initial') return undefined
  if (avatar.kind === 'image') return avatar.imageUrl
  const drawing = presetUrls.get(avatar.id) ?? drawPreset(avatar.id)
  presetUrls.set(avatar.id, drawing)
  try {
    return await drawing
  } catch {
    presetUrls.delete(avatar.id)
    return undefined
  }
}

async function cropPhoto(file: File, crop: AvatarCrop): Promise<string> {
  const bitmap = await createImageBitmap(file)
  try {
    const { canvas, context } = createDrawing()
    const placed = placeCrop(bitmap, crop, avatarSize)
    // 透明的地方垫白，深色界面上看着才跟裁剪时一样。
    context.fillStyle = '#fff'
    context.fillRect(0, 0, avatarSize, avatarSize)
    context.drawImage(bitmap, placed.left - placed.width / 2, placed.top - placed.height / 2, placed.width, placed.height)
    return canvas.toDataURL('image/png')
  } finally {
    bitmap.close()
  }
}

/** 照片在这里裁成固定大小，主进程收到后还会重新压一遍。读不了的图抛错。 */
export async function toAvatar(choice: AvatarChoice): Promise<UiAvatar> {
  return choice.kind === 'photo' ? { kind: 'image', imageUrl: await cropPhoto(choice.file, choice.crop) } : choice
}
