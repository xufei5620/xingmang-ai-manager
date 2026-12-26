import crane from '../../assets/bots/yz_crane_rest.webp'
import mail from '../../assets/bots/yz_mail_rest.webp'
import news from '../../assets/bots/yz_news_rest.webp'
import owl from '../../assets/bots/yz_owl_rest.webp'
import pink from '../../assets/bots/yz_pink_rest.webp'
import tidy from '../../assets/bots/yz_tidy_rest.webp'

export type PresetAvatarId = 'owl' | 'crane' | 'pink' | 'mail' | 'news' | 'tidy'

export interface PresetAvatar {
  id: PresetAvatarId
  name: string
  imageUrl: string
  width: number
  height: number
  background: string
}

export const presetAvatars: ReadonlyArray<PresetAvatar> = [
  { id: 'owl', name: '紫色小鸟', imageUrl: owl, width: 71, height: 100, background: '#ebe1f6' },
  { id: 'crane', name: '白鹤', imageUrl: crane, width: 96, height: 150, background: '#e4eaf1' },
  { id: 'pink', name: '粉色小鸟', imageUrl: pink, width: 74, height: 74, background: '#fde2e1' },
  { id: 'mail', name: '蓝色小鸟', imageUrl: mail, width: 83, height: 100, background: '#dce7fb' },
  { id: 'news', name: '黄色小鸟', imageUrl: news, width: 86, height: 112, background: '#ffeac6' },
  { id: 'tidy', name: '绿色小鸟', imageUrl: tidy, width: 77, height: 86, background: '#dff0df' },
]

/** 鸟在直径 `size` 的圆里画多大：宽不过 76%，高不过 80%。 */
export function fitPreset({ width, height }: Pick<PresetAvatar, 'width' | 'height'>, size: number): { width: number; height: number } {
  const scale = Math.min(size * .76 / width, size * .8 / height)
  return { width: Math.round(width * scale), height: Math.round(height * scale) }
}
