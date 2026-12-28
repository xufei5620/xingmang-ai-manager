import { useEffect, useLayoutEffect, useRef } from 'react'
import blue from '../../assets/login/lp_blue.webp'
import coral from '../../assets/login/lp_coral.webp'
import gold from '../../assets/login/lp_gold.webp'
import navy from '../../assets/login/lp_navy.webp'
import { classNames } from '../../ui/class-names'
import { readReducedMotion, reducedMotionAttributes } from '../../ui/reduced-motion'
import { palSpecs } from '../login/LoginPals'
import { advanceBird, aimBird, hiddenBird, jumpHeight, resolveBirdOffset, type BirdMood, type BirdPose } from './bird-motion'
import './first-run.css'

type PalSpec = (typeof palSpecs)[number]

/** 出来的先后。首页分在标题两侧，按输入框宽度的比例排；对话里挤在卡片右上角，位置是定死的。 */
const birds = ([
  { key: 'coral', image: coral, home: 90, card: 62 },
  { key: 'navy', image: navy, home: 668, card: 242 },
  { key: 'gold', image: gold, home: 182, card: 154 },
  { key: 'blue', image: blue, home: 756, card: 322 },
] as const).flatMap((bird) => {
  const spec = palSpecs.find(({ key }) => key === bird.key)
  return spec ? [{ ...bird, spec }] : []
})

const frameWidth = 160
const birdScale = 0.42
const celebrateMilliseconds = 1700

interface FirstRunBirdsProps {
  /** 出来几只，装得越多越多。 */
  count: number
  mood: BirdMood
  layout: 'home' | 'card'
}

function eyeY(spec: PalSpec): number {
  return spec.b - spec.h + spec.h * spec.ey
}

function readTarget(pointer: { x: number; y: number }): { x: number; y: number } {
  const active = document.activeElement
  if (!(active instanceof HTMLTextAreaElement)) return pointer
  const box = active.getBoundingClientRect()
  return { x: box.left + Math.min(560, active.value.length * 15 + 10), y: box.top + 14 }
}

function BirdEye({ spec, offset }: { spec: PalSpec; offset: number }) {
  const { r } = spec
  return (
    <g data-bird-eye transform={`translate(${offset} 0)`}>
      <g data-bird-open>
        {spec.lk ? <><circle r={r} fill="#fff" /><circle r={r * 0.52} fill="#0f1e3a" data-bird-pupil /></> : (
          <g data-bird-pupil><circle r={r} fill="#15213a" /><circle cx={r * 0.32} cy={-r * 0.34} r={r * 0.3} fill="#fff" /></g>
        )}
      </g>
      <path data-bird-shut d={`M${-r} -1q${r} ${r * 0.85} ${2 * r} 0`} fill="none" stroke={spec.lk ? '#0f1e3acc' : '#15213a'} strokeWidth="3.4" strokeLinecap="round" opacity="0" />
    </g>
  )
}

