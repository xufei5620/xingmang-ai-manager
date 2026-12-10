import type { AspectRatio, SceneArtId, SubtitlePosition, TransitionType } from './types'

export interface RenderFrameOptions {
  artId: SceneArtId
  variantIndex: 0 | 1 | 2
  localTime: number
  duration: number
  aspect: AspectRatio
  isAnimatic?: boolean
  shotCode?: string
  shotTitle?: string
  subtitle?: string
  subtitlePosition?: SubtitlePosition
  showSafeGuides?: boolean
  transitionOut?: TransitionType
  transitionProgress?: number
  nextArtId?: SceneArtId
  nextVariantIndex?: 0 | 1 | 2
  inGap?: boolean
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 4294967296
  }
}

interface VariantGrade {
  tint: string
  tintAlpha: number
  zoomBoost: number
  panDir: number
  warmth: number
  glowColor: string
}

const VARIANT_GRADES: [VariantGrade, VariantGrade, VariantGrade] = [
  {
    tint: '#D4A355',
    tintAlpha: 0.08,
    zoomBoost: 1.0,
    panDir: 1,
    warmth: 1.0,
    glowColor: 'rgba(240, 206, 138, 0.45)',
  },
  {
    tint: '#4CA7C8',
    tintAlpha: 0.14,
    zoomBoost: 1.08,
    panDir: -1,
    warmth: 0.72,
    glowColor: 'rgba(130, 210, 238, 0.42)',
  },
  {
    tint: '#C9895B',
    tintAlpha: 0.12,
    zoomBoost: 1.15,
    panDir: 0.5,
    warmth: 0.92,
    glowColor: 'rgba(232, 180, 128, 0.36)',
  },
]

function drawRainStreaks(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  count: number,
  alpha: number,
  seed: number,
) {
  const rand = seededRandom(seed)
  ctx.save()
  ctx.strokeStyle = `rgba(215, 232, 248, ${alpha})`
  ctx.lineWidth = Math.max(0.8, w * 0.0016)
  ctx.lineCap = 'round'
  for (let i = 0; i < count; i += 1) {
    const rx = rand()
    const ry = rand()
    const speed = 0.55 + rand() * 0.85
    const len = (0.04 + rand() * 0.07) * h
    const progress = (ry + t * speed) % 1.2 - 0.1
    const x = ((rx * 1.15 - progress * 0.14) % 1.15) * w
    const y = progress * h
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x - len * 0.18, y + len)
    ctx.stroke()
  }
  ctx.restore()
}

