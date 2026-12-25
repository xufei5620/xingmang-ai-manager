import type { HeroFestival, HeroPreferences, HeroScene, HeroSceneId, HeroTime, HeroWeather } from './types'

interface SceneLayout {
  name: string
  /** 以下四个数按主面板 1196 宽时量的，界面上按宽度等比放大缩小。 */
  imageWidth: number
  offsetX: number
  offsetY: number
  fadeEnd: number
}

export const sceneLayouts: Readonly<Record<HeroSceneId, SceneLayout>> = {
  'origami-birds': { name: '折纸鸟', imageWidth: 1500, offsetX: -134, offsetY: -78, fadeEnd: 537 },
  'paper-planes': { name: '纸飞机', imageWidth: 1330, offsetX: -60, offsetY: 0, fadeEnd: 484 },
  cranes: { name: '白鹤', imageWidth: 1360, offsetX: -60, offsetY: 0, fadeEnd: 494 },
  kites: { name: '纸鸢', imageWidth: 1360, offsetX: -60, offsetY: -10, fadeEnd: 484 },
  sunset: { name: '晚霞', imageWidth: 1196, offsetX: 0, offsetY: -25, fadeEnd: 537 },
  balloons: { name: '热气球', imageWidth: 1330, offsetX: -20, offsetY: 0, fadeEnd: 484 },
  sunrise: { name: '日出', imageWidth: 1300, offsetX: -60, offsetY: -11, fadeEnd: 537 },
}

/** 周一到周日各一张。 */
export const weeklyScenes: ReadonlyArray<HeroSceneId> = ['origami-birds', 'paper-planes', 'cranes', 'kites', 'sunset', 'balloons', 'sunrise']

interface FestivalRange {
  festival: HeroFestival
  /** 公历每年都一样的写月日，跟着农历走的写到具体哪一年。 */
  from: number
  to: number
}

const festivalRanges: ReadonlyArray<FestivalRange> = [
  { festival: 'christmas', from: 1224, to: 1225 },
  { festival: 'new-year', from: 101, to: 101 },
  { festival: 'spring-festival', from: 20270205, to: 20270211 },
  { festival: 'mid-autumn', from: 20270915, to: 20270915 },
  { festival: 'spring-festival', from: 20280125, to: 20280131 },
  { festival: 'mid-autumn', from: 20281003, to: 20281003 },
]

export function resolveFestival(date: Date): HeroFestival | undefined {
  const monthDay = (date.getMonth() + 1) * 100 + date.getDate()
  const fullDate = date.getFullYear() * 10_000 + monthDay
  return festivalRanges.find(({ from, to }) => {
    const value = from > 10_000 ? fullDate : monthDay
    return value >= from && value <= to
  })?.festival
}

export function resolveHeroTime(date: Date): HeroTime {
  const hour = date.getHours()
  if (hour < 5 || hour >= 19) return 'night'
  if (hour < 8) return 'dawn'
  return hour < 17 ? 'day' : 'dusk'
}

interface HeroSceneInput {
  now: Date
  preferences: HeroPreferences
  weather: HeroWeather
  dark: boolean
}

export function resolveHeroScene({ now, preferences, weather, dark }: HeroSceneInput): HeroScene {
  const festival = preferences.followFestivals ? resolveFestival(now) : undefined
  const time = dark ? 'night' : preferences.followTime ? resolveHeroTime(now) : 'day'
  const base = { time, festival, weather: preferences.followWeather ? weather : 'clear' } as const
  if (festival === 'spring-festival' || (festival === 'mid-autumn' && time === 'night')) return { ...base, scene: 'sunset' }
  if (festival === 'new-year' && time !== 'night') return { ...base, scene: 'sunrise' }
  if (preferences.choice === 'custom' && preferences.customUrl) return { ...base, scene: 'custom', customUrl: preferences.customUrl }
  const weekday = (now.getDay() + 6) % 7
  const chosen = preferences.choice === 'auto' || preferences.choice === 'custom' ? undefined : preferences.choice
  return { ...base, scene: chosen ?? weeklyScenes[weekday] ?? 'origami-birds' }
}

export type WeatherEffect = 'snow' | 'rain' | 'fireworks' | 'petals'

export function resolveWeatherEffect({ festival, time, weather }: HeroScene): WeatherEffect | null {
  if (festival === 'new-year' && time === 'night') return 'fireworks'
  if (festival === 'spring-festival') return 'petals'
  if (festival === 'christmas' || weather === 'snow') return 'snow'
  return weather === 'rain' ? 'rain' : null
}
