import type { HeroScene } from '../pages/home/types'

/** 首页大图平时跟着日期和天气变，比对时要钉住同一张。 */
export const weekday = { time: 'day', weather: 'clear', festival: undefined } as const
export const monday: Partial<HeroScene> = { ...weekday, scene: 'origami-birds' }
