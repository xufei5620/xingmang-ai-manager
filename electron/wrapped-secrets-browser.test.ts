import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { decodePercent, redactWrappedSecrets } from './wrapped-secrets'

function withoutBuffer<T>(run: () => T): T {
  vi.stubGlobal('Buffer', undefined)
  try {
    return run()
  } finally {
    vi.unstubAllGlobals()
  }
}

describe('wrapped secrets without a Node global in the renderer', () => {
  it('keeps the BOM and replaces malformed UTF-8 within each percent-encoded run', () => {
    const input = '%EF%BB%BF%E9%82%AE/%F0%9F%94%8D%FF%E9%82%ZZ+%20'
    expect(withoutBuffer(() => decodePercent(input))).toBe('\uFEFF邮/🔍��%ZZ+ ')
  })

  it('still inspects complete bytes before a dangling base64 symbol or hex digit', () => {
    const plain = Buffer.from('pwd=xy')
    for (const packed of [plain.toString('base64') + 'A=', 'f' + plain.toString('hex') + 'A']) {
      expect(withoutBuffer(() => redactWrappedSecrets(packed))).toBe('[REDACTED]')
    }
  })

  it('only treats a short printable base64 payload as complete when the unused bits are zero', () => {
    const input = 'aGVsbG8= aGVsbG8 aGVsbG9= aGVsbG9'
    expect(withoutBuffer(() => redactWrappedSecrets(input, { hideAllPacked: true })))
      .toBe('[REDACTED] [REDACTED] aGVsbG9= aGVsbG9')
  })

  it('matches Node percent decoding for random byte sequences', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), (bytes) => {
      const encoded = Array.from(bytes, (byte) => '%' + byte.toString(16).padStart(2, '0')).join('')
      expect(withoutBuffer(() => decodePercent(encoded))).toBe(Buffer.from(bytes).toString('utf8'))
    }))
  })

  it('finds readable UTF-8 between binary bytes in random base64, base64url and hex payloads', () => {
    const text = fc.string({ unit: fc.constantFrom(...'aZ09邮件中文'), maxLength: 16 })
    fc.assert(fc.property(text, fc.constantFrom('base64', 'base64url', 'hex'), (suffix, encoding) => {
      // The first three bytes exercise both URL alphabet substitutions. The
      // continuation byte 0x82 in 邮 must remain a byte, not Windows-1252 text.
      const known = '邮箱' + suffix
      const packed = Buffer.concat([Buffer.of(251, 255, 0), Buffer.from(known), Buffer.of(0)]).toString(encoding)
      expect(withoutBuffer(() => redactWrappedSecrets(packed, { mentions: (piece) => piece === known })))
        .toBe('[REDACTED]')
    }))
  })
})
