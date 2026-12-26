import { describe, expect, it } from 'vitest'
import { buildQrModules } from './qr-modules'

// 对照用的样子由另一套二维码程序按同样的容错和遮罩画出来，再用第三套程序扫过，读出来的字一致。
const linkRows = [
  '111111101111010011110001101111111',
  '100000101010110010100111101000001',
  '101110100111100001011110001011101',
  '101110101001101110001111101011101',
  '101110100100101000001101001011101',
  '100000100110001001111100001000001',
  '111111101010101010101010101111111',
  '000000001010100001001000000000000',
  '101101110111101011110100101001011',
  '010010001000000010011101001101101',
  '000101110010001001001001111111011',
  '100010001010011110111000011101010',
  '101000100010100100110100000111010',
  '100011010011000011100010010100010',
  '101110101101110110100000101001000',
  '101111001000010010111110111001100',
  '000111111000011110111111011010100',
  '101010001001111101001101101011001',
  '101101100011101111000010111110110',
  '100001000110000110001101111010010',
  '010111100110110100111001100001110',
  '110101010011010100100001100000101',
  '001010111100001011100001001101111',
  '011100000100101010110011011010010',
  '100000110001100101001010111111011',
  '000000001101010101110001100011010',
  '111111101011111010011011101010000',
  '100000101111110110001111100011110',
  '101110100010001001011001111110100',
  '101110101001010000111001000101111',
  '101110101011101001110101101101000',
  '100000100000010111110011001110001',
  '111111101010011101100101000010100',
]

describe('buildQrModules', () => {
  it('draws the same grid as an independent encoder', () => {
    expect(buildQrModules('https://relay.example.test/register?aff=AB12')).toEqual({ size: linkRows.length, modules: linkRows.join('') })
  })

  it('grows with the text and refuses what does not fit', () => {
    expect(buildQrModules('x'.repeat(14))?.size).toBe(21)
    expect(buildQrModules('x'.repeat(15))?.size).toBe(25)
    expect(buildQrModules('x'.repeat(180))?.size).toBe(53)
    expect(buildQrModules('x'.repeat(181))?.size).toBe(57)
    expect(buildQrModules('x'.repeat(213))?.size).toBe(57)
    expect(buildQrModules('x'.repeat(214))).toBeNull()
    expect(buildQrModules('')).toBeNull()
  })

  it('counts bytes, not characters', () => {
    expect(buildQrModules('好'.repeat(4))?.size).toBe(21)
    expect(buildQrModules('好'.repeat(5))?.size).toBe(25)
  })

  it('always keeps the three corner patterns and the dark module', () => {
    for (const length of [1, 40, 120, 200]) {
      const qr = buildQrModules('a'.repeat(length))!
      const row = (index: number) => qr.modules.slice(index * qr.size, (index + 1) * qr.size)
      expect(qr.modules).toHaveLength(qr.size * qr.size)
      expect(row(0).slice(0, 8)).toBe('11111110')
      expect(row(0).slice(-8)).toBe('01111111')
      expect(row(qr.size - 1).slice(0, 8)).toBe('11111110')
      expect(row(qr.size - 8)[8]).toBe('1')
    }
  })
})