function drawBokehOrbs(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  t: number,
  colors: string[],
  count: number,
  seed: number,
) {
  const rand = seededRandom(seed)
  ctx.save()
  for (let i = 0; i < count; i += 1) {
    const cx = rand() * w
    const cy = (0.08 + rand() * 0.62) * h
    const baseR = (0.018 + rand() * 0.055) * Math.min(w, h)
    const pulse = 0.88 + 0.12 * Math.sin(t * (1.2 + rand() * 1.4) + i * 1.7)
    const r = baseR * pulse
    const col = colors[i % colors.length]
    const grad = ctx.createRadialGradient(cx, cy, r * 0.1, cx, cy, r)
    grad.addColorStop(0, col)
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)')
    ctx.fillStyle = grad
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

function drawOrangeCatSilhouette(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  scale: number,
  t: number,
  facing: 'front' | 'profile' | 'sleeping',
  warmFactor: number,
) {
  ctx.save()
  ctx.translate(cx, cy)
  ctx.scale(scale, scale)

  const breath = Math.sin(t * 2.4) * 1.8
  const tailWag = Math.sin(t * 2.1) * 9
  const blinkPhase = (t * 0.75) % 4.5
  const eyeOpen = blinkPhase > 4.25 ? 0.15 : 1

  const furGrad = ctx.createLinearGradient(-36, -48, 36, 48)
  furGrad.addColorStop(0, warmFactor > 0.85 ? '#E69B4A' : '#D48C46')
  furGrad.addColorStop(0.55, '#C4712B')
  furGrad.addColorStop(1, '#6C3A16')

  if (facing === 'sleeping') {
    ctx.fillStyle = furGrad
    ctx.beginPath()
    ctx.ellipse(0, 10 + breath * 0.4, 52, 27, 0, 0, Math.PI * 2)
    ctx.fill()

    ctx.beginPath()
    ctx.arc(-28, 2 + breath * 0.3, 21, 0, Math.PI * 2)
    ctx.fill()

    // Ears
    ctx.beginPath()
    ctx.moveTo(-43, -10)
    ctx.lineTo(-47, -28)
    ctx.lineTo(-30, -17)
    ctx.closePath()
    ctx.fill()

    ctx.beginPath()
    ctx.moveTo(-24, -15)
    ctx.lineTo(-14, -29)
    ctx.lineTo(-10, -10)
    ctx.closePath()
    ctx.fill()

    // Closed peaceful eyes
    ctx.strokeStyle = '#331A09'
    ctx.lineWidth = 2.2
    ctx.beginPath()
    ctx.arc(-34, 4, 4.5, 0.15 * Math.PI, 0.85 * Math.PI)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(-21, 4, 4.5, 0.15 * Math.PI, 0.85 * Math.PI)
    ctx.stroke()

    // Curled tail
    ctx.strokeStyle = '#C97831'
    ctx.lineWidth = 10
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(45, 16)
    ctx.quadraticCurveTo(60, 32, 22 + tailWag * 0.4, 34)
    ctx.stroke()
    ctx.restore()
    return
  }

  // Tail
  ctx.strokeStyle = '#BA6924'
  ctx.lineWidth = 9
  ctx.lineCap = 'round'
  ctx.beginPath()
  if (facing === 'profile') {
    ctx.moveTo(-26, 26)
    ctx.bezierCurveTo(-56, 18, -58, -14 + tailWag, -36, -24 + tailWag * 0.6)
  } else {
    ctx.moveTo(22, 32)
    ctx.bezierCurveTo(54, 28, 56, 2 + tailWag, 42, -16 + tailWag * 0.5)
  }
  ctx.stroke()

  // Body
  ctx.fillStyle = furGrad
  ctx.beginPath()
  if (facing === 'profile') {
    ctx.ellipse(-2, 16 + breath * 0.35, 34, 26, -0.15, 0, Math.PI * 2)
  } else {
    ctx.ellipse(0, 18 + breath * 0.4, 28, 34, 0, 0, Math.PI * 2)
  }
  ctx.fill()

  // Warm chest highlight
  ctx.fillStyle = 'rgba(249, 221, 179, 0.34)'
  ctx.beginPath()
  ctx.ellipse(facing === 'profile' ? 12 : 0, 20 + breath * 0.3, 14, 20, 0, 0, Math.PI * 2)
  ctx.fill()

  // Collar + golden bell
  ctx.strokeStyle = '#7F2E22'
  ctx.lineWidth = 4
  ctx.beginPath()
  ctx.arc(facing === 'profile' ? 12 : 0, -4 + breath * 0.25, 17, 0.2 * Math.PI, 0.8 * Math.PI)
  ctx.stroke()
  ctx.fillStyle = '#F2CA74'
  ctx.beginPath()
  ctx.arc(facing === 'profile' ? 17 : 0, 12 + breath * 0.25, 4.4, 0, Math.PI * 2)
  ctx.fill()

  // Head
  const hx = facing === 'profile' ? 18 : 0
  const hy = -20 + breath * 0.25
  ctx.fillStyle = furGrad
  ctx.beginPath()
  ctx.arc(hx, hy, 22, 0, Math.PI * 2)
  ctx.fill()

  // Ears (left ear slight signature notch)
  ctx.beginPath()
  ctx.moveTo(hx - 18, hy - 10)
  ctx.lineTo(hx - 21, hy - 34)
  ctx.lineTo(hx - 5, hy - 20)
  ctx.closePath()
  ctx.fill()

  ctx.beginPath()
  ctx.moveTo(hx + 5, hy - 20)
  ctx.lineTo(hx + 20, hy - 34)
  ctx.lineTo(hx + 18, hy - 10)
  ctx.closePath()
  ctx.fill()

  // Tabby stripes on forehead
  ctx.strokeStyle = 'rgba(92, 46, 15, 0.55)'
  ctx.lineWidth = 2.2
  for (let s = -1; s <= 1; s += 1) {
    ctx.beginPath()
    ctx.moveTo(hx + s * 6, hy - 18)
    ctx.lineTo(hx + s * 4, hy - 10)
    ctx.stroke()
  }

  // Amber glowing eyes
  const eyeY = hy - 2
  const eyeOffsets = facing === 'profile' ? [-4, 9] : [-8, 8]
  for (const ox of eyeOffsets) {
    ctx.fillStyle = '#F3BD52'
    ctx.beginPath()
    ctx.ellipse(hx + ox, eyeY, 4.2, 4.2 * eyeOpen, 0, 0, Math.PI * 2)
    ctx.fill()
    if (eyeOpen > 0.5) {
      ctx.fillStyle = '#1E120A'
      ctx.beginPath()
      ctx.ellipse(hx + ox, eyeY, 1.8, 3.2, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#FFFFFF'
      ctx.beginPath()
      ctx.arc(hx + ox - 1.3, eyeY - 1.3, 1.1, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  // Whiskers
  ctx.strokeStyle = 'rgba(247, 232, 206, 0.65)'
  ctx.lineWidth = 1.1
  for (let side = -1; side <= 1; side += 2) {
    for (let row = -1; row <= 1; row += 1) {
      ctx.beginPath()
      ctx.moveTo(hx + side * 12, hy + 5 + row * 3)
      ctx.lineTo(hx + side * 30, hy + 4 + row * 5.5)
      ctx.stroke()
    }
  }

  ctx.restore()
}

function drawSceneArtwork(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  artId: SceneArtId,
  variantIndex: 0 | 1 | 2,
  localTime: number,
  duration: number,
) {
  const grade = VARIANT_GRADES[variantIndex]
  const norm = duration > 0 ? Math.min(1, Math.max(0, localTime / duration)) : 0
  const zoom = (1 + norm * 0.055) * grade.zoomBoost
  const panX = (norm - 0.5) * w * 0.04 * grade.panDir

  ctx.save()
  ctx.translate(w / 2 + panX, h / 2)
  ctx.scale(zoom, zoom)
  ctx.translate(-w / 2, -h / 2)

  if (artId === 'cat-alley-rain' || artId === 'cat-scene-board') {
    const sky = ctx.createLinearGradient(0, 0, 0, h)
    sky.addColorStop(0, variantIndex === 1 ? '#0E1C28' : '#121722')
    sky.addColorStop(0.56, variantIndex === 1 ? '#172E3E' : '#24222A')
    sky.addColorStop(1, '#101218')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, w, h)

    // Left & right traditional alley walls in perspective
    ctx.fillStyle = '#191D26'
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(w * 0.34, h * 0.24)
    ctx.lineTo(w * 0.34, h * 0.66)
    ctx.lineTo(0, h * 0.86)
    ctx.closePath()
    ctx.fill()

    ctx.fillStyle = '#151821'
    ctx.beginPath()
    ctx.moveTo(w, 0)
    ctx.lineTo(w * 0.64, h * 0.24)
    ctx.lineTo(w * 0.64, h * 0.66)
    ctx.lineTo(w, h * 0.86)
    ctx.closePath()
    ctx.fill()

    // Warm glowing street lantern
    const lampX = w * 0.56
    const lampY = h * 0.3
    const glowR = Math.min(w, h) * (0.34 + 0.02 * Math.sin(localTime * 2.2))
    const lampGlow = ctx.createRadialGradient(lampX, lampY, 2, lampX, lampY, glowR)
    lampGlow.addColorStop(0, 'rgba(255, 224, 152, 0.9)')
    lampGlow.addColorStop(0.28, 'rgba(229, 173, 86, 0.38)')
    lampGlow.addColorStop(1, 'rgba(229, 173, 86, 0)')
    ctx.fillStyle = lampGlow
    ctx.fillRect(0, 0, w, h)

    ctx.fillStyle = '#FFF1C8'
    ctx.beginPath()
    ctx.arc(lampX, lampY, Math.max(4, w * 0.011), 0, Math.PI * 2)
    ctx.fill()

    // Wet cobblestone ground with shimmering golden puddle reflections
    const roadGrad = ctx.createLinearGradient(0, h * 0.62, 0, h)
    roadGrad.addColorStop(0, '#1B1F29')
    roadGrad.addColorStop(1, '#0D1016')
    ctx.fillStyle = roadGrad
    ctx.fillRect(0, h * 0.64, w, h * 0.36)

    for (let i = 0; i < 9; i += 1) {
      const ry = h * (0.68 + i * 0.036)
      const shimmer = Math.sin(localTime * 3 + i * 1.1) * w * 0.012
      ctx.fillStyle = variantIndex === 1 ? 'rgba(116, 206, 226, 0.22)' : 'rgba(236, 184, 96, 0.22)'
      ctx.beginPath()
      ctx.ellipse(lampX + shimmer, ry, w * (0.045 + i * 0.012), h * 0.008, 0, 0, Math.PI * 2)
      ctx.fill()
    }

    // Ripple rings on puddle
    const rippleT = (localTime * 0.9) % 1
    ctx.strokeStyle = `rgba(235, 204, 146, ${(1 - rippleT) * 0.45})`
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.ellipse(w * 0.36, h * 0.82, rippleT * w * 0.08, rippleT * h * 0.025, 0, 0, Math.PI * 2)
    ctx.stroke()

    if (artId === 'cat-alley-rain') {
      const walkX = w * (0.43 + norm * 0.08)
      const walkBob = Math.abs(Math.sin(localTime * 5.2)) * h * 0.009
      drawOrangeCatSilhouette(ctx, walkX, h * 0.72 - walkBob, Math.min(w, h) / 360, localTime, 'profile', grade.warmth)
    }

    drawBokehOrbs(
      ctx,
      w,
      h,
      localTime,
      ['rgba(244, 198, 114, 0.3)', 'rgba(130, 192, 224, 0.2)', 'rgba(232, 146, 86, 0.22)'],
      10,
      401,
    )
    drawRainStreaks(ctx, w, h, localTime, 70, 0.26, 102)
  } else if (artId === 'cat-eaves-closeup') {
    const bg = ctx.createLinearGradient(0, 0, w, h)
    bg.addColorStop(0, '#171C26')
    bg.addColorStop(0.55, variantIndex === 1 ? '#1E3140' : '#2A231F')
    bg.addColorStop(1, '#121318')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)

    drawBokehOrbs(
      ctx,
      w,
      h,
      localTime,
      ['rgba(248, 204, 120, 0.42)', 'rgba(232, 152, 78, 0.28)', 'rgba(148, 206, 232, 0.28)'],
      16,
      502,
    )

    // Traditional wooden eaves overhead
    ctx.fillStyle = '#241B16'
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(w, 0)
    ctx.lineTo(w, h * 0.22)
    ctx.lineTo(0, h * 0.34)
    ctx.closePath()
    ctx.fill()

    // Falling droplets from eaves
    for (let d = 0; d < 6; d += 1) {
      const dx = w * (0.14 + d * 0.15)
      const startY = h * (0.31 - d * 0.018)
      const dropPhase = (localTime * 1.15 + d * 0.27) % 1
      const dy = startY + dropPhase * h * 0.65
      ctx.fillStyle = 'rgba(232, 242, 255, 0.72)'
      ctx.beginPath()
      ctx.ellipse(dx, dy, 2.1, 6.2, 0, 0, Math.PI * 2)
      ctx.fill()
    }

    // Large closeup orange cat sheltering under eaves
    drawOrangeCatSilhouette(ctx, w * 0.5, h * 0.67, Math.min(w, h) / 210, localTime, 'front', grade.warmth)
    drawRainStreaks(ctx, w, h, localTime, 48, 0.2, 209)
  } else if (artId === 'cat-lamp-lookback') {
    const bg = ctx.createRadialGradient(w * 0.72, h * 0.26, 8, w * 0.65, h * 0.38, Math.max(w, h) * 0.85)
    bg.addColorStop(0, variantIndex === 1 ? '#5E7C94' : '#6A4E29')
    bg.addColorStop(0.35, '#252630')
    bg.addColorStop(1, '#0F1117')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)

    // Lamp post silhouette + warm light cone
    ctx.fillStyle = '#14171F'
    ctx.fillRect(w * 0.71, h * 0.14, w * 0.018, h * 0.74)

    const cone = ctx.createLinearGradient(w * 0.72, h * 0.18, w * 0.52, h * 0.92)
    cone.addColorStop(0, 'rgba(255, 224, 146, 0.42)')
    cone.addColorStop(1, 'rgba(255, 224, 146, 0)')
    ctx.fillStyle = cone
    ctx.beginPath()
    ctx.moveTo(w * 0.72, h * 0.18)
    ctx.lineTo(w * 0.95, h * 0.95)
    ctx.lineTo(w * 0.3, h * 0.95)
    ctx.closePath()
    ctx.fill()

    ctx.fillStyle = '#FFF3CE'
    ctx.beginPath()
    ctx.arc(w * 0.72, h * 0.19, Math.min(w, h) * 0.032, 0, Math.PI * 2)
    ctx.fill()

    // Distant lit home window on left
    ctx.fillStyle = 'rgba(248, 206, 126, 0.85)'
    ctx.fillRect(w * 0.15, h * 0.38, w * 0.08, h * 0.13)
    ctx.strokeStyle = '#33251A'
    ctx.lineWidth = 2
    ctx.strokeRect(w * 0.15, h * 0.38, w * 0.08, h * 0.13)

    // Ground
    ctx.fillStyle = '#151821'
    ctx.fillRect(0, h * 0.74, w, h * 0.26)

    drawOrangeCatSilhouette(ctx, w * 0.5, h * 0.72, Math.min(w, h) / 260, localTime, 'front', grade.warmth)
    drawBokehOrbs(ctx, w, h, localTime, ['rgba(246, 208, 126, 0.34)', 'rgba(182, 206, 232, 0.2)'], 12, 603)
    drawRainStreaks(ctx, w, h, localTime, 56, 0.22, 303)
  } else if (artId === 'cat-door-embrace') {
    const bg = ctx.createLinearGradient(0, 0, w, h)
    bg.addColorStop(0, '#221B16')
    bg.addColorStop(0.5, '#3E2918')
    bg.addColorStop(1, '#1A130E')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)

    // Opening doorway flooding warm golden indoor light
    const openFrac = 0.24 + Math.min(0.24, norm * 0.16)
    const doorLeft = w * (0.5 - openFrac)
    const doorWidth = w * openFrac * 2

    const flood = ctx.createRadialGradient(w * 0.5, h * 0.45, 10, w * 0.5, h * 0.52, Math.max(w, h) * 0.65)
    flood.addColorStop(0, 'rgba(255, 236, 186, 0.95)')
    flood.addColorStop(0.35, 'rgba(242, 185, 96, 0.58)')
    flood.addColorStop(1, 'rgba(242, 185, 96, 0)')
    ctx.fillStyle = flood
    ctx.fillRect(0, 0, w, h)

    ctx.fillStyle = '#FBE2AD'
    ctx.fillRect(doorLeft, h * 0.12, doorWidth, h * 0.68)

    // Light beam spilling onto porch floor
    const beam = ctx.createLinearGradient(0, h * 0.76, 0, h)
    beam.addColorStop(0, 'rgba(255, 224, 152, 0.52)')
    beam.addColorStop(1, 'rgba(255, 224, 152, 0.08)')
    ctx.fillStyle = beam
    ctx.beginPath()
    ctx.moveTo(doorLeft, h * 0.78)
    ctx.lineTo(doorLeft + doorWidth, h * 0.78)
    ctx.lineTo(w * 0.92, h)
    ctx.lineTo(w * 0.08, h)
    ctx.closePath()
    ctx.fill()

    // Warm silhouette of owner kneeling with towel
    ctx.fillStyle = 'rgba(46, 30, 19, 0.78)'
    ctx.beginPath()
    ctx.arc(w * 0.57, h * 0.44, Math.min(w, h) * 0.08, 0, Math.PI * 2)
    ctx.fill()
    ctx.beginPath()
    ctx.ellipse(w * 0.59, h * 0.66, Math.min(w, h) * 0.15, Math.min(w, h) * 0.2, -0.2, 0, Math.PI * 2)
    ctx.fill()

    drawOrangeCatSilhouette(ctx, w * 0.43, h * 0.69, Math.min(w, h) / 270, localTime, 'profile', 1.05)
    drawBokehOrbs(ctx, w, h, localTime, ['rgba(255, 238, 196, 0.42)', 'rgba(235, 178, 92, 0.28)'], 10, 704)
  } else if (artId === 'cat-window-warmth') {
    const bg = ctx.createLinearGradient(0, 0, w, h)
    bg.addColorStop(0, '#141B29')
    bg.addColorStop(0.55, '#1F2838')
    bg.addColorStop(1, '#2B2219')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)

    // Window pane frame
    ctx.strokeStyle = '#3B2D22'
    ctx.lineWidth = Math.max(4, w * 0.012)
    ctx.strokeRect(w * 0.08, h * 0.08, w * 0.84, h * 0.62)
    ctx.beginPath()
    ctx.moveTo(w * 0.5, h * 0.08)
    ctx.lineTo(w * 0.5, h * 0.7)
    ctx.stroke()

    drawBokehOrbs(ctx, w, h * 0.72, localTime, ['rgba(244, 200, 118, 0.35)', 'rgba(138, 184, 224, 0.28)'], 12, 805)
    drawRainStreaks(ctx, w, h * 0.7, localTime * 0.5, 36, 0.24, 405)

    // Cozy knitted sill & warm lamp glow
    ctx.fillStyle = '#4B3626'
    ctx.fillRect(0, h * 0.68, w, h * 0.32)
    const lamp = ctx.createRadialGradient(w * 0.82, h * 0.62, 6, w * 0.82, h * 0.62, w * 0.44)
    lamp.addColorStop(0, 'rgba(255, 222, 150, 0.65)')
    lamp.addColorStop(1, 'rgba(255, 222, 150, 0)')
    ctx.fillStyle = lamp
    ctx.fillRect(0, 0, w, h)

    drawOrangeCatSilhouette(ctx, w * 0.47, h * 0.74, Math.min(w, h) / 240, localTime, 'sleeping', 1.0)
  } else if (artId === 'cat-ref-sheet') {
    const bg = ctx.createLinearGradient(0, 0, w, h)
    bg.addColorStop(0, '#F5EFE2')
    bg.addColorStop(1, '#E7DEC9')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)

    // Studio grid guides
    ctx.strokeStyle = 'rgba(122, 96, 54, 0.14)'
    ctx.lineWidth = 1
    for (let x = w * 0.1; x < w; x += w * 0.1) {
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, h)
      ctx.stroke()
    }
    for (let y = h * 0.2; y < h; y += h * 0.2) {
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(w, y)
      ctx.stroke()
    }

    drawOrangeCatSilhouette(ctx, w * 0.3, h * 0.58, Math.min(w, h) / 280, localTime * 0.5, 'front', 1)
    drawOrangeCatSilhouette(ctx, w * 0.68, h * 0.58, Math.min(w, h) / 290, localTime * 0.5, 'profile', 1)

    // Color swatch dots
    const swatches = ['#E69B4A', '#C4712B', '#F2CA74', '#7F2E22', '#24222A']
    swatches.forEach((hex, idx) => {
      ctx.fillStyle = hex
      ctx.beginPath()
      ctx.arc(w * 0.12 + idx * w * 0.055, h * 0.88, Math.min(w, h) * 0.032, 0, Math.PI * 2)
      ctx.fill()
    })
  } else if (artId === 'coffee-bean-roast' || artId === 'coffee-pour-over' || artId === 'coffee-crema-macro') {
    const bg = ctx.createLinearGradient(0, 0, w, h)
    bg.addColorStop(0, '#241710')
    bg.addColorStop(0.55, '#3E2516')
    bg.addColorStop(1, '#180E09')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, w, h)

    // Sunbeam across studio
    const beam = ctx.createLinearGradient(w * 0.1, 0, w * 0.85, h)
    beam.addColorStop(0, 'rgba(255, 224, 166, 0.24)')
    beam.addColorStop(0.5, 'rgba(235, 174, 88, 0.12)')
    beam.addColorStop(1, 'rgba(235, 174, 88, 0)')
    ctx.fillStyle = beam
    ctx.fillRect(0, 0, w, h)

    if (artId === 'coffee-bean-roast') {
      const rand = seededRandom(901)
      for (let i = 0; i < 24; i += 1) {
        const bx = w * (0.12 + rand() * 0.76)
        const by = h * (0.2 + rand() * 0.64) + Math.sin(localTime * 2 + i) * 3
        const ang = rand() * Math.PI
        ctx.save()
        ctx.translate(bx, by)
        ctx.rotate(ang)
        ctx.fillStyle = i % 3 === 0 ? '#5C341C' : '#432312'
        ctx.beginPath()
        ctx.ellipse(0, 0, w * 0.042, h * 0.048, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.strokeStyle = 'rgba(244, 198, 128, 0.35)'
        ctx.lineWidth = 1.4
        ctx.beginPath()
        ctx.moveTo(-w * 0.025, 0)
        ctx.quadraticCurveTo(0, 4, w * 0.025, 0)
        ctx.stroke()
        ctx.restore()
      }
    } else if (artId === 'coffee-pour-over') {
      // Dripper & glass carafe
      ctx.fillStyle = 'rgba(255, 232, 192, 0.16)'
      ctx.strokeStyle = 'rgba(244, 210, 152, 0.55)'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(w * 0.38, h * 0.44)
      ctx.lineTo(w * 0.62, h * 0.44)
      ctx.lineTo(w * 0.55, h * 0.66)
      ctx.lineTo(w * 0.45, h * 0.66)
      ctx.closePath()
      ctx.fill()
      ctx.stroke()

      // Golden water stream
      const sway = Math.sin(localTime * 2.8) * w * 0.025
      ctx.strokeStyle = '#F7DFB0'
      ctx.lineWidth = 3.2
      ctx.beginPath()
      ctx.moveTo(w * 0.68, h * 0.16)
      ctx.quadraticCurveTo(w * 0.54 + sway, h * 0.24, w * 0.5 + sway * 0.5, h * 0.5)
      ctx.stroke()

      // Rising steam wisps
      ctx.strokeStyle = 'rgba(255, 240, 214, 0.26)'
      ctx.lineWidth = 2
      for (let s = 0; s < 4; s += 1) {
        const sx = w * (0.44 + s * 0.04)
        ctx.beginPath()
        ctx.moveTo(sx, h * 0.45)
        ctx.bezierCurveTo(
          sx - 12,
          h * 0.34,
          sx + 14,
          h * 0.24,
          sx + Math.sin(localTime * 1.8 + s) * 10,
          h * 0.12,
        )
        ctx.stroke()
      }
    } else {
      // Crema macro swirl
      const cupR = Math.min(w, h) * 0.34
      const grad = ctx.createRadialGradient(w * 0.5, h * 0.5, cupR * 0.08, w * 0.5, h * 0.5, cupR)
      grad.addColorStop(0, '#E9B96E')
      grad.addColorStop(0.55, '#9F5C24')
      grad.addColorStop(0.92, '#4A250E')
      grad.addColorStop(1, '#21120A')
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.arc(w * 0.5, h * 0.5, cupR, 0, Math.PI * 2)
      ctx.fill()

      ctx.strokeStyle = 'rgba(255, 232, 186, 0.42)'
      ctx.lineWidth = 2.4
      for (let ring = 1; ring <= 4; ring += 1) {
        const rr = cupR * (0.18 * ring)
        ctx.beginPath()
        ctx.arc(w * 0.5, h * 0.5, rr, localTime * 0.8 + ring, localTime * 0.8 + ring + Math.PI * 1.3)
        ctx.stroke()
      }
    }
    drawBokehOrbs(ctx, w, h, localTime, ['rgba(248, 206, 134, 0.28)', 'rgba(220, 148, 72, 0.22)'], 8, 912)
  } else {
    // Shanhai Chinese ink & mineral-green peaks
    const sky = ctx.createLinearGradient(0, 0, 0, h)
    sky.addColorStop(0, '#13272B')
    sky.addColorStop(0.45, '#254C4D')
    sky.addColorStop(0.8, '#D7C49E')
    sky.addColorStop(1, '#1A2D2F')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, w, h)

    // Sun halo
    const sunGrad = ctx.createRadialGradient(w * 0.66, h * 0.28, 4, w * 0.66, h * 0.28, Math.min(w, h) * 0.34)
    sunGrad.addColorStop(0, 'rgba(255, 240, 198, 0.92)')
    sunGrad.addColorStop(0.4, 'rgba(226, 184, 108, 0.34)')
    sunGrad.addColorStop(1, 'rgba(226, 184, 108, 0)')
    ctx.fillStyle = sunGrad
    ctx.fillRect(0, 0, w, h)

    // Layered mineral-green peaks
    const layers = [
      { y: 0.52, color: '#264948', offset: 0 },
      { y: 0.64, color: '#1B3A3B', offset: 1.5 },
      { y: 0.78, color: '#122728', offset: 3.1 },
    ]
    layers.forEach((layer, idx) => {
      ctx.fillStyle = layer.color
      ctx.beginPath()
      ctx.moveTo(0, h)
      for (let x = 0; x <= w; x += w / 12) {
        const peak = Math.sin(x * 0.012 + layer.offset) * h * 0.12 + Math.cos(x * 0.025 + idx) * h * 0.05
        ctx.lineTo(x, h * layer.y - Math.abs(peak))
      }
      ctx.lineTo(w, h)
      ctx.closePath()
      ctx.fill()
    })

    // Flowing mist ribbons
    for (let m = 0; m < 4; m += 1) {
      const drift = ((localTime * 18 + m * 60) % (w * 0.3)) - w * 0.15
      ctx.fillStyle = 'rgba(246, 239, 224, 0.22)'
      ctx.beginPath()
      ctx.ellipse(w * (0.25 + m * 0.2) + drift, h * (0.58 + m * 0.07), w * 0.26, h * 0.045, 0, 0, Math.PI * 2)
      ctx.fill()
    }

    if (artId === 'shanhai-spirit-deer' || artId === 'shanhai-ink-flight') {
      // Golden antler glow silhouette
      const dx = w * 0.5
      const dy = h * 0.58 + Math.sin(localTime * 2) * 4
      ctx.strokeStyle = '#F2CE82'
      ctx.lineWidth = 2.6
      ctx.beginPath()
      ctx.moveTo(dx - 8, dy - 18)
      ctx.lineTo(dx - 24, dy - 42)
      ctx.moveTo(dx - 16, dy - 30)
      ctx.lineTo(dx - 6, dy - 40)
      ctx.moveTo(dx + 8, dy - 18)
      ctx.lineTo(dx + 24, dy - 42)
      ctx.moveTo(dx + 16, dy - 30)
      ctx.lineTo(dx + 6, dy - 40)
      ctx.stroke()

      ctx.fillStyle = '#F7EFE0'
      ctx.beginPath()
      ctx.ellipse(dx, dy, 22, 13, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(dx, dy - 16, 9, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  ctx.restore()

  // Apply take color grading wash
  ctx.save()
  ctx.fillStyle = grade.tint
  ctx.globalAlpha = grade.tintAlpha
  ctx.fillRect(0, 0, w, h)
  ctx.restore()

  // Subtle cinema vignette
  const vignette = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.32, w / 2, h / 2, Math.max(w, h) * 0.74)
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)')
  vignette.addColorStop(1, 'rgba(7, 8, 12, 0.52)')
  ctx.fillStyle = vignette
  ctx.fillRect(0, 0, w, h)
}

