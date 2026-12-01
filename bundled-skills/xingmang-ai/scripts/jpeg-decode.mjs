// JPEG decoder for shrinking reference images before they are uploaded (see
// reference-images.mjs). Plain Node only, like the rest of the skill, and
// written for this skill from the JPEG standard (ITU-T T.81): no third-party
// code is copied here, so there is nothing to list in the notices.
//
// Covers what cameras, phones and the web produce: 8-bit Huffman-coded JPEG,
// sequential (SOF0, SOF1) and progressive (SOF2), grey or three components,
// any sampling factors, restart intervals. Everything else (CMYK, 12-bit,
// arithmetic coding, lossless, hierarchical) throws: the caller then uploads
// the original file as before, which is always a correct answer.
//
// A 24-megapixel photo is 96 MB as RGBA. The file is therefore decoded to
// coefficients first (2 bytes per sample) and turned into pixels one MCU row
// at a time, each pixel row going straight to the caller, which averages it
// into the small picture it is building.

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
])

// 系数整张存着（每个采样 2 字节）。超过这个数就不解：9000x9000 的 4:2:0 照片约 243 MB，在这个数以内。
const MAX_COEFFICIENT_BYTES = 640 * 1024 * 1024
const MAX_SIDE = 65_535
const FAST_BITS = 9

export class JpegDecodeError extends Error {}

function fail(message) {
  throw new JpegDecodeError(message)
}

/**
 * Huffman table as the standard builds it (codes in order of length), plus a
 * lookup for the first FAST_BITS bits so that almost every symbol costs one
 * table read.
 */
function buildHuffmanTable(counts, symbols) {
  const maxCode = new Int32Array(18).fill(-1)
  const valueOffset = new Int32Array(17)
  const fast = new Uint16Array(1 << FAST_BITS)
  let code = 0
  let index = 0
  for (let length = 1; length <= 16; length += 1) {
    valueOffset[length] = index - code
    const count = counts[length - 1]
    if (count) {
      if (code + count > (1 << length)) fail('JPEG Huffman table is not a prefix code')
      if (length <= FAST_BITS) {
        for (let n = 0; n < count; n += 1) {
          const first = (code + n) << (FAST_BITS - length)
          const entry = (length << 8) | symbols[index + n]
          for (let fill = 0; fill < (1 << (FAST_BITS - length)); fill += 1) fast[first + fill] = entry
        }
      }
      code += count
      index += count
      maxCode[length] = code - 1
    }
    code <<= 1
  }
  return { maxCode, valueOffset, symbols, fast }
}

/**
 * Reads the entropy-coded bytes of one scan. A stuffed FF 00 is one FF byte;
 * any other marker ends the data, and from there on the reader hands out
 * zero bits and remembers that it ran dry.
 */
