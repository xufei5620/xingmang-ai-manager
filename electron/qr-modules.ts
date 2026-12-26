// 把一段文字排成二维码的格子（ISO/IEC 18004）。只做邀请链接要用的那一小块：字节模式、容错 M、
// 版本 1 到 10，最长 213 个字节。自己写而不加依赖：主进程不打包，多一个第三方包就多一份要审的代码。
// 画成什么颜色、多大，由界面决定。

export interface QrModules {
  readonly size: number
  /** 从左到右、从上到下，'1' 是深色。 */
  readonly modules: string
}

interface VersionLayout {
  readonly correctionPerBlock: number
  /** 每一块各有几个数据字节。 */
  readonly blocks: readonly number[]
  readonly alignment: readonly number[]
}

const versions: readonly VersionLayout[] = [
  { correctionPerBlock: 10, blocks: [16], alignment: [] },
  { correctionPerBlock: 16, blocks: [28], alignment: [6, 18] },
  { correctionPerBlock: 26, blocks: [44], alignment: [6, 22] },
  { correctionPerBlock: 18, blocks: [32, 32], alignment: [6, 26] },
  { correctionPerBlock: 24, blocks: [43, 43], alignment: [6, 30] },
  { correctionPerBlock: 16, blocks: [27, 27, 27, 27], alignment: [6, 34] },
  { correctionPerBlock: 18, blocks: [31, 31, 31, 31], alignment: [6, 22, 38] },
  { correctionPerBlock: 22, blocks: [38, 38, 39, 39], alignment: [6, 24, 42] },
  { correctionPerBlock: 22, blocks: [36, 36, 36, 37, 37], alignment: [6, 26, 46] },
  { correctionPerBlock: 26, blocks: [43, 43, 43, 43, 44], alignment: [6, 28, 50] },
]

const exponents = new Uint8Array(512)
const logarithms = new Uint8Array(256)
for (let index = 0, value = 1; index < 255; index += 1) {
  exponents[index] = value
  exponents[index + 255] = value
  logarithms[value] = index
  value <<= 1
  if (value & 0x100) value ^= 0x11d
}

function multiply(left: number, right: number): number {
  return left === 0 || right === 0 ? 0 : exponents[logarithms[left] + logarithms[right]]
}

function correctionBytes(data: readonly number[], count: number): number[] {
  let generator = [1]
  for (let index = 0; index < count; index += 1) {
    const next = new Array<number>(generator.length + 1).fill(0)
    generator.forEach((coefficient, position) => {
      next[position] ^= coefficient
      next[position + 1] ^= multiply(coefficient, exponents[index])
    })
    generator = next
  }
  const remainder = new Array<number>(count).fill(0)
  for (const byte of data) {
    const factor = byte ^ remainder[0]
    remainder.shift()
    remainder.push(0)
    for (let index = 0; index < count; index += 1) remainder[index] ^= multiply(generator[index + 1], factor)
  }
  return remainder
}

/** 长度字段在版本 10 起从 8 位变成 16 位。 */
function lengthBits(version: number): number {
  return version < 10 ? 8 : 16
}

