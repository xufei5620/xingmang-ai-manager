import { useEffect, useRef, type RefObject } from 'react'
import type { WeatherEffect } from './hero-scene'
import { WeatherEngine, weatherHeight, type WeatherStage } from './weather-engine'

interface WeatherLayerProps {
  effect: WeatherEffect | null
  dark: boolean
  composer: RefObject<HTMLElement | null>
  /** 每输入一次加一，积雪跟着抖一下。 */
  typingCount: number
}

function readStage(canvas: HTMLCanvasElement, composer: HTMLElement, dark: boolean): WeatherStage {
  const base = canvas.getBoundingClientRect()
  const box = composer.getBoundingClientRect()
  return { width: base.width, dark, box: { x: box.left - base.left, y: box.top - base.top, width: box.width, height: box.height } }
}

export function WeatherLayer({ effect, dark, composer, typingCount }: WeatherLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const engineRef = useRef<WeatherEngine | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const box = composer.current
    const context = canvas?.getContext('2d')
    if (!canvas || !box || !context || !effect) return undefined
    const engine = new WeatherEngine(effect, readStage(canvas, box, dark))
    engineRef.current = engine
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const scale = Math.min(2, window.devicePixelRatio || 1)
    let frame = 0
    let previous = performance.now()

    function resize() {
      if (!canvas || !box || !context) return
      const stage = readStage(canvas, box, dark)
      canvas.width = Math.round(stage.width * scale)
      canvas.height = weatherHeight * scale
      engine.resize(stage)
      engine.draw(context, scale)
    }

    function tick(now: number) {
      if (!context) return
      if (!document.hidden) {
        engine.step(Math.min(.05, (now - previous) / 1000))
        engine.draw(context, scale)
      }
      previous = now
      frame = requestAnimationFrame(tick)
    }

    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    observer.observe(box)
    if (!still) frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      engineRef.current = null
      context.clearRect(0, 0, canvas.width, canvas.height)
    }
  }, [composer, dark, effect])

  useEffect(() => {
    if (typingCount > 0) engineRef.current?.shake()
  }, [typingCount])

  return <canvas ref={canvasRef} className="home-weather" aria-hidden="true" />
}