function createBitReader(bytes, start) {
  let position = start
  let buffer = 0
  let bitCount = 0
  let exhausted = false

  function fill() {
    while (bitCount <= 24) {
      let byte = 0
      if (position < bytes.length) {
        byte = bytes[position]
        if (byte === 0xff) {
          const next = position + 1 < bytes.length ? bytes[position + 1] : 0xd9
          if (next === 0) {
            position += 2
          } else {
            exhausted = true
            byte = 0
          }
        } else {
          position += 1
        }
      } else {
        exhausted = true
      }
      buffer = (buffer | (byte << (24 - bitCount))) >>> 0
      bitCount += 8
    }
  }

  function readBits(count) {
    if (count === 0) return 0
    if (bitCount < count) fill()
    const value = buffer >>> (32 - count)
    buffer = (buffer << count) >>> 0
    bitCount -= count
    return value
  }

  function readBit() {
    if (bitCount < 1) fill()
    const value = buffer >>> 31
    buffer = (buffer << 1) >>> 0
    bitCount -= 1
    return value
  }

  function decode(table) {
    if (bitCount < 16) fill()
    const entry = table.fast[buffer >>> (32 - FAST_BITS)]
    if (entry) {
      const length = entry >> 8
      buffer = (buffer << length) >>> 0
      bitCount -= length
      return entry & 0xff
    }
    let code = buffer >>> (32 - FAST_BITS)
    for (let length = FAST_BITS + 1; length <= 16; length += 1) {
      code = (code << 1) | ((buffer >>> (32 - length)) & 1)
      if (table.maxCode[length] >= 0 && code <= table.maxCode[length]) {
        buffer = (buffer << length) >>> 0
        bitCount -= length
        return table.symbols[table.valueOffset[length] + code]
      }
    }
    return fail('JPEG data holds a code that is in no Huffman table')
  }

  // 值的位数是 size，最高位是 0 的表示负数（标准的 EXTEND）。
  function receiveExtend(size) {
    if (size === 0) return 0
    const value = readBits(size)
    return value < (1 << (size - 1)) ? value - (1 << size) + 1 : value
  }

  /**
   * At a restart point: drops the padding bits and steps over the RSTn
   * marker. Returns false when the next marker is something else.
   */
  function restart() {
    buffer = 0
    bitCount = 0
    exhausted = false
    while (position + 1 < bytes.length && bytes[position] === 0xff && bytes[position + 1] === 0xff) position += 1
    if (position + 1 >= bytes.length || bytes[position] !== 0xff) return false
    const marker = bytes[position + 1]
    if (marker < 0xd0 || marker > 0xd7) return false
    position += 2
    return true
  }

  return {
    readBits,
    readBit,
    decode,
    receiveExtend,
    restart,
    get position() { return position },
    get exhausted() { return exhausted },
  }
}

function readUint16(bytes, offset) {
  if (offset + 1 >= bytes.length) fail('JPEG file ends in the middle of a segment')
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function parseFrame(bytes, offset, length, progressive) {
  if (length < 8) fail('JPEG frame header is too short')
  if (bytes[offset] !== 8) fail('only 8-bit JPEG is supported')
  const height = readUint16(bytes, offset + 1)
  const width = readUint16(bytes, offset + 3)
  const count = bytes[offset + 5]
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) fail('JPEG size is out of range')
  if (count !== 1 && count !== 3) fail('only grey and three-component JPEG is supported')
  if (length < 6 + count * 3) fail('JPEG frame header is too short')
  const components = []
  let maxH = 1
  let maxV = 1
  for (let index = 0; index < count; index += 1) {
    const base = offset + 6 + index * 3
    const h = bytes[base + 1] >> 4
    const v = bytes[base + 1] & 15
    if (h < 1 || h > 4 || v < 1 || v > 4) fail('JPEG sampling factor is out of range')
    if (bytes[base + 2] > 3) fail('JPEG quantization table number is out of range')
    components.push({ id: bytes[base], h, v, quantizationId: bytes[base + 2] })
    maxH = Math.max(maxH, h)
    maxV = Math.max(maxV, v)
  }
  const mcusPerLine = Math.ceil(width / (8 * maxH))
  const mcusPerColumn = Math.ceil(height / (8 * maxV))
  let coefficientBytes = 0
  for (const component of components) {
    // 单独一个分量的扫描按它自己的块数走；多个分量交织的扫描按整 MCU 走，行尾和最后一行会多出几块。
    component.blocksPerLine = Math.ceil(Math.ceil((width * component.h) / maxH) / 8)
    component.blocksPerColumn = Math.ceil(Math.ceil((height * component.v) / maxV) / 8)
    component.blockColumns = mcusPerLine * component.h
    component.blockRows = mcusPerColumn * component.v
    coefficientBytes += component.blockColumns * component.blockRows * 64 * 2
  }
  if (coefficientBytes > MAX_COEFFICIENT_BYTES) fail('JPEG is too large to decode here')
  for (const component of components) {
    component.coefficients = new Int16Array(component.blockColumns * component.blockRows * 64)
  }
  return { width, height, progressive, components, maxH, maxV, mcusPerLine, mcusPerColumn }
}

function decodeBaselineBlock(reader, coefficients, base, component) {
  const size = reader.decode(component.dcTable)
  component.prediction += reader.receiveExtend(size)
  coefficients[base] = component.prediction
  let k = 1
  while (k < 64) {
    const symbol = reader.decode(component.acTable)
    const size = symbol & 15
    const run = symbol >> 4
    if (size === 0) {
      if (run < 15) break
      k += 16
      continue
    }
    k += run
    if (k > 63) fail('JPEG block runs past its 64 coefficients')
    coefficients[base + ZIGZAG[k]] = reader.receiveExtend(size)
    k += 1
  }
}

