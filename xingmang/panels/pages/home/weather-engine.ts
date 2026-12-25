import type { WeatherEffect } from './hero-scene'

/** 天气画布固定高 560，宽度跟着主面板。 */
export const weatherHeight = 560

export interface WeatherStage {
  width: number
  /** 输入框的位置：雪会积在它的上沿，雨会在上面溅开，都不会画到框里面。 */
  box: { x: number; y: number; width: number; height: number }
  dark: boolean
}

interface Flake { x: number; y: number; depth: number; radius: number; speed: number; phase: number; sway: number }
interface Drop { x: number; y: number; depth: number; speed: number }
interface Petal { x: number; y: number; radius: number; speed: number; phase: number; sway: number; turn: number; gold: boolean }
interface Spark { x: number; y: number; vx: number; vy: number; life: number; color: string }
interface Splash { x: number; y: number; vx: number; vy: number; life: number; fromSnow: boolean }

const snowColumnWidth = 4
const cornerRadius = 24
const counts = { snow: 150, rain: 190, petals: 46 } as const
const fireworkColors = [['#ffd98a', '#fff3d0'], ['#ff8f78', '#ffd9c9'], ['#8fc4ff', '#e4f1ff'], ['#ffb3dd', '#ffe6f4']] as const

function between(low: number, high: number): number {
  return low + Math.random() * (high - low)
}

export class WeatherEngine {
  private flakes: Flake[] = []
  private drops: Drop[] = []
  private petals: Petal[] = []
  private sparks: Spark[] = []
  private splashes: Splash[] = []
  private snowDepth = new Float32Array(0)
  private nextFirework = 0

  constructor(private readonly effect: WeatherEffect, private stage: WeatherStage) {
    this.resize(stage)
    const density = Math.max(.7, stage.width / 1196)
    if (effect === 'snow') this.flakes = Array.from({ length: Math.round(counts.snow * density) }, () => this.newFlake(between(0, 540)))
    if (effect === 'rain') this.drops = Array.from({ length: Math.round(counts.rain * density) }, () => this.newDrop(between(0, 540)))
    if (effect === 'petals') this.petals = Array.from({ length: Math.round(counts.petals * density) }, () => this.newPetal(between(0, 540)))
    // 一打开就有薄薄一层，不用从零等它积起来。
    for (let column = 0; column < this.snowDepth.length; column += 1) this.snowDepth[column] = this.maximumSnow(this.columnX(column)) * .42
    if (effect === 'fireworks') for (let frame = 0; frame < 70; frame += 1) this.step(.03)
  }

  resize(stage: WeatherStage): void {
    this.stage = stage
    const columns = Math.floor(stage.box.width / snowColumnWidth) + 1
    if (columns === this.snowDepth.length) return
    const previous = this.snowDepth
    this.snowDepth = Float32Array.from({ length: columns }, (_, column) => previous[column] ?? 0)
  }

  /** 打字时，框上的积雪抖落一点。 */
  shake(): void {
    if (this.effect !== 'snow') return
    const center = Math.floor(between(20, this.snowDepth.length - 21))
    let fallen = 0
    for (let column = center - 7; column <= center + 7; column += 1) {
      const loss = (this.snowDepth[column] ?? 0) * .55
      this.snowDepth[column] -= loss
      fallen += loss
    }
    for (let index = 0; index < Math.min(7, fallen / 4); index += 1) {
      this.splashes.push({ x: this.columnX(center) + between(-24, 24), y: this.stage.box.y - 4, vx: between(-26, 26), vy: between(-50, -12), life: .9, fromSnow: true })
    }
  }

  step(seconds: number): void {
    if (this.effect === 'snow') this.flakes = this.flakes.map((flake) => this.stepFlake(flake, seconds))
    if (this.effect === 'rain') this.drops = this.drops.map((drop) => this.stepDrop(drop, seconds))
    if (this.effect === 'petals') this.petals = this.petals.map((petal) => this.stepPetal(petal, seconds))
    if (this.effect === 'fireworks') this.stepFireworks(seconds)
    this.splashes = this.splashes.filter((splash) => {
      splash.life -= seconds
      splash.vy += (splash.fromSnow ? 150 : 420) * seconds
      splash.x += splash.vx * seconds
      splash.y += splash.vy * seconds
      const landed = splash.fromSnow && this.overBox(splash.x) && splash.vy > 0 && splash.y > this.stage.box.y
      return splash.life > 0 && !landed
    })
  }

  draw(context: CanvasRenderingContext2D, scale: number): void {
    context.setTransform(scale, 0, 0, scale, 0, 0)
    if (this.effect === 'fireworks') return this.drawFireworks(context)
    context.clearRect(0, 0, this.stage.width, weatherHeight)
    if (this.effect === 'snow') this.drawSnow(context)
    if (this.effect === 'rain') this.drawRain(context)
    if (this.effect === 'petals') this.drawPetals(context)
    context.globalAlpha = 1
  }

