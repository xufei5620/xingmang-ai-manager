import wordmark from '../../assets/brand/wordmark-white.svg'
import { sceneImages } from '../home/scene-images'
import type { HeroSceneId } from '../home/types'
import type { QrModules } from './types'

export const inviteTextLimit = 16
export const defaultInviteText = '想做什么，交给星芒'

/** 每张背景最好看的那一截在哪，界面稿定的，占多出来那部分的百分之几。 */
export const inviteBackgrounds: ReadonlyArray<{ id: HeroSceneId; label: string; focusPercent: number }> = [
  { id: 'origami-birds', label: '折纸鸟', focusPercent: 92 },
  { id: 'paper-planes', label: '纸飞机', focusPercent: 70 },
  { id: 'cranes', label: '白鹤', focusPercent: 74 },
  { id: 'kites', label: '纸鸢', focusPercent: 72 },
  { id: 'sunset', label: '晚霞', focusPercent: 60 },
  { id: 'balloons', label: '热气球', focusPercent: 30 },
  { id: 'sunrise', label: '日出', focusPercent: 60 },
]

export const uploadTypes = ['image/png', 'image/jpeg', 'image/webp']

/** 自己选的背景为什么用不了。空文件也有扩展名，不先说清楚就只剩一块空白。 */
export function findUploadProblem({ type, size }: Pick<File, 'type' | 'size'>): string | undefined {
  if (!uploadTypes.includes(type)) return '请选择 PNG、JPG 或 WebP 图片'
  return size === 0 ? '图片是空文件，没有内容，请更换图片' : undefined
}

export type InviteBackground = { kind: 'scene'; id: HeroSceneId } | { kind: 'custom'; url: string }

export function backgroundPicture(background: InviteBackground): { url: string; focusPercent: number } {
  if (background.kind === 'custom') return { url: background.url, focusPercent: 50 }
  return {
    url: sceneImages[background.id].day,
    focusPercent: inviteBackgrounds.find(({ id }) => id === background.id)?.focusPercent ?? 50,
  }
}

/** 一行里连着的深色格子合成一段，图形小，放大也不会有缝。 */
export function qrPath({ size, modules }: QrModules): string {
  let path = ''
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      if (modules[row * size + column] !== '1') continue
      const start = column
      while (column + 1 < size && modules[row * size + column + 1] === '1') column += 1
      path += `M${start} ${row}h${column - start + 1}v1h${start - column - 1}z`
    }
  }
  return path
}

/** 跟 CSS 的 cover 一样铺满，横向按 focusPercent 取哪一截。 */
export function coverPlacement(image: { width: number; height: number }, box: { width: number; height: number }, focusPercent: number) {
  const scale = Math.max(box.width / image.width, box.height / image.height)
  const width = image.width * scale
  const height = image.height * scale
  return { x: (box.width - width) * focusPercent / 100, y: (box.height - height) / 2, width, height }
}

const card = { width: 326, height: 512 }
/** 发到聊天里放大看也清楚。 */
const pixelScale = 3

async function loadImage(url: string): Promise<HTMLImageElement> {
  const image = new Image()
  image.src = url
  await image.decode()
  return image
}

function wrapText(context: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines = ['']
  for (const character of text) {
    const last = lines.length - 1
    if (lines[last] && context.measureText(lines[last] + character).width > width) lines.push(character)
    else lines[last] += character
  }
  return lines
}

export interface InviteImageContent {
  background: InviteBackground
  text: string
  name: string
  avatarUrl?: string
  code: string
  qr: QrModules
}