function decodeDcFirst(reader, coefficients, base, component, scan) {
  const size = reader.decode(component.dcTable)
  component.prediction += reader.receiveExtend(size)
  coefficients[base] = component.prediction * (1 << scan.low)
}

function decodeDcRefine(reader, coefficients, base, component, scan) {
  if (reader.readBit()) coefficients[base] |= 1 << scan.low
}

function decodeAcFirst(reader, coefficients, base, component, scan) {
  if (scan.endOfBandRun > 0) {
    scan.endOfBandRun -= 1
    return
  }
  let k = scan.spectralStart
  while (k <= scan.spectralEnd) {
    const symbol = reader.decode(component.acTable)
    const size = symbol & 15
    const run = symbol >> 4
    if (size === 0) {
      if (run < 15) {
        scan.endOfBandRun = (1 << run) - 1 + (run ? reader.readBits(run) : 0)
        break
      }
      k += 16
      continue
    }
    k += run
    if (k > 63) fail('JPEG block runs past its 64 coefficients')
    coefficients[base + ZIGZAG[k]] = reader.receiveExtend(size) * (1 << scan.low)
    k += 1
  }
}

// 这一位上给已经非零的系数补一位精度：读到 1 才动，已经有这一位的不动。
function refineCoefficient(reader, coefficients, index, plus, minus) {
  if (!reader.readBit()) return
  const value = coefficients[index]
  if ((value & plus) === 0) coefficients[index] = value >= 0 ? value + plus : value + minus
}

function decodeAcRefine(reader, coefficients, base, component, scan) {
  const plus = 1 << scan.low
  const minus = -1 << scan.low
  let k = scan.spectralStart
  if (scan.endOfBandRun === 0) {
    while (k <= scan.spectralEnd) {
      const symbol = reader.decode(component.acTable)
      let run = symbol >> 4
      let value = 0
      if (symbol & 15) {
        // 新出现的系数只可能是正负一个单位。
        value = reader.readBit() ? plus : minus
      } else if (run < 15) {
        scan.endOfBandRun = 1 << run
        if (run) scan.endOfBandRun += reader.readBits(run)
        break
      }
      // 往前走过 run 个原来是零的系数，路上碰到的非零系数各补一位；停在要放新系数的那个零上。
      while (k <= scan.spectralEnd) {
        const index = base + ZIGZAG[k]
        if (coefficients[index] !== 0) {
          refineCoefficient(reader, coefficients, index, plus, minus)
        } else {
          run -= 1
          if (run < 0) break
        }
        k += 1
      }
      if (value && k <= scan.spectralEnd) coefficients[base + ZIGZAG[k]] = value
      k += 1
    }
  }
  if (scan.endOfBandRun > 0) {
    for (; k <= scan.spectralEnd; k += 1) {
      const index = base + ZIGZAG[k]
      if (coefficients[index] !== 0) refineCoefficient(reader, coefficients, index, plus, minus)
    }
    scan.endOfBandRun -= 1
  }
}

