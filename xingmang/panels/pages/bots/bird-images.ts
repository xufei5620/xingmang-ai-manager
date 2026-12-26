import type { CompanionAvatar } from '../../../core/companion-contract'
import craneFly from '../../assets/bots/yz_crane_fly.webp'
import craneHold from '../../assets/bots/yz_crane_hold.webp'
import craneRest from '../../assets/bots/yz_crane_rest.webp'
import mailFly from '../../assets/bots/yz_mail_fly.webp'
import mailHold from '../../assets/bots/yz_mail_hold.webp'
import mailRest from '../../assets/bots/yz_mail_rest.webp'
import newsFly from '../../assets/bots/yz_news_fly.webp'
import newsHold from '../../assets/bots/yz_news_hold.webp'
import newsRest from '../../assets/bots/yz_news_rest.webp'
import owlFly from '../../assets/bots/yz_owl_fly.webp'
import owlHold from '../../assets/bots/yz_owl_hold.webp'
import owlRest from '../../assets/bots/yz_owl_rest.webp'
import pinkFly from '../../assets/bots/yz_pink_fly.webp'
import pinkHold from '../../assets/bots/yz_pink_hold.webp'
import pinkRest from '../../assets/bots/yz_pink_rest.webp'
import tidyFly from '../../assets/bots/yz_tidy_fly.webp'
import tidyHold from '../../assets/bots/yz_tidy_hold.webp'
import tidyRest from '../../assets/bots/yz_tidy_rest.webp'
import type { BirdPose } from './bot-state'

export interface BirdImage {
  readonly url: string
  readonly width: number
  readonly height: number
}

/** 宽高是画面里原大时的尺寸，图片本身大约是它的三倍，高分屏上也清楚。 */
export const birdImages: Readonly<Record<CompanionAvatar, Readonly<Record<BirdPose, BirdImage>>>> = {
  mail: { rest: { url: mailRest, width: 83, height: 100 }, fly: { url: mailFly, width: 136, height: 114 }, hold: { url: mailHold, width: 114, height: 101 } },
  news: { rest: { url: newsRest, width: 86, height: 112 }, fly: { url: newsFly, width: 128, height: 104 }, hold: { url: newsHold, width: 111, height: 112 } },
  tidy: { rest: { url: tidyRest, width: 77, height: 86 }, fly: { url: tidyFly, width: 119, height: 90 }, hold: { url: tidyHold, width: 101, height: 86 } },
  owl: { rest: { url: owlRest, width: 71, height: 100 }, fly: { url: owlFly, width: 118, height: 92 }, hold: { url: owlHold, width: 83, height: 101 } },
  crane: { rest: { url: craneRest, width: 96, height: 150 }, fly: { url: craneFly, width: 163, height: 146 }, hold: { url: craneHold, width: 118, height: 151 } },
  pink: { rest: { url: pinkRest, width: 74, height: 74 }, fly: { url: pinkFly, width: 103, height: 85 }, hold: { url: pinkHold, width: 91, height: 74 } },
}
