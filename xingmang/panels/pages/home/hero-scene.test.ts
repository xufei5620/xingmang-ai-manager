import { describe, expect, it } from 'vitest'
import { resolveFestival, resolveHeroScene, resolveHeroTime, resolveWeatherEffect, weeklyScenes } from './hero-scene'
import type { HeroPreferences } from './types'

const preferences: HeroPreferences = { choice: 'auto', followTime: true, followWeather: true, followFestivals: true, city: '杭州' }

function sceneAt(now: Date, change: Partial<HeroPreferences> = {}, dark = false) {
  return resolveHeroScene({ now, preferences: { ...preferences, ...change }, weather: 'clear', dark })
}

describe('hero scene', () => {
  it('shows a different picture on each day of the week', () => {
    // 2026-12-14 是周一。
    const week = Array.from({ length: 7 }, (_, index) => sceneAt(new Date(2026, 11, 14 + index, 12)).scene)
    expect(week).toEqual(weeklyScenes)
    expect(new Set(week).size).toBe(7)
  })

  it('follows the time of day at each boundary', () => {
    expect([4, 5, 7, 8, 16, 17, 18, 19].map((hour) => resolveHeroTime(new Date(2026, 5, 1, hour)))).toEqual(['night', 'dawn', 'dawn', 'day', 'day', 'dusk', 'dusk', 'night'])
  })

  it('recognizes solar and lunar festivals on the right days only', () => {
    expect(resolveFestival(new Date(2026, 11, 23))).toBeUndefined()
    expect(resolveFestival(new Date(2026, 11, 24))).toBe('christmas')
    expect(resolveFestival(new Date(2026, 11, 26))).toBeUndefined()
    expect(resolveFestival(new Date(2027, 0, 1))).toBe('new-year')
    expect(resolveFestival(new Date(2027, 1, 6))).toBe('spring-festival')
    expect(resolveFestival(new Date(2028, 1, 6))).toBeUndefined()
    expect(resolveFestival(new Date(2027, 8, 15))).toBe('mid-autumn')
  })

  it('keeps the chosen picture and ignores time, weather and festivals once they are turned off', () => {
    const scene = resolveHeroScene({
      now: new Date(2026, 11, 25, 22),
      preferences: { ...preferences, choice: 'kites', followTime: false, followWeather: false, followFestivals: false },
      weather: 'rain',
      dark: false,
    })
    expect(scene).toEqual({ scene: 'kites', time: 'day', weather: 'clear', festival: undefined })
    expect(resolveWeatherEffect(scene)).toBeNull()
  })

  it('always uses the night picture in dark mode so the text stays readable', () => {
    expect(sceneAt(new Date(2026, 5, 1, 12), { followTime: false }, true).time).toBe('night')
  })

  it('falls back to the daily picture when the uploaded one is gone', () => {
    expect(sceneAt(new Date(2026, 11, 14, 12), { choice: 'custom' }).scene).toBe('origami-birds')
    expect(sceneAt(new Date(2026, 11, 14, 12), { choice: 'custom', customUrl: 'blob:1' })).toMatchObject({ scene: 'custom', customUrl: 'blob:1' })
  })

  it('shows fireworks only on new year night', () => {
    expect(resolveWeatherEffect({ scene: 'kites', time: 'night', weather: 'clear', festival: 'new-year' })).toBe('fireworks')
    expect(resolveWeatherEffect({ scene: 'sunrise', time: 'day', weather: 'rain', festival: 'new-year' })).toBe('rain')
  })
})
