import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { classNames } from '../../ui/class-names'
import { ChristmasLights, Lanterns } from './HeroDecorations'
import { sceneLayouts } from './hero-scene'
import { sceneImages } from './scene-images'
import type { HeroScene } from './types'

const timeGradients = {
  dawn: 'linear-gradient(180deg, #7f97e6 0%, #f0b7b4 52%, #ffdcb8 92%)',
  dusk: 'linear-gradient(180deg, #8c8fe0 0%, #d9a3b8 44%, #ffb98a 86%)',
} as const
const festivalGradient = 'linear-gradient(180deg, #8d1230d9 0%, #c42a2ad9 46%, #f0913fd9 80%)'
const customGradient = 'linear-gradient(#0b1f4470, #0b1f4414 60%)'

/** 界面稿按主面板 1196 宽画。换了宽度，画面和它上面的装饰一起等比变。 */
function scaled(pixels: number): string {
  return `calc(${pixels} / 1196 * 100cqi)`
}

function weatherFilter({ weather, time }: HeroScene): string {
  const night = time === 'night'
  if (weather === 'rain') return night ? 'saturate(.7) brightness(.8)' : 'saturate(.5) brightness(.86)'
  return weather === 'snow' && !night ? 'saturate(.72) brightness(.97)' : 'none'
}

export function heroImageStyle(scene: HeroScene, dark: boolean): CSSProperties {
  const custom = scene.scene === 'custom'
  const springFestival = scene.festival === 'spring-festival'
  const layout = sceneLayouts[scene.scene === 'custom' ? 'origami-birds' : scene.scene]
  const tinted = !dark && (scene.time !== 'day' || springFestival)
  const fadeEnd = custom ? 500 : tinted ? Math.min(456, layout.fadeEnd) : layout.fadeEnd
  const gradient = springFestival
    ? festivalGradient
    : custom ? customGradient
      : scene.time === 'dawn' || scene.time === 'dusk' ? timeGradients[scene.time] : null
  const images = scene.scene === 'custom' ? null : sceneImages[scene.scene]
  const url = images ? (scene.time === 'night' || springFestival ? images.night : images.day) : scene.customUrl ?? ''
  const size = custom ? 'cover' : `${scaled(layout.imageWidth)} auto`
  const position = custom ? '50% 40%' : `${scaled(layout.offsetX)} ${scaled(layout.offsetY)}`
  // 大屏上画面放大，但渐隐的位置不能一直往下推，不然会垫到下面的标题。
  const end = `min(${scaled(fadeEnd)}, ${Math.round(fadeEnd * 1.12)}px)`
  const mask = `linear-gradient(#000 calc(${end} - ${scaled(190)}), #0000 ${end})`
  return {
    backgroundImage: gradient ? `${gradient}, url("${url}")` : `url("${url}")`,
    backgroundRepeat: 'no-repeat',
    backgroundSize: gradient ? `100% 100%, ${size}` : size,
    backgroundPosition: gradient ? `0 0, ${position}` : position,
    backgroundBlendMode: springFestival ? 'color, normal' : gradient && !custom ? 'multiply, normal' : 'normal',
    filter: weatherFilter(scene),
    maskImage: mask,
  }
}

function sceneKey(scene: HeroScene): string {
  return [scene.scene, scene.customUrl ?? '', scene.time, scene.weather, scene.festival === 'spring-festival'].join('|')
}

/** 换画面时新的一张盖在旧的上面淡入，中间不会露白。 */
export function HeroBackground({ scene, dark }: { scene: HeroScene; dark: boolean }) {
  const key = `${sceneKey(scene)}|${dark}`
  const [layers, setLayers] = useState([{ key, scene, dark }])
  const latest = useRef(key)

  useEffect(() => {
    if (latest.current === key) return undefined
    latest.current = key
    setLayers((current) => [...current.slice(-1), { key, scene, dark }])
    const timer = window.setTimeout(() => setLayers((current) => current.slice(-1)), 780)
    return () => window.clearTimeout(timer)
  }, [dark, key, scene])

  return (
    <div className="home-hero" aria-hidden="true">
      {layers.map((layer, index) => (
        <div key={layer.key} className={classNames('home-hero-image', index > 0 && 'entering')} style={heroImageStyle(layer.scene, layer.dark)} />
      ))}
      {scene.festival === 'mid-autumn' && scene.time === 'night' && <div className="home-moon" />}
      {scene.festival === 'christmas' && <ChristmasLights />}
      {scene.festival === 'spring-festival' && <Lanterns />}
    </div>
  )
}