  private newFlake(y = -8): Flake {
    const depth = Math.random()
    return { x: between(-20, this.stage.width + 20), y, depth, radius: .8 + depth * depth * 2.5, speed: 20 + depth * 46, phase: between(0, 6.3), sway: between(6, 16) }
  }

  private newDrop(y = -30): Drop {
    return { x: between(-60, this.stage.width + 44), y, depth: between(.35, 1), speed: between(760, 1040) }
  }

  private newPetal(y = -10): Petal {
    return { x: between(-20, this.stage.width + 20), y, radius: between(2, 4.6), speed: between(26, 48), phase: between(0, 6.3), sway: between(14, 30), turn: between(0, 6.3), gold: Math.random() < .55 }
  }

  private columnX(column: number): number {
    return this.stage.box.x + column * snowColumnWidth
  }

  private edgeDistance(x: number): number {
    return Math.min(x - this.stage.box.x, this.stage.box.x + this.stage.box.width - x)
  }

  private overBox(x: number): boolean {
    return this.edgeDistance(x) > 0
  }

  /** 输入框上沿在这个横坐标的高度，两头跟着圆角弯下去。 */
  private boxTop(x: number): number {
    const distance = this.edgeDistance(x)
    if (distance < 0) return 1000
    const { y } = this.stage.box
    return distance < cornerRadius ? y + cornerRadius - Math.sqrt(cornerRadius ** 2 - (cornerRadius - distance) ** 2) : y
  }

  private insideBox(x: number, y: number): boolean {
    return this.overBox(x) && y > this.boxTop(x) && y < this.stage.box.y + this.stage.box.height
  }

  private maximumSnow(x: number): number {
    const distance = this.edgeDistance(x)
    return distance < 8 ? 0 : Math.min(1, (distance - 8) / 60) * (9 + 2.6 * Math.sin(x / 47) + 1.8 * Math.sin(x / 19 + 1))
  }

  private stepFlake(flake: Flake, seconds: number): Flake {
    flake.phase += seconds * .9
    flake.y += flake.speed * seconds
    flake.x += Math.sin(flake.phase) * flake.sway * seconds
    if (this.overBox(flake.x) && flake.y < this.stage.box.y + 40) {
      const column = Math.floor((flake.x - this.stage.box.x) / snowColumnWidth)
      if (flake.y >= this.boxTop(flake.x) - (this.snowDepth[column] ?? 0)) {
        for (let offset = -3; offset <= 3; offset += 1) {
          const target = column + offset
          if (target < 0 || target >= this.snowDepth.length) continue
          this.snowDepth[target] = Math.min(this.maximumSnow(this.columnX(target)), this.snowDepth[target] + flake.radius * .42 * (1 - Math.abs(offset) / 4))
        }
        return this.newFlake()
      }
    }
    return flake.y > 540 ? this.newFlake() : flake
  }

  private stepDrop(drop: Drop, seconds: number): Drop {
    const distance = drop.speed * drop.depth * seconds
    drop.y += distance
    drop.x += distance * .13
    if (this.overBox(drop.x) && drop.y >= this.boxTop(drop.x) && drop.y < this.stage.box.y + 60) {
      if (drop.depth > .55) {
        for (let index = 0; index < 3; index += 1) {
          this.splashes.push({ x: drop.x, y: this.boxTop(drop.x) - 1, vx: between(-55, 55), vy: between(-105, -40), life: .34, fromSnow: false })
        }
      }
      return this.newDrop()
    }
    return drop.y > 530 ? this.newDrop() : drop
  }

  private stepPetal(petal: Petal, seconds: number): Petal {
    petal.phase += seconds * 1.5
    petal.y += petal.speed * seconds
    petal.x += Math.sin(petal.phase) * petal.sway * seconds
    return petal.y > 540 ? this.newPetal() : petal
  }