function dataBytes(bytes: Uint8Array, version: number, capacity: number): number[] {
  const bits: number[] = []
  function push(value: number, length: number) {
    for (let index = length - 1; index >= 0; index -= 1) bits.push((value >>> index) & 1)
  }
  push(0b0100, 4)
  push(bytes.length, lengthBits(version))
  for (const byte of bytes) push(byte, 8)
  push(0, Math.min(4, capacity * 8 - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const result: number[] = []
  for (let index = 0; index < bits.length; index += 8) {
    result.push(bits.slice(index, index + 8).reduce((value, bit) => (value << 1) | bit, 0))
  }
  for (let pad = 0; result.length < capacity; pad += 1) result.push(pad % 2 === 0 ? 0xec : 0x11)
  return result
}

function interleave(data: readonly number[], layout: VersionLayout): number[] {
  let offset = 0
  const blocks = layout.blocks.map((length) => {
    const block = data.slice(offset, offset + length)
    offset += length
    return block
  })
  const corrections = blocks.map((block) => correctionBytes(block, layout.correctionPerBlock))
  const result: number[] = []
  for (let index = 0; index < Math.max(...layout.blocks); index += 1) {
    for (const block of blocks) if (index < block.length) result.push(block[index])
  }
  for (let index = 0; index < layout.correctionPerBlock; index += 1) {
    for (const block of corrections) result.push(block[index])
  }
  return result
}

function remainderBits(value: number, generator: number, length: number): number {
  let remainder = value << length
  const top = 31 - Math.clz32(generator)
  for (let bit = 31 - Math.clz32(remainder); remainder !== 0 && bit >= top; bit = 31 - Math.clz32(remainder)) {
    remainder ^= generator << (bit - top)
  }
  return remainder
}

function maskApplies(mask: number, row: number, column: number): boolean {
  switch (mask) {
    case 0: return (row + column) % 2 === 0
    case 1: return row % 2 === 0
    case 2: return column % 3 === 0
    case 3: return (row + column) % 3 === 0
    case 4: return (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0
    case 5: return (row * column) % 2 + (row * column) % 3 === 0
    case 6: return ((row * column) % 2 + (row * column) % 3) % 2 === 0
    default: return ((row + column) % 2 + (row * column) % 3) % 2 === 0
  }
}

/** 选遮罩用的扣分：长条、整块同色、像定位角的图案、深浅不匀都扣。 */
function penalty(grid: readonly Uint8Array[]): number {
  const size = grid.length
  let score = 0
  let dark = 0
  for (let line = 0; line < size; line += 1) {
    for (const horizontal of [true, false]) {
      let run = 0
      let previous = -1
      let recent = 0
      for (let position = 0; position < size; position += 1) {
        const cell = horizontal ? grid[line][position] : grid[position][line]
        if (cell === previous) {
          run += 1
          if (run === 5) score += 3
          else if (run > 5) score += 1
        } else {
          run = 1
          previous = cell
        }
        recent = ((recent << 1) | cell) & 0x7ff
        if (position >= 10 && (recent === 0b10111010000 || recent === 0b00001011101)) score += 40
      }
    }
    for (let column = 0; column < size; column += 1) {
      dark += grid[line][column]
      if (line + 1 < size && column + 1 < size) {
        const cell = grid[line][column]
        if (cell === grid[line][column + 1] && cell === grid[line + 1][column] && cell === grid[line + 1][column + 1]) score += 3
      }
    }
  }
  return score + Math.floor(Math.abs(dark * 100 / (size * size) - 50) / 5) * 10
}

function createGrid(size: number): Uint8Array[] {
  return Array.from({ length: size }, () => new Uint8Array(size))
}

/** 放不下（超过 213 个字节）就给 null，由调用的人决定不显示。 */
export function buildQrModules(text: string): QrModules | null {
  const bytes = new TextEncoder().encode(text)
  const index = versions.findIndex((layout, position) => (
    4 + lengthBits(position + 1) + bytes.length * 8 <= layout.blocks.reduce((sum, length) => sum + length, 0) * 8
  ))
  if (index < 0 || bytes.length === 0) return null
  const layout = versions[index]
  const version = index + 1
  const size = version * 4 + 17
  const grid = createGrid(size)
  const reserved = createGrid(size)

  function set(row: number, column: number, dark: boolean) {
    if (row < 0 || column < 0 || row >= size || column >= size) return
    grid[row][column] = dark ? 1 : 0
    reserved[row][column] = 1
  }

  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let row = -1; row <= 7; row += 1) {
      for (let column = -1; column <= 7; column += 1) {
        const ring = Math.max(Math.abs(row - 3), Math.abs(column - 3))
        set(top + row, left + column, ring !== 2 && ring <= 3)
      }
    }
  }
  for (const row of layout.alignment) {
    for (const column of layout.alignment) {
      if (reserved[row][column]) continue
      for (let y = -2; y <= 2; y += 1) {
        for (let x = -2; x <= 2; x += 1) set(row + y, column + x, Math.max(Math.abs(y), Math.abs(x)) !== 1)
      }
    }
  }
  for (let position = 8; position < size - 8; position += 1) {
    set(6, position, position % 2 === 0)
    set(position, 6, position % 2 === 0)
  }

  function writeFormat(target: (row: number, column: number, dark: boolean) => void, mask: number) {
    // 容错 M 的编号是 00。
    const format = ((mask << 10) | remainderBits(mask, 0x537, 10)) ^ 0x5412
    for (let bit = 0; bit < 15; bit += 1) {
      const dark = ((format >>> bit) & 1) === 1
      target(bit < 6 ? bit : bit < 8 ? bit + 1 : size - 15 + bit, 8, dark)
      target(8, bit < 8 ? size - 1 - bit : bit < 9 ? 7 : 14 - bit, dark)
    }
    target(size - 8, 8, true)
  }
  writeFormat(set, 0)
  if (version >= 7) {
    const info = (version << 12) | remainderBits(version, 0x1f25, 12)
    for (let bit = 0; bit < 18; bit += 1) {
      const dark = ((info >>> bit) & 1) === 1
      set(size - 11 + bit % 3, Math.floor(bit / 3), dark)
      set(Math.floor(bit / 3), size - 11 + bit % 3, dark)
    }
  }

  const capacity = layout.blocks.reduce((sum, length) => sum + length, 0)
  const codewords = interleave(dataBytes(bytes, version, capacity), layout)
  let cursor = 0
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1
    const upward = Math.floor((right < 6 ? right + 1 : right) / 2) % 2 === Math.floor((size - 1) / 2) % 2
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step
      for (const column of [right, right - 1]) {
        if (reserved[row][column]) continue
        // 最后几格没有数据可放，照标准填浅色，仍然要过遮罩。
        grid[row][column] = cursor < codewords.length * 8 ? (codewords[cursor >>> 3] >>> (7 - cursor % 8)) & 1 : 0
        cursor += 1
      }
    }
  }

  let best: Uint8Array[] = grid
  let bestScore = Infinity
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = grid.map((line, row) => line.map((cell, column) => (
      reserved[row][column] || !maskApplies(mask, row, column) ? cell : cell ^ 1
    )))
    writeFormat((row, column, dark) => { candidate[row][column] = dark ? 1 : 0 }, mask)
    const score = penalty(candidate)
    if (score < bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return { size, modules: best.map((line) => Array.from(line).join('')).join('') }
}