function decodeScan(bytes, offset, length, frame, tables, restartInterval) {
  const count = bytes[offset]
  if (count < 1 || count > frame.components.length || length < 4 + count * 2) fail('JPEG scan header is not valid')
  const scanComponents = []
  for (let index = 0; index < count; index += 1) {
    const id = bytes[offset + 1 + index * 2]
    const selector = bytes[offset + 2 + index * 2]
    const component = frame.components.find((entry) => entry.id === id)
    if (!component || scanComponents.includes(component)) fail('JPEG scan names a component the frame does not have')
    component.dcTable = tables.dc[selector >> 4]
    component.acTable = tables.ac[selector & 15]
    scanComponents.push(component)
  }
  const parameters = offset + 1 + count * 2
  const scan = {
    spectralStart: bytes[parameters],
    spectralEnd: bytes[parameters + 1],
    high: bytes[parameters + 2] >> 4,
    low: bytes[parameters + 2] & 15,
    endOfBandRun: 0,
  }
  let decodeBlock
  if (!frame.progressive) {
    decodeBlock = decodeBaselineBlock
  } else {
    if (scan.spectralStart > scan.spectralEnd || scan.spectralEnd > 63 || scan.low > 13) fail('JPEG scan parameters are not valid')
    if (scan.spectralStart === 0) {
      if (scan.spectralEnd !== 0) fail('JPEG scan mixes DC and AC coefficients')
      decodeBlock = scan.high === 0 ? decodeDcFirst : decodeDcRefine
    } else {
      if (count !== 1) fail('JPEG AC scan holds more than one component')
      decodeBlock = scan.high === 0 ? decodeAcFirst : decodeAcRefine
    }
  }
  const needsDc = !frame.progressive || (scan.spectralStart === 0 && scan.high === 0)
  const needsAc = !frame.progressive || scan.spectralStart > 0
  for (const component of scanComponents) {
    if (needsDc && !component.dcTable) fail('JPEG scan uses a Huffman table that was never defined')
    if (needsAc && !component.acTable) fail('JPEG scan uses a Huffman table that was never defined')
    component.prediction = 0
  }

  const reader = createBitReader(bytes, offset + length)
  const single = count === 1
  const lineUnits = single ? scanComponents[0].blocksPerLine : frame.mcusPerLine
  const total = single ? lineUnits * scanComponents[0].blocksPerColumn : lineUnits * frame.mcusPerColumn
  for (let unit = 0; unit < total; unit += 1) {
    if (restartInterval && unit > 0 && unit % restartInterval === 0) {
      if (!reader.restart()) fail('JPEG restart marker is missing')
      for (const component of scanComponents) component.prediction = 0
      scan.endOfBandRun = 0
    }
    const row = Math.floor(unit / lineUnits)
    const column = unit - row * lineUnits
    if (single) {
      const component = scanComponents[0]
      decodeBlock(reader, component.coefficients, (row * component.blockColumns + column) * 64, component, scan)
      continue
    }
    for (const component of scanComponents) {
      for (let v = 0; v < component.v; v += 1) {
        const blockRow = row * component.v + v
        for (let h = 0; h < component.h; h += 1) {
          decodeBlock(reader, component.coefficients, (blockRow * component.blockColumns + column * component.h + h) * 64, component, scan)
        }
      }
    }
  }
  return reader.position
}

const FIX_0_298631336 = 2446
const FIX_0_390180644 = 3196
const FIX_0_541196100 = 4433
const FIX_0_765366865 = 6270
const FIX_0_899976223 = 7373
const FIX_1_175875602 = 9633
const FIX_1_501321110 = 12299
const FIX_1_847759065 = 15137
const FIX_1_961570560 = 16069
const FIX_2_053119869 = 16819
const FIX_2_562915447 = 20995
const FIX_3_072711026 = 25172

function clampByte(value) {
  return value < 0 ? 0 : value > 255 ? 255 : value
}

/**
 * Inverse DCT of one block (the accurate integer method of Loeffler, Ligtenberg
 * and Moschytz, 13-bit constants). Reads 64 coefficients, multiplies them by
 * the quantization table and writes 8 rows of 8 samples into `output`.
 */