  private stepFireworks(seconds: number): void {
    this.nextFirework -= seconds
    if (this.nextFirework <= 0) {
      this.nextFirework = between(.55, 1.35)
      const { x: left, width } = this.stage.box
      const onLeft = Math.random() < .5
      const x = onLeft ? between(this.stage.width * .05, left + 150) : between(left + width - 170, this.stage.width - 66)
      const y = between(56, onLeft || x < left + width + 20 ? 150 : 210)
      const colors = fireworkColors[Math.floor(Math.random() * fireworkColors.length)]
      for (let index = 0; index < 74; index += 1) {
        const angle = index / 74 * Math.PI * 2 + between(-.04, .04)
        const speed = between(.86, 1.06) * (index % 3 ? 118 : 76)
        this.sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, life: between(1.1, 1.75), color: colors[index % 3 ? 0 : 1] })
      }
    }
    const drag = Math.exp(-1.7 * seconds)
    this.sparks = this.sparks.filter((spark) => {
      spark.life -= seconds
      spark.vx *= drag
      spark.vy = spark.vy * drag + 26 * seconds
      spark.x += spark.vx * seconds
      spark.y += spark.vy * seconds
      return spark.life > 0
    })
  }

  private fadeOut(y: number): number {
    return y < 360 ? 1 : Math.max(0, 1 - (y - 360) / (this.stage.dark ? 170 : 110))
  }

  private drawDots(context: CanvasRenderingContext2D, radius: number, alpha: (splash: Splash) => number): void {
    for (const splash of this.splashes) {
      context.globalAlpha = alpha(splash)
      context.beginPath()
      context.arc(splash.x, splash.y, radius, 0, Math.PI * 2)
      context.fill()
    }
  }

  private drawSnow(context: CanvasRenderingContext2D): void {
    context.fillStyle = '#fff'
    for (const flake of this.flakes) {
      if (this.insideBox(flake.x, flake.y)) continue
      context.globalAlpha = (.45 + flake.depth * .5) * this.fadeOut(flake.y)
      context.beginPath()
      context.arc(flake.x, flake.y, flake.radius, 0, Math.PI * 2)
      context.fill()
    }
    this.drawDots(context, 1.7, () => 1)
    this.drawSnowCap(context)
  }

  private drawSnowCap(context: CanvasRenderingContext2D): void {
    const last = this.snowDepth.length - 1
    const { box, dark } = this.stage
    const smooth = (column: number) => ((this.snowDepth[Math.max(0, column - 1)] ?? 0) + (this.snowDepth[column] ?? 0) * 2 + (this.snowDepth[Math.min(last, column + 1)] ?? 0)) / 4
    context.globalAlpha = 1
    context.beginPath()
    context.moveTo(box.x + 4, this.boxTop(box.x + 4) + 2)
    for (let column = 2; column <= last - 2; column += 1) context.lineTo(this.columnX(column), this.boxTop(this.columnX(column)) - smooth(column))
    context.lineTo(box.x + box.width - 6, this.boxTop(box.x + box.width - 6) + 2)
    for (let column = last - 2; column >= 2; column -= 1) context.lineTo(this.columnX(column), this.boxTop(this.columnX(column)) + 1.5 + smooth(column) * .28)
    context.closePath()
    const shade = context.createLinearGradient(0, box.y - 11, 0, box.y + 5)
    shade.addColorStop(0, '#ffffff')
    shade.addColorStop(.55, dark ? '#dce7f7' : '#f1f6fd')
    shade.addColorStop(1, dark ? '#a9bddb' : '#d3e0f1')
    context.fillStyle = shade
    context.shadowColor = '#1b3a6b40'
    context.shadowBlur = 5
    context.shadowOffsetY = 2
    context.fill()
    context.shadowColor = 'transparent'
  }

  private drawRain(context: CanvasRenderingContext2D): void {
    context.lineCap = 'round'
    context.strokeStyle = '#f4f9ff'
    for (const drop of this.drops) {
      if (this.insideBox(drop.x, drop.y)) continue
      const length = 13 + drop.depth * 15
      context.globalAlpha = (.26 + drop.depth * .46) * this.fadeOut(drop.y)
      context.lineWidth = .8 + drop.depth * .8
      context.beginPath()
      context.moveTo(drop.x, drop.y)
      context.lineTo(drop.x - length * .13, drop.y - length)
      context.stroke()
    }
    context.fillStyle = '#f4f9ff'
    this.drawDots(context, 1.15, (splash) => Math.min(.9, splash.life * 3))
  }

  private drawPetals(context: CanvasRenderingContext2D): void {
    for (const petal of this.petals) {
      if (this.insideBox(petal.x, petal.y)) continue
      context.save()
      context.globalAlpha = .85 * this.fadeOut(petal.y)
      context.translate(petal.x, petal.y)
      context.rotate(petal.phase + petal.turn)
      context.scale(1, .35 + .65 * Math.abs(Math.sin(petal.phase * 1.4 + petal.turn)))
      context.fillStyle = petal.gold ? '#ffcf70' : '#ff9aa0'
      context.beginPath()
      context.ellipse(0, 0, petal.radius, petal.radius * .72, 0, 0, Math.PI * 2)
      context.fill()
      context.restore()
    }
  }

  private drawFireworks(context: CanvasRenderingContext2D): void {
    // 不整张擦掉，每一帧只减淡一点，火星后面就拖出尾巴。
    context.globalCompositeOperation = 'destination-out'
    context.fillStyle = 'rgba(0,0,0,.13)'
    context.fillRect(0, 0, this.stage.width, weatherHeight)
    context.globalCompositeOperation = 'lighter'
    for (const spark of this.sparks) {
      if (this.insideBox(spark.x, spark.y)) continue
      context.globalAlpha = Math.min(1, spark.life / .7)
      context.fillStyle = spark.color
      context.beginPath()
      context.arc(spark.x, spark.y, 1.35, 0, Math.PI * 2)
      context.fill()
    }
    context.globalAlpha = 1
    context.globalCompositeOperation = 'source-over'
  }
}
