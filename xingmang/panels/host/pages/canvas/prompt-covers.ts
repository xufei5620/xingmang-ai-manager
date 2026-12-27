import roundStage from '../../../assets/canvas/samples/f-shoe2.webp'
import potteryStudio from '../../../assets/canvas/samples/p-hero.webp'
import summerOrange from '../../../assets/canvas/samples/perfume.webp'
import creamCake from '../../../assets/canvas/samples/s-cake.webp'
import seaArch from '../../../assets/canvas/samples/s-hero.webp'
import eveningRoom from '../../../assets/canvas/samples/s-room.webp'
import powderBurst from '../../../assets/canvas/samples/s-shoe.webp'
import waterSplash from '../../../assets/canvas/samples/s-skin.webp'
import stoneDew from '../../../assets/canvas/samples/s-skin2.webp'
import sandShadow from '../../../assets/canvas/samples/s-skin3.webp'
import skyArch from '../../../assets/canvas/samples/s-skin4.webp'
import matchaLatte from '../../../assets/canvas/samples/s-tea.webp'

/** 有配图的那几条，编号见 electron/canvas-projects/canvas-prompt-catalog.ts。没有的卡片上直接写那段话。 */
export const promptCovers: Readonly<Record<string, string | undefined>> = {
  'product-round-stage': roundStage,
  'product-water-splash': waterSplash,
  'product-sand-shadow': sandShadow,
  'product-sky-arch': skyArch,
  'product-stone-dew': stoneDew,
  'poster-summer-orange': summerOrange,
  'poster-powder-burst': powderBurst,
  'scene-evening-room': eveningRoom,
  'scene-sea-arch': seaArch,
  'scene-pottery-studio': potteryStudio,
  'food-cream-cake': creamCake,
  'food-matcha-latte': matchaLatte,
}