function inverseDct(coefficients, base, quantization, workspace, output, outputOffset, outputStride) {
  for (let column = 0; column < 8; column += 1) {
    const in0 = coefficients[base + column] * quantization[column]
    const in1 = coefficients[base + 8 + column] * quantization[8 + column]
    const in2 = coefficients[base + 16 + column] * quantization[16 + column]
    const in3 = coefficients[base + 24 + column] * quantization[24 + column]
    const in4 = coefficients[base + 32 + column] * quantization[32 + column]
    const in5 = coefficients[base + 40 + column] * quantization[40 + column]
    const in6 = coefficients[base + 48 + column] * quantization[48 + column]
    const in7 = coefficients[base + 56 + column] * quantization[56 + column]
    if ((in1 | in2 | in3 | in4 | in5 | in6 | in7) === 0) {
      const flat = in0 << 2
      for (let row = 0; row < 8; row += 1) workspace[row * 8 + column] = flat
      continue
    }
    const z1 = (in2 + in6) * FIX_0_541196100
    const even2 = z1 - in6 * FIX_1_847759065
    const even3 = z1 + in2 * FIX_0_765366865
    const even0 = (in0 + in4) << 13
    const even1 = (in0 - in4) << 13
    const a0 = even0 + even3
    const a3 = even0 - even3
    const a1 = even1 + even2
    const a2 = even1 - even2
    const s1 = in7 + in1
    const s2 = in5 + in3
    const s3 = in7 + in3
    const s4 = in5 + in1
    const s5 = (s3 + s4) * FIX_1_175875602
    const r1 = -s1 * FIX_0_899976223
    const r2 = -s2 * FIX_2_562915447
    const r3 = -s3 * FIX_1_961570560 + s5
    const r4 = -s4 * FIX_0_390180644 + s5
    const b0 = in7 * FIX_0_298631336 + r1 + r3
    const b1 = in5 * FIX_2_053119869 + r2 + r4
    const b2 = in3 * FIX_3_072711026 + r2 + r3
    const b3 = in1 * FIX_1_501321110 + r1 + r4
    workspace[column] = (a0 + b3 + 1024) >> 11
    workspace[56 + column] = (a0 - b3 + 1024) >> 11
    workspace[8 + column] = (a1 + b2 + 1024) >> 11
    workspace[48 + column] = (a1 - b2 + 1024) >> 11
    workspace[16 + column] = (a2 + b1 + 1024) >> 11
    workspace[40 + column] = (a2 - b1 + 1024) >> 11
    workspace[24 + column] = (a3 + b0 + 1024) >> 11
    workspace[32 + column] = (a3 - b0 + 1024) >> 11
  }
  for (let row = 0; row < 8; row += 1) {
    const at = row * 8
    const in0 = workspace[at]
    const in1 = workspace[at + 1]
    const in2 = workspace[at + 2]
    const in3 = workspace[at + 3]
    const in4 = workspace[at + 4]
    const in5 = workspace[at + 5]
    const in6 = workspace[at + 6]
    const in7 = workspace[at + 7]
    const out = outputOffset + row * outputStride
    if ((in1 | in2 | in3 | in4 | in5 | in6 | in7) === 0) {
      const flat = clampByte(((in0 + 16) >> 5) + 128)
      for (let column = 0; column < 8; column += 1) output[out + column] = flat
      continue
    }
    const z1 = (in2 + in6) * FIX_0_541196100
    const even2 = z1 - in6 * FIX_1_847759065
    const even3 = z1 + in2 * FIX_0_765366865
    const even0 = (in0 + in4) << 13
    const even1 = (in0 - in4) << 13
    const a0 = even0 + even3
    const a3 = even0 - even3
    const a1 = even1 + even2
    const a2 = even1 - even2
    const s1 = in7 + in1
    const s2 = in5 + in3
    const s3 = in7 + in3
    const s4 = in5 + in1
    const s5 = (s3 + s4) * FIX_1_175875602
    const r1 = -s1 * FIX_0_899976223
    const r2 = -s2 * FIX_2_562915447
    const r3 = -s3 * FIX_1_961570560 + s5
    const r4 = -s4 * FIX_0_390180644 + s5
    const b0 = in7 * FIX_0_298631336 + r1 + r3
    const b1 = in5 * FIX_2_053119869 + r2 + r4
    const b2 = in3 * FIX_3_072711026 + r2 + r3
    const b3 = in1 * FIX_1_501321110 + r1 + r4
    output[out] = clampByte(((a0 + b3 + 131072) >> 18) + 128)
    output[out + 7] = clampByte(((a0 - b3 + 131072) >> 18) + 128)
    output[out + 1] = clampByte(((a1 + b2 + 131072) >> 18) + 128)
    output[out + 6] = clampByte(((a1 - b2 + 131072) >> 18) + 128)
    output[out + 2] = clampByte(((a2 + b1 + 131072) >> 18) + 128)
    output[out + 5] = clampByte(((a2 - b1 + 131072) >> 18) + 128)
    output[out + 3] = clampByte(((a3 + b0 + 131072) >> 18) + 128)
    output[out + 4] = clampByte(((a3 - b0 + 131072) >> 18) + 128)
  }
}

