import crane from '../assets/bots/yz_crane_rest.webp?inline'
import mail from '../assets/bots/yz_mail_rest.webp?inline'
import news from '../assets/bots/yz_news_rest.webp?inline'
import owl from '../assets/bots/yz_owl_rest.webp?inline'
import pink from '../assets/bots/yz_pink_rest.webp?inline'
import tidy from '../assets/bots/yz_tidy_rest.webp?inline'
import { fitPreset, presetAvatars, type PresetAvatarId } from '../pages/account/preset-avatars'

const pictures: Readonly<Record<PresetAvatarId, string>> = { owl, crane, pink, mail, news, tidy }
const canvasSize = 256

/** 真的软件里由主进程把选好的头像压成一张图。预览里没有主进程，用一张 SVG 代替。 */
export function buildPresetAvatarUrl(id: PresetAvatarId): string | undefined {
  const preset = presetAvatars.find((candidate) => candidate.id === id)
  if (!preset) return undefined
  const { width, height } = fitPreset(preset, canvasSize)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${canvasSize} ${canvasSize}"><rect width="${canvasSize}" height="${canvasSize}" fill="${preset.background}"/><image href="${pictures[id]}" x="${(canvasSize - width) / 2}" y="${canvasSize * .91 - height}" width="${width}" height="${height}"/></svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}