/** 从输入框或安装卡后面探头的小鸟。只是装饰：不挡点击，读屏软件不念，系统里关了动画就一动不动。 */
export function FirstRunBirds({ count, mood, layout }: FirstRunBirdsProps) {
  const root = useRef<HTMLDivElement>(null)
  const poses = useRef<BirdPose[]>(birds.map(hiddenBird))
  const blinks = useRef(birds.map((_, index) => 900 + index * 700))
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const latest = useRef({ count, mood, since: 0 })

  useLayoutEffect(() => {
    latest.current = { count, mood, since: performance.now() }
  }, [count, mood])

  useEffect(() => {
    let frame = 0
    let leaving = 0

    function paint(time: number, still: boolean): boolean {
      const container = root.current
      if (!container) return false
      const { count: wanted, mood: currentMood, since } = latest.current
      const elapsed = Math.max(0, time - since)
      const leavingNow = currentMood === 'cheer' && elapsed > celebrateMilliseconds
      const target = readTarget(pointer.current ?? { x: window.innerWidth * 0.764, y: window.innerHeight * 0.478 })
      let moving = false
      birds.forEach(({ spec }, index) => {
        const svg = container.children[index]
        const body = svg?.firstElementChild
        const face = body?.children[1]
        if (!svg || !body || !face) return
        const box = svg.getBoundingClientRect()
        const visible = index < wanted && !leavingNow
        const offset = resolveBirdOffset(visible, currentMood)
        const aim = aimBird({ x: box.left + box.width / 2, y: box.top + 48 }, target, currentMood)
        const pose = advanceBird(poses.current[index] ?? hiddenBird(), { ...aim, offset }, visible, still)
        poses.current[index] = pose
        if (visible || Math.abs(pose.offset - offset) > 0.5) moving = true
        const jump = still ? 0 : jumpHeight(currentMood, elapsed / 1000, index)
        body.setAttribute('transform', `translate(${frameWidth / 2} ${(18 + pose.offset - jump).toFixed(2)}) skewX(${still ? 0 : (-pose.lean * 4).toFixed(2)}) scale(${birdScale}) translate(${-spec.x} ${-(spec.b - spec.h)})`)
        face.setAttribute('transform', `translate(${spec.x + pose.x * 3} ${eyeY(spec) + pose.y * 2})`)
        const blinkAt = blinks.current[index] ?? 0
        if (time > blinkAt + 130) blinks.current[index] = time + 2400 + ((index * 877 + time) % 2400)
        const shut = !still && time > (blinks.current[index] ?? 0)
        const range = spec.lk ? spec.r * 0.44 : spec.r * 0.62
        for (const eye of face.children) {
          eye.querySelector('[data-bird-pupil]')?.setAttribute('transform', `translate(${(pose.x * range).toFixed(2)} ${(pose.y * range).toFixed(2)})`)
          eye.querySelector('[data-bird-open]')?.setAttribute('opacity', shut ? '0' : '1')
          eye.querySelector('[data-bird-shut]')?.setAttribute('opacity', shut ? '1' : '0')
        }
      })
      return moving
    }

    function tick(time: number) {
      const still = readReducedMotion(root.current)
      frame = paint(time, still) && !still ? window.requestAnimationFrame(tick) : 0
    }

    function restart() {
      window.cancelAnimationFrame(frame)
      window.clearTimeout(leaving)
      frame = 0
      if (!readReducedMotion(root.current)) {
        frame = window.requestAnimationFrame(tick)
        return
      }
      paint(performance.now(), true)
      if (latest.current.mood === 'cheer') leaving = window.setTimeout(() => paint(performance.now(), true), celebrateMilliseconds + 50)
    }

    function followPointer(event: PointerEvent) {
      pointer.current = { x: event.clientX, y: event.clientY }
    }

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    // 静止时没有下一帧来读设置，关掉「减少动画」也要能恢复。
    const observer = new MutationObserver(restart)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: reducedMotionAttributes })
    motion.addEventListener('change', restart)
    window.addEventListener('pointermove', followPointer)
    restart()
    return () => {
      motion.removeEventListener('change', restart)
      observer.disconnect()
      window.removeEventListener('pointermove', followPointer)
      window.cancelAnimationFrame(frame)
      window.clearTimeout(leaving)
    }
  }, [count, mood])

  return (
    <div ref={root} className={classNames('first-run-birds', layout)} aria-hidden="true">
      {birds.map((bird) => {
        const { spec } = bird
        return (
          <svg key={bird.key} width={frameWidth} height={70} viewBox={`0 0 ${frameWidth} 70`} style={{ left: layout === 'home' ? `${(bird.home / 840) * 100}%` : bird.card }}>
            <g transform="translate(0 200)">
              <image href={bird.image} x={spec.x - spec.w / 2} y={spec.b - spec.h} width={spec.w} height={spec.h} />
              <g><BirdEye spec={spec} offset={-spec.gp} /><BirdEye spec={spec} offset={spec.gp} /></g>
            </g>
          </svg>
        )
      })}
    </div>
  )
}