// 三个分量默认是 YCbCr。Adobe 段写明不转换的，或者分量就叫 R、G、B 的，才是直接存的 RGB。
function storesRgb(frame, adobeTransform, hasJfif) {
  if (frame.components.length !== 3) return false
  if (adobeTransform !== null) return adobeTransform === 0
  if (hasJfif) return false
  const [first, second, third] = frame.components
  return first.id === 0x52 && second.id === 0x47 && third.id === 0x42
}

/**
 * Turns the decoded coefficients into pixels, one MCU row at a time, and
 * calls onRow(y, row) for every pixel row from top to bottom. `row` holds
 * width * 3 bytes (R, G, B) and is reused between calls.
 */
function emitRows(frame, quantizationTables, rgb, onRow) {
  const { width, height, components, maxH, maxV } = frame
  const mcuHeight = 8 * maxV
  const workspace = new Int32Array(64)
  for (const component of components) {
    component.quantization = quantizationTables[component.quantizationId]
    if (!component.quantization) fail('JPEG frame uses a quantization table that was never defined')
    component.stride = component.blockColumns * 8
    component.samples = new Uint8Array(component.stride * component.v * 8)
    // 色度分量比亮度小：每个输出像素取它落在的那个采样（缩小时再做平均，不必在这里插值）。
    component.columns = new Int32Array(width)
    for (let x = 0; x < width; x += 1) component.columns[x] = Math.floor((x * component.h) / maxH)
  }
  const row = new Uint8Array(width * 3)
  const grey = components.length === 1
  for (let mcuRow = 0; mcuRow < frame.mcusPerColumn; mcuRow += 1) {
    for (const component of components) {
      for (let v = 0; v < component.v; v += 1) {
        const blockRow = mcuRow * component.v + v
        for (let blockColumn = 0; blockColumn < component.blockColumns; blockColumn += 1) {
          inverseDct(
            component.coefficients, (blockRow * component.blockColumns + blockColumn) * 64, component.quantization,
            workspace, component.samples, v * 8 * component.stride + blockColumn * 8, component.stride,
          )
        }
      }
    }
    const firstY = mcuRow * mcuHeight
    const lastY = Math.min(height, firstY + mcuHeight)
    for (let y = firstY; y < lastY; y += 1) {
      const local = y - firstY
      const first = components[0]
      const firstRow = Math.floor((local * first.v) / maxV) * first.stride
      if (grey) {
        for (let x = 0; x < width; x += 1) {
          const value = first.samples[firstRow + first.columns[x]]
          row[x * 3] = value
          row[x * 3 + 1] = value
          row[x * 3 + 2] = value
        }
      } else {
        const second = components[1]
        const third = components[2]
        const secondRow = Math.floor((local * second.v) / maxV) * second.stride
        const thirdRow = Math.floor((local * third.v) / maxV) * third.stride
        for (let x = 0; x < width; x += 1) {
          const a = first.samples[firstRow + first.columns[x]]
          const b = second.samples[secondRow + second.columns[x]]
          const c = third.samples[thirdRow + third.columns[x]]
          if (rgb) {
            row[x * 3] = a
            row[x * 3 + 1] = b
            row[x * 3 + 2] = c
          } else {
            const blue = b - 128
            const red = c - 128
            row[x * 3] = clampByte(Math.round(a + 1.402 * red))
            row[x * 3 + 1] = clampByte(Math.round(a - 0.344136 * blue - 0.714136 * red))
            row[x * 3 + 2] = clampByte(Math.round(a + 1.772 * blue))
          }
        }
      }
      onRow(y, row)
    }
  }
}

/**
 * Decodes a JPEG. onHeader({ width, height }) is called once, before any
 * pixel; onRow(y, row) then once per pixel row, top to bottom, with
 * width * 3 bytes of R, G, B in a buffer that is reused between calls.
 * Throws JpegDecodeError for anything it cannot decode exactly.
 */