/** 把屏幕上那张邀请图片原样画成 PNG。画的位置跟 invite.css 里的 .invite-card 是同一套数。 */
export async function drawInviteImage({ background, text, name, avatarUrl, code, qr }: InviteImageContent): Promise<Blob> {
  const picture = backgroundPicture(background)
  const [backgroundImage, wordmarkImage, avatarImage] = await Promise.all([
    loadImage(picture.url), loadImage(wordmark), avatarUrl ? loadImage(avatarUrl) : null, document.fonts.ready,
  ])
  const canvas = document.createElement('canvas')
  canvas.width = card.width * pixelScale
  canvas.height = card.height * pixelScale
  const context = canvas.getContext('2d')
  if (!context) throw new Error('这张图片暂时画不出来')
  context.scale(pixelScale, pixelScale)
  context.imageSmoothingQuality = 'high'
  const placed = coverPlacement({ width: backgroundImage.naturalWidth, height: backgroundImage.naturalHeight }, card, picture.focusPercent)
  context.drawImage(backgroundImage, placed.x, placed.y, placed.width, placed.height)
  const shade = context.createLinearGradient(0, 0, 0, card.height * .46)
  shade.addColorStop(0, '#0a2c6540')
  shade.addColorStop(1, '#0a2c6500')
  context.fillStyle = shade
  context.fillRect(0, 0, card.width, card.height)

  const wordmarkHeight = 25
  context.drawImage(wordmarkImage, 15, 18, wordmarkImage.naturalWidth / wordmarkImage.naturalHeight * wordmarkHeight, wordmarkHeight)

  const family = "'Inter Variable', Inter, 'Noto Sans SC Variable', 'Noto Sans SC', sans-serif"
  context.textBaseline = 'middle'
  context.fillStyle = '#fff'
  context.font = `600 24px ${family}`
  context.shadowColor = '#0c1a3366'
  context.shadowBlur = 12 * pixelScale
  context.shadowOffsetY = 2 * pixelScale
  wrapText(context, text, card.width - 36).forEach((line, index) => context.fillText(line, 18, 58 + 32.64 * (index + .5)))
  context.shadowColor = 'transparent'

  const panel = { x: 12, y: card.height - 12 - 118, width: card.width - 24, height: 118 }
  context.fillStyle = '#fffffff5'
  context.beginPath()
  context.roundRect(panel.x, panel.y, panel.width, panel.height, 14)
  context.fill()

  const avatar = { x: panel.x + 14, y: panel.y + 21, size: 30 }
  const center = { x: avatar.x + avatar.size / 2, y: avatar.y + avatar.size / 2 }
  context.save()
  context.beginPath()
  context.arc(center.x, center.y, avatar.size / 2, 0, Math.PI * 2)
  context.clip()
  if (avatarImage) {
    const fitted = coverPlacement({ width: avatarImage.naturalWidth, height: avatarImage.naturalHeight }, { width: avatar.size, height: avatar.size }, 50)
    context.drawImage(avatarImage, avatar.x + fitted.x, avatar.y + fitted.y, fitted.width, fitted.height)
  } else {
    context.fillStyle = '#e6eef8'
    context.fillRect(avatar.x, avatar.y, avatar.size, avatar.size)
    context.fillStyle = '#12294d'
    context.font = `600 14px ${family}`
    context.textAlign = 'center'
    context.fillText([...name][0]?.toUpperCase() ?? '', center.x, center.y + 1)
    context.textAlign = 'left'
  }
  context.restore()

  const qrSize = 92
  const textRight = panel.x + panel.width - 13 - qrSize - 10
  context.fillStyle = '#16243d'
  context.font = `600 15px ${family}`
  let shownName = name
  while (shownName && context.measureText(shownName).width > textRight - avatar.x - 38) shownName = [...shownName].slice(0, -1).join('')
  context.fillText(shownName === name ? name : `${[...shownName].slice(0, -1).join('')}…`, avatar.x + 38, center.y)
  context.font = `400 12px ${family}`
  context.fillText('邀请您使用星芒 AI', avatar.x, panel.y + 67)
  context.fillStyle = '#5b6a85'
  context.fillText(`邀请码 ${code}`, avatar.x, panel.y + 86)

  context.save()
  context.translate(panel.x + panel.width - 13 - qrSize, panel.y + 13)
  context.scale(qrSize / qr.size, qrSize / qr.size)
  context.fillStyle = '#14284a'
  context.fill(new Path2D(qrPath(qr)))
  context.restore()

  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('这张图片暂时画不出来')), 'image/png'))
}
