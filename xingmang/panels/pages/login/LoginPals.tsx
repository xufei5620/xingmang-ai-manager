import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import loginDay from '../../assets/login/login_day.jpg'
import loginNight from '../../assets/login/login_night.jpg'
import lpBlue from '../../assets/login/lp_blue.webp'
import lpCoral from '../../assets/login/lp_coral.webp'
import lpGold from '../../assets/login/lp_gold.webp'
import lpNavy from '../../assets/login/lp_navy.webp'
import symbolDark from '../../assets/brand/symbol-dark.svg'
import wordmarkWhite from '../../assets/brand/wordmark-white.svg'
import type { LoginPalMood } from './types'

interface PalSpec {
  readonly key: 'blue' | 'gold' | 'navy' | 'coral'
  readonly x: number
  readonly b: number
  readonly w: number
  readonly h: number
  readonly ey: number
  readonly gp: number
  readonly r: number
  readonly lk: 0 | 1
  readonly sk: number
}

interface PalAim {
  readonly x: number
  readonly y: number
  readonly k: number
  readonly shut: boolean
  readonly h: number
}

interface PalState {
  x: number
  y: number
  k: number
  h: number
}

export const palSpecs: ReadonlyArray<PalSpec> = [
  { key: 'blue', x: 352, b: 862, w: 161.5, h: 520, ey: 0.212, gp: 29, r: 14, lk: 1, sk: 6 },
  { key: 'gold', x: 676, b: 856, w: 239.5, h: 290, ey: 0.345, gp: 37, r: 9.5, lk: 0, sk: 5 },
  { key: 'navy', x: 508, b: 864, w: 244.5, h: 370, ey: 0.292, gp: 37, r: 10.5, lk: 0, sk: 5 },
  { key: 'coral', x: 190, b: 868, w: 262, h: 250, ey: 0.395, gp: 42, r: 14.5, lk: 1, sk: 4 },
]

const palImages: Readonly<Record<PalSpec['key'], string>> = {
  blue: lpBlue,
  gold: lpGold,
  navy: lpNavy,
  coral: lpCoral,
}

function palEyeY(spec: PalSpec): number {
  return spec.b - spec.h + spec.h * spec.ey
}

function lerp(from: number, to: number, factor: number): number {
  return from + (to - from) * factor
}

export function computePalAim(
  spec: PalSpec,
  index: number,
  timeMs: number,
  pointer: { readonly x: number; readonly y: number },
  mood: LoginPalMood,
  focusRect: { readonly x: number; readonly y: number },
  formElement: HTMLElement | null,
  reduced = false,
): PalAim {
  if (mood === 'good') return { x: 0.9, y: -0.3, k: 0.2, shut: false, h: 0 }

  const active = typeof document !== 'undefined' ? document.activeElement : null
  const inForm = Boolean(
    active
    && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
    && formElement?.contains(active),
  )
  const fieldId = typeof HTMLElement !== 'undefined' && active instanceof HTMLElement ? active.dataset.loginField : undefined
  const isPasswordField = Boolean(inForm && (fieldId === 'pwd' || fieldId === 'npw'))
  const isPasswordVisible = isPasswordField && typeof HTMLInputElement !== 'undefined' && active instanceof HTMLInputElement && active.type === 'text'

  if (isPasswordField) {
    if (isPasswordVisible) return { x: -1, y: -0.75, k: -0.9, shut: index === 1 || index === 2, h: 0 }
    const peeking = !reduced && index === 1 && (timeMs % 4200) > 3100
    return peeking
      ? { x: 1, y: 0.05, k: 1, shut: false, h: 18 }
      : { x: -1, y: -0.45 + 0.12 * index, k: -0.6, shut: index !== 0, h: 0 }
  }

  let targetX = pointer.x
  let targetY = pointer.y
  if (inForm && (
    (typeof HTMLInputElement !== 'undefined' && active instanceof HTMLInputElement)
    || (typeof HTMLTextAreaElement !== 'undefined' && active instanceof HTMLTextAreaElement)
  )) {
    targetX = focusRect.x + (fieldId === 'c6' ? Math.min(5, active.value.length) * 62 + 28 : 26 + Math.min(300, active.value.length * 9))
    targetY = focusRect.y
  }

  const dx = targetX - spec.x - 6
  const dy = targetY - palEyeY(spec)
  const distance = Math.hypot(dx, dy) || 1
  const normalized = Math.min(1, distance / 260)
  return {
    x: (dx / distance) * normalized,
    y: (dy / distance) * normalized,
    k: (dx / distance) * normalized * (inForm ? 1 : 0.75),
    shut: false,
    h: inForm && index < 2 ? 14 : 0,
  }
}