function drawSubtitleOverlay(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  subtitle: string,
  aspect: AspectRatio,
  position: SubtitlePosition,
) {
  if (!subtitle.trim()) return
  ctx.save()
  const fontSize = Math.max(12, Math.round(w * (aspect === '9:16' ? 0.052 : 0.036)))
  ctx.font = `600 ${fontSize}px -apple-system, "PingFang SC", "Microsoft YaHei UI", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'

  const maxLineWidth = w * (aspect === '9:16' ? 0.8 : 0.82)
  const chars = Array.from(subtitle.trim())
  const lines: string[] = []
  let current = ''
  for (const ch of chars) {
    const candidate = current + ch
    if (ctx.measureText(candidate).width > maxLineWidth && current.length > 0) {
      lines.push(current)
      current = ch
    } else {
      current = candidate
    }
  }
  if (current) lines.push(current)

  const lineHeight = fontSize * 1.38
  const totalHeight = lines.length * lineHeight
  let baseY = h * 0.84
  if (position === 'top') {
    baseY = aspect === '9:16' ? h * 0.16 : h * 0.14
  } else if (position === 'center') {
    baseY = h * 0.5
  } else {
    // 竖屏 9:16 底部自动上移避开互动安全区
    baseY = aspect === '9:16' ? h * 0.73 : h * 0.86
  }

  const maxRenderedWidth = Math.max(...lines.map((line) => ctx.measureText(line).width))
  const padX = fontSize * 0.75
  const padY = fontSize * 0.42
  const boxW = maxRenderedWidth + padX * 2
  const boxH = totalHeight + padY * 2
  const boxX = (w - boxW) / 2
  const boxY = baseY - boxH / 2

  ctx.fillStyle = 'rgba(11, 13, 18, 0.68)'
  ctx.beginPath()
  ctx.roundRect(boxX, boxY, boxW, boxH, 8)
  ctx.fill()

  ctx.strokeStyle = 'rgba(227, 194, 133, 0.28)'
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.fillStyle = '#FBF8F0'
  lines.forEach((line, idx) => {
    const ly = boxY + padY + lineHeight * (idx + 0.5)
    ctx.fillText(line, w / 2, ly)
  })
  ctx.restore()
}

function drawSafeGuidesOverlay(ctx: CanvasRenderingContext2D, w: number, h: number, aspect: AspectRatio) {
  ctx.save()

  const mx = w * 0.06
  const my = h * 0.06

  // Dark backing stroke for crisp visibility on both bright and dark scenes
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
  ctx.lineWidth = 3
  ctx.setLineDash([7, 5])
  ctx.strokeRect(mx, my, w - mx * 2, h - my * 2)

  ctx.strokeStyle = 'rgba(247, 214, 144, 0.92)'
  ctx.lineWidth = 1.5
  ctx.strokeRect(mx, my, w - mx * 2, h - my * 2)

  if (aspect === '9:16') {
    // 竖屏短视频避让安全区提示（底部文案区 + 右侧互动图标栏）
    ctx.setLineDash([])
    ctx.fillStyle = 'rgba(240, 198, 114, 0.2)'
    ctx.fillRect(0, h * 0.79, w, h * 0.21)
    ctx.fillRect(w * 0.83, h * 0.44, w * 0.17, h * 0.35)

    ctx.strokeStyle = 'rgba(247, 214, 144, 0.85)'
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.moveTo(0, h * 0.79)
    ctx.lineTo(w, h * 0.79)
    ctx.moveTo(w * 0.83, h * 0.44)
    ctx.lineTo(w * 0.83, h * 0.79)
    ctx.stroke()

    ctx.fillStyle = 'rgba(13, 15, 20, 0.78)'
    ctx.beginPath()
    ctx.roundRect(w * 0.08, h * 0.85, w * 0.84, 24, 6)
    ctx.fill()
    ctx.font = '600 11px -apple-system, "PingFang SC", sans-serif'
    ctx.fillStyle = '#FFE4A8'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('抖音 / 视频号底部避让区（字幕已上移）', w * 0.5, h * 0.85 + 12)

    ctx.save()
    ctx.translate(w * 0.915, h * 0.615)
    ctx.rotate(-Math.PI / 2)
    ctx.fillStyle = '#FFE4A8'
    ctx.font = '600 10px -apple-system, "PingFang SC", sans-serif'
    ctx.fillText('右侧图标避让区', 0, 0)
    ctx.restore()
  } else {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)'
    ctx.lineWidth = 1.2
    ctx.strokeRect(w * 0.1, h * 0.1, w * 0.8, h * 0.8)

    ctx.setLineDash([])
    ctx.fillStyle = 'rgba(13, 15, 20, 0.76)'
    ctx.beginPath()
    ctx.roundRect(w * 0.1 + 8, h * 0.1 + 8, 128, 22, 5)
    ctx.fill()
    ctx.font = '600 10.5px -apple-system, "PingFang SC", sans-serif'
    ctx.fillStyle = '#FFE4A8'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText('16:9 动作与字幕安全框', w * 0.1 + 15, h * 0.1 + 19)
  }
  ctx.restore()
}

export function renderMonitorFrame(ctx: CanvasRenderingContext2D, width: number, height: number, options: RenderFrameOptions) {
  ctx.clearRect(0, 0, width, height)

  if (options.inGap) {
    ctx.fillStyle = '#0D0E12'
    ctx.fillRect(0, 0, width, height)
    ctx.strokeStyle = 'rgba(227, 194, 133, 0.28)'
    ctx.lineWidth = 1.5
    ctx.setLineDash([6, 6])
    ctx.strokeRect(18, 18, width - 36, height - 36)
    ctx.setLineDash([])
    ctx.fillStyle = '#EACF98'
    ctx.font = '600 13px -apple-system, "PingFang SC", sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('该版本略短，尾端留有空余 · 可点击「一键吸附补齐」', width / 2, height / 2)
    return
  }

  drawSceneArtwork(
    ctx,
    width,
    height,
    options.artId,
    options.variantIndex,
    options.localTime,
    options.duration,
  )

  // Transition rendering at seam
  const tp = options.transitionProgress ?? 0
  if (tp > 0 && options.transitionOut && options.transitionOut !== 'cut') {
    if (options.transitionOut === 'dissolve' && options.nextArtId) {
      ctx.save()
      ctx.globalAlpha = Math.min(1, Math.max(0, tp))
      drawSceneArtwork(
        ctx,
        width,
        height,
        options.nextArtId,
        options.nextVariantIndex ?? 0,
        tp * 0.4,
        4.0,
      )
      ctx.restore()
    } else if (options.transitionOut === 'fadeBlack') {
      const darkness = tp < 0.5 ? tp * 2 : (1 - tp) * 2
      if (tp >= 0.5 && options.nextArtId) {
        drawSceneArtwork(
          ctx,
          width,
          height,
          options.nextArtId,
          options.nextVariantIndex ?? 0,
          (tp - 0.5) * 0.4,
          4.0,
        )
      }
      ctx.fillStyle = `rgba(6, 7, 10, ${Math.min(0.96, darkness)})`
      ctx.fillRect(0, 0, width, height)
    }
  }

  // Animatic watermark badge for free storyboard preview
  if (options.isAnimatic) {
    ctx.save()
    ctx.fillStyle = 'rgba(13, 31, 58, 0.76)'
    ctx.beginPath()
    ctx.roundRect(12, 12, 138, 24, 6)
    ctx.fill()
    ctx.strokeStyle = 'rgba(227, 194, 133, 0.55)'
    ctx.lineWidth = 1
    ctx.stroke()
    ctx.fillStyle = '#F0D7A1'
    ctx.font = '600 11px -apple-system, "PingFang SC", sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    ctx.fillText('免费动态故事板预演', 21, 24)
    ctx.restore()
  }

  if (options.subtitle) {
    drawSubtitleOverlay(
      ctx,
      width,
      height,
      options.subtitle,
      options.aspect,
      options.subtitlePosition ?? 'bottom',
    )
  }

  if (options.showSafeGuides) {
    drawSafeGuidesOverlay(ctx, width, height, options.aspect)
  }
}

const thumbCache = new Map<string, string>()

export function getArtThumbnailUrl(
  artId: SceneArtId,
  variantIndex: 0 | 1 | 2 = 0,
  sampleTime = 1.6,
  width = 240,
  height = 135,
): string {
  const cacheKey = `${artId}:${variantIndex}:${sampleTime.toFixed(1)}:${width}x${height}`
  const existing = thumbCache.get(cacheKey)
  if (existing) return existing
  if (typeof document === 'undefined') return ''

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''

  drawSceneArtwork(ctx, width, height, artId, variantIndex, sampleTime, 6.0)
  const url = canvas.toDataURL('image/jpeg', 0.84)
  if (thumbCache.size > 160) {
    const firstKey = thumbCache.keys().next().value
    if (firstKey) thumbCache.delete(firstKey)
  }
  thumbCache.set(cacheKey, url)
  return url
}

export function drawWaveformCanvas(
  canvas: HTMLCanvasElement,
  seed: number,
  color: string,
  options?: {
    gainPercent?: number
    fadeOutRatio?: number
    speechStyle?: boolean
  },
) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const w = canvas.width
  const h = canvas.height
  ctx.clearRect(0, 0, w, h)

  const gain = Math.min(1.4, Math.max(0.15, (options?.gainPercent ?? 90) / 100))
  const fadeRatio = Math.min(0.45, Math.max(0, options?.fadeOutRatio ?? 0))
  const speechStyle = options?.speechStyle ?? false
  const rand = seededRandom(seed * 97 + 13)

  const path = new Path2D()
  const midY = h / 2
  const barStep = 3
  const barCount = Math.max(12, Math.floor(w / barStep))

  for (let i = 0; i < barCount; i += 1) {
    const ratio = i / barCount
    let env = 0.45 + 0.55 * Math.sin(ratio * Math.PI * (speechStyle ? 6.5 : 3.2) + seed)
    if (speechStyle) {
      const pauseGate = Math.sin(ratio * Math.PI * 11 + seed * 0.7) > -0.35 ? 1 : 0.16
      env = Math.abs(env) * pauseGate
    } else {
      env = 0.42 + Math.abs(env) * 0.52
    }

    if (fadeRatio > 0 && ratio > 1 - fadeRatio) {
      const fadeProgress = (ratio - (1 - fadeRatio)) / fadeRatio
      env *= Math.max(0.05, 1 - fadeProgress)
    }

    const peak = Math.min(0.92, (0.14 + rand() * 0.78) * env * gain)
    const halfH = Math.max(1.2, peak * (h * 0.44))
    const x = i * barStep + 1
    path.moveTo(x, midY - halfH)
    path.lineTo(x, midY + halfH)
  }

  ctx.strokeStyle = color
  ctx.lineWidth = 1.6
  ctx.lineCap = 'round'
  ctx.stroke(path)

  // Draw fade-out ramp overlay on BGM track
  if (fadeRatio > 0) {
    const startX = w * (1 - fadeRatio)
    ctx.save()
    ctx.fillStyle = 'rgba(227, 194, 133, 0.14)'
    ctx.beginPath()
    ctx.moveTo(startX, 3)
    ctx.lineTo(w, h - 3)
    ctx.lineTo(w, 3)
    ctx.closePath()
    ctx.fill()

    ctx.strokeStyle = 'rgba(227, 194, 133, 0.75)'
    ctx.lineWidth = 1.4
    ctx.beginPath()
    ctx.moveTo(startX, 3)
    ctx.lineTo(w, h - 3)
    ctx.stroke()
    ctx.restore()
  }
}