export function decodeJpegRows(bytes, onHeader, onRow) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) fail('not a JPEG file')
  const quantizationTables = []
  const tables = { dc: [], ac: [] }
  let frame = null
  let restartInterval = 0
  let adobeTransform = null
  let hasJfif = false
  let scans = 0
  let offset = 2
  let finished = false
  while (!finished && offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      // 扫描数据后面多出来的字节：往后找下一个标记。
      offset += 1
      continue
    }
    const marker = bytes[offset + 1]
    if (marker === undefined) break
    if (marker === 0xff) {
      offset += 1
      continue
    }
    offset += 2
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9) break
    const length = readUint16(bytes, offset)
    if (length < 2 || offset + length > bytes.length) fail('JPEG segment runs past the end of the file')
    const body = offset + 2
    const bodyLength = length - 2
    if (marker === 0xdb) {
      let at = body
      while (at < body + bodyLength) {
        const precision = bytes[at] >> 4
        const id = bytes[at] & 15
        if (id > 3 || precision > 1) fail('JPEG quantization table is not valid')
        const size = precision ? 128 : 64
        if (at + 1 + size > body + bodyLength) fail('JPEG quantization table is cut short')
        const table = new Int32Array(64)
        for (let index = 0; index < 64; index += 1) {
          table[ZIGZAG[index]] = precision ? readUint16(bytes, at + 1 + index * 2) : bytes[at + 1 + index]
        }
        quantizationTables[id] = table
        at += 1 + size
      }
    } else if (marker === 0xc4) {
      let at = body
      while (at < body + bodyLength) {
        const tableClass = bytes[at] >> 4
        const id = bytes[at] & 15
        if (tableClass > 1 || id > 3 || at + 17 > body + bodyLength) fail('JPEG Huffman table is not valid')
        const counts = bytes.subarray(at + 1, at + 17)
        let total = 0
        for (const count of counts) total += count
        if (total > 256 || at + 17 + total > body + bodyLength) fail('JPEG Huffman table is cut short')
        const table = buildHuffmanTable(counts, bytes.subarray(at + 17, at + 17 + total))
        if (tableClass === 0) tables.dc[id] = table
        else tables.ac[id] = table
        at += 17 + total
      }
    } else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame) fail('JPEG with more than one frame is not supported')
      frame = parseFrame(bytes, body, bodyLength, marker === 0xc2)
      onHeader({ width: frame.width, height: frame.height })
    } else if (marker === 0xc3 || (marker >= 0xc5 && marker <= 0xcf && marker !== 0xc8 && marker !== 0xcc)) {
      fail('this kind of JPEG (lossless, hierarchical or arithmetic-coded) is not supported')
    } else if (marker === 0xcc) {
      fail('arithmetic-coded JPEG is not supported')
    } else if (marker === 0xdd) {
      if (bodyLength < 2) fail('JPEG restart interval is cut short')
      restartInterval = readUint16(bytes, body)
    } else if (marker === 0xe0) {
      if (bodyLength >= 5 && bytes[body] === 0x4a && bytes[body + 1] === 0x46 && bytes[body + 2] === 0x49 && bytes[body + 3] === 0x46 && bytes[body + 4] === 0) hasJfif = true
    } else if (marker === 0xee) {
      if (bodyLength >= 12 && bytes[body] === 0x41 && bytes[body + 1] === 0x64 && bytes[body + 2] === 0x6f && bytes[body + 3] === 0x62 && bytes[body + 4] === 0x65) {
        adobeTransform = bytes[body + 11]
      }
    } else if (marker === 0xda) {
      if (!frame) fail('JPEG scan comes before the frame header')
      offset = decodeScan(bytes, body, bodyLength, frame, tables, restartInterval)
      scans += 1
      // 顺序编码的图一个分量只出现在一个扫描里，全部分量都到齐就不用再往后读了。
      continue
    } else if (marker === 0xdc) {
      fail('JPEG that defines its height after the first scan is not supported')
    }
    offset += length
  }
  if (!frame || scans === 0) fail('JPEG holds no image data')
  emitRows(frame, quantizationTables, storesRgb(frame, adobeTransform, hasJfif), onRow)
}