const reducedMotionSelector = "[data-reduce-motion='1'], [data-reduce-motion='true'], [data-reduced-motion='true'], [data-system-reduced-motion='true']"
const reducedMotionAttributes = ['data-reduce-motion', 'data-reduced-motion', 'data-system-reduced-motion']

export function readReducedMotion(stage?: HTMLElement | null): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true
  }
  if (stage?.closest?.(reducedMotionSelector)) return true
  if (typeof document !== 'undefined') {
    if (document.documentElement?.matches?.(reducedMotionSelector)) return true
    if (document.body?.matches?.(reducedMotionSelector)) return true
  }
  return false
}

interface LoginPalsProps {
  readonly dark: boolean
  readonly mood: LoginPalMood
  readonly moodTrigger: number
  readonly formRef: RefObject<HTMLFormElement | null>
  readonly activeField?: string
}

export function LoginPals({ dark, mood, moodTrigger, formRef, activeField }: LoginPalsProps) {
  const svgRef = useRef<SVGSVGElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const pointerRef = useRef({ x: 1100, y: 430 })
  const focusRectRef = useRef({ x: 960, y: 430 })
  const moodRef = useRef<{ mode: LoginPalMood; startedAt: number }>({ mode: mood, startedAt: 0 })
  const statesRef = useRef<PalState[]>(palSpecs.map((spec, index) => {
    const initial = computePalAim(spec, index, 0, { x: 1100, y: 430 }, 'free', { x: 960, y: 430 }, null)
    return { x: initial.x, y: initial.y, k: initial.k, h: initial.h }
  }))
  const blinkDeadlinesRef = useRef<number[]>(palSpecs.map((_, index) => 1200 + index * 900))

  useLayoutEffect(() => {
    moodRef.current = {
      mode: mood,
      startedAt: typeof performance !== 'undefined' ? performance.now() : 0,
    }
  }, [mood, moodTrigger])

  function applyPose(timeMs: number, snap: boolean) {
    const svg = svgRef.current
    if (!svg) return
    const stage = rootRef.current
    const reduced = readReducedMotion(stage)
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (stage && typeof HTMLElement !== 'undefined' && active instanceof HTMLElement && formRef.current?.contains(active)) {
      const stageRect = stage.getBoundingClientRect()
      const fieldRect = active.getBoundingClientRect()
      if (stageRect.width > 0) {
        const scale = stageRect.width / 1440
        focusRectRef.current = {
          x: (fieldRect.left - stageRect.left) / scale,
          y: (fieldRect.top + fieldRect.height / 2 - stageRect.top) / scale,
        }
      }
    }

    const elapsed = (timeMs - moodRef.current.startedAt) / 1000
    if (moodRef.current.mode !== 'free' && elapsed > 1.1) {
      moodRef.current.mode = 'free'
    }

    palSpecs.forEach((spec, index) => {
      const group = svg.children[index]
      if (!(group instanceof SVGGElement)) return
      const state = statesRef.current[index]
      const aim = computePalAim(spec, index, timeMs, pointerRef.current, moodRef.current.mode, focusRectRef.current, formRef.current, reduced)
      const factor = snap || reduced ? 1 : 0.13
      state.x = lerp(state.x, aim.x, factor)
      state.y = lerp(state.y, aim.y, factor)
      state.k = lerp(state.k, aim.k, factor)
      state.h = lerp(state.h, aim.h, factor)

      const scaleY = reduced ? 1 : 1 + state.h / spec.h
      const skewX = reduced ? 0 : -state.k * spec.sk
      const shake = moodRef.current.mode === 'bad' && !reduced
        ? Math.sin(elapsed * 34) * 9 * Math.max(0, 1 - elapsed / 0.6)
        : 0
      const jump = moodRef.current.mode === 'good' && !reduced && elapsed < 0.75
        ? -Math.abs(Math.sin((elapsed * 1.5 - index * 0.09) * Math.PI)) * 46
        : 0
      const breath = reduced ? 0 : Math.sin(timeMs / 1500 + index * 1.7) * 0.004

      group.setAttribute(
        'transform',
        `translate(${(spec.x + shake).toFixed(2)} ${(spec.b + jump).toFixed(2)}) skewX(${skewX.toFixed(3)}) scale(1 ${(scaleY + breath).toFixed(4)}) translate(${-spec.x} ${-spec.b})`,
      )
      const face = group.children[1]
      if (face instanceof SVGGElement) {
        face.setAttribute('transform', `translate(${spec.x + state.x * 3} ${palEyeY(spec) + state.y * 2})`)
      }

      if (timeMs > blinkDeadlinesRef.current[index] + 130) {
        blinkDeadlinesRef.current[index] = timeMs + 2200 + ((index * 977 + timeMs) % 2600)
      }
      const shut = aim.shut || (!reduced && timeMs > blinkDeadlinesRef.current[index])
      const pupilRange = spec.lk ? spec.r * 0.44 : spec.r * 0.62

      for (const eye of group.querySelectorAll('[data-pal-eye]')) {
        const pupil = eye.querySelector('[data-pal-pupil]')
        const open = eye.querySelector('[data-pal-open]')
        const closed = eye.querySelector('[data-pal-closed]')
        pupil?.setAttribute('transform', `translate(${(state.x * pupilRange).toFixed(2)} ${(state.y * pupilRange).toFixed(2)})`)
        open?.setAttribute('opacity', shut ? '0' : '1')
        closed?.setAttribute('opacity', shut ? '1' : '0')
      }
    })
  }

  const applyPoseRef = useRef(applyPose)
  applyPoseRef.current = applyPose

  useLayoutEffect(() => {
    applyPose(typeof performance !== 'undefined' ? performance.now() : 0, readReducedMotion(rootRef.current))
  }, [activeField, dark, mood, moodTrigger])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    let frame = 0
    let disposed = false

    function tick(timeMs: number) {
      if (disposed || readReducedMotion(rootRef.current)) {
        frame = 0
        return
      }
      applyPoseRef.current(timeMs, false)
      frame = window.requestAnimationFrame(tick)
    }

    function syncMotionMode() {
      const reduced = readReducedMotion(rootRef.current)
      if (reduced) {
        if (frame) {
          window.cancelAnimationFrame(frame)
          frame = 0
        }
        applyPoseRef.current(typeof performance !== 'undefined' ? performance.now() : 0, true)
        return
      }
      if (!frame && !disposed) {
        frame = window.requestAnimationFrame(tick)
      }
    }

    function handlePointerMove(event: PointerEvent) {
      const stage = rootRef.current
      if (!stage) return
      const rect = stage.getBoundingClientRect()
      if (rect.width <= 0) return
      const scale = rect.width / 1440
      pointerRef.current = {
        x: (event.clientX - rect.left) / scale,
        y: (event.clientY - rect.top) / scale,
      }
      if (readReducedMotion(stage)) {
        applyPoseRef.current(typeof performance !== 'undefined' ? performance.now() : 0, true)
      }
    }

    function handleFormInteraction() {
      if (readReducedMotion(rootRef.current)) {
        applyPoseRef.current(typeof performance !== 'undefined' ? performance.now() : 0, true)
      }
    }

    const mediaQuery = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null
    const observer = typeof MutationObserver === 'function' && typeof document !== 'undefined'
      ? new MutationObserver(syncMotionMode)
      : null
    const inputTypeObserver = typeof MutationObserver === 'function' && formRef.current
      ? new MutationObserver(() => {
          applyPoseRef.current(typeof performance !== 'undefined' ? performance.now() : 0, readReducedMotion(rootRef.current))
        })
      : null

    window.addEventListener('pointermove', handlePointerMove)
    if (typeof document !== 'undefined') {
      document.addEventListener?.('focusin', handleFormInteraction)
      document.addEventListener?.('focusout', handleFormInteraction)
      document.addEventListener?.('input', handleFormInteraction)
    }
    mediaQuery?.addEventListener?.('change', syncMotionMode)
    if (observer) {
      const observed = new Set<Element>()
      for (let node: HTMLElement | null = rootRef.current; node; node = node.parentElement) {
        observed.add(node)
      }
      if (document.documentElement) observed.add(document.documentElement)
      if (document.body) observed.add(document.body)
      for (const target of observed) {
        observer.observe(target, { attributes: true, attributeFilter: reducedMotionAttributes })
      }
    }
    if (inputTypeObserver && formRef.current) {
      inputTypeObserver.observe(formRef.current, { attributes: true, attributeFilter: ['type'], subtree: true })
    }

    syncMotionMode()

    return () => {
      disposed = true
      window.removeEventListener('pointermove', handlePointerMove)
      if (typeof document !== 'undefined') {
        document.removeEventListener?.('focusin', handleFormInteraction)
        document.removeEventListener?.('focusout', handleFormInteraction)
        document.removeEventListener?.('input', handleFormInteraction)
      }
      mediaQuery?.removeEventListener?.('change', syncMotionMode)
      observer?.disconnect()
      inputTypeObserver?.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [formRef])

  const skyImage = dark ? loginNight : loginDay

  return (
    <div ref={rootRef} className="login-backdrop" aria-hidden="true">
      <i className="login-sky" style={{ backgroundImage: `url("${skyImage}")` }} />
      <svg ref={svgRef} className="login-pals" width="832" height="900" viewBox="0 0 832 900">
        {palSpecs.map((spec, index) => {
          const state = statesRef.current[index]
          const pupilRange = spec.lk ? spec.r * 0.44 : spec.r * 0.62
          const closedStroke = spec.key === 'gold' || spec.key === 'navy' ? '#15213a' : '#0f1e3acc'
          return (
            <g
              key={spec.key}
              transform={`translate(${spec.x.toFixed(2)} ${spec.b.toFixed(2)}) skewX(0.000) scale(1 1.0000) translate(${-spec.x} ${-spec.b})`}
            >
              <image
                href={palImages[spec.key]}
                x={spec.x - spec.w / 2}
                y={spec.b - spec.h}
                width={spec.w}
                height={spec.h}
              />
              <g transform={`translate(${spec.x + state.x * 3} ${palEyeY(spec) + state.y * 2})`}>
                {[-spec.gp, spec.gp].map((offsetX) => (
                  <g key={offsetX} data-pal-eye transform={`translate(${offsetX} 0)`}>
                    <g data-pal-open opacity="1">
                      {spec.lk ? (
                        <>
                          <circle r={spec.r} fill="#fff" />
                          <circle
                            r={Number((spec.r * 0.52).toFixed(1))}
                            fill="#0f1e3a"
                            data-pal-pupil
                            transform={`translate(${(state.x * pupilRange).toFixed(2)} ${(state.y * pupilRange).toFixed(2)})`}
                          />
                        </>
                      ) : (
                        <g
                          data-pal-pupil
                          transform={`translate(${(state.x * pupilRange).toFixed(2)} ${(state.y * pupilRange).toFixed(2)})`}
                        >
                          <circle r={spec.r} fill="#15213a" />
                          <circle
                            cx={Number((spec.r * 0.32).toFixed(1))}
                            cy={Number((-spec.r * 0.34).toFixed(1))}
                            r={Number((spec.r * 0.3).toFixed(1))}
                            fill="#fff"
                          />
                        </g>
                      )}
                    </g>
                    <path
                      data-pal-closed
                      d={`M${-spec.r} -1q${spec.r} ${(spec.r * 0.85).toFixed(1)} ${2 * spec.r} 0`}
                      fill="none"
                      stroke={closedStroke}
                      strokeWidth="3.4"
                      strokeLinecap="round"
                      opacity="0"
                    />
                  </g>
                ))}
              </g>
            </g>
          )
        })}
      </svg>
      <i className="login-sky fg" style={{ backgroundImage: `url("${skyImage}")` }} />
      <div className="login-brand">
        <img src={symbolDark} height={50} alt="" />
        <img src={wordmarkWhite} height={37} alt="星芒 AI" />
      </div>
      <h2 className="login-slogan">想做什么，交给星芒</h2>
    </div>
  )
}
