import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { redactWrappedSecrets } from './wrapped-secrets'

const value = 'Zq8xW2mN4pR7tY1u'
const packed = (text: string) => Buffer.from(text).toString('base64')

describe('wrapped secrets', () => {
  it('hides a secret field in JSON that was escaped once or more and keeps the rest', () => {
    const json = JSON.stringify({ access_token: value, status: 401 })
    expect(redactWrappedSecrets(JSON.stringify(json))).toBe(JSON.stringify('{"access_token":"[REDACTED]","status":401}'))
    expect(redactWrappedSecrets(JSON.stringify(JSON.stringify(json)))).not.toContain(value)
    expect(redactWrappedSecrets(`{\\u0022token\\u0022:\\u0022${value}\\u0022,\\u0022a\\u0022:1}`)).toBe('{\\u0022token\\u0022:\\u0022[REDACTED]\\u0022,\\u0022a\\u0022:1}')
    expect(redactWrappedSecrets(`&quot;token&quot;:&quot;${value}&quot;`)).toBe('&quot;token&quot;:&quot;[REDACTED]&quot;')
  })

  it('reads past a quote inside the value and to the end of a cut-off value', () => {
    expect(redactWrappedSecrets(JSON.stringify(JSON.stringify({ password: `ab"${value}`, port: 1 })))).toBe(JSON.stringify('{"password":"[REDACTED]","port":1}'))
    expect(redactWrappedSecrets(`{\\"token\\":\\"${value}`)).not.toContain(value)
  })

  it('hides only the encoded parameter that carries a secret', () => {
    const inner = encodeURIComponent(`{"token":"${value}"}`)
    expect(redactWrappedSecrets(`https://a.example/cb?page=2&data=${inner}&next=%2Fhome`)).toBe('https://a.example/cb?page=2&data=[REDACTED]&next=%2Fhome')
    expect(redactWrappedSecrets(encodeURIComponent(inner))).toBe('[REDACTED]')
    expect(redactWrappedSecrets(`Authorization%3A+Basic+${value}`)).toBe('[REDACTED]')
    expect(redactWrappedSecrets(`access%5Ftoken=${value}`)).not.toContain(value)
  })

  it('hides base64, base64url and hex that carry a secret and leaves other encoded text', () => {
    const json = JSON.stringify({ token: value })
    for (const text of [packed(json), `prefix/${packed(json)}`, Buffer.from(json).toString('base64url'), Buffer.from(json).toString('hex'), encodeURIComponent(packed(json)), packed(packed(json))]) {
      expect(redactWrappedSecrets(`body ${text} end`), text).toBe('body [REDACTED] end')
    }
    for (const text of [packed('今天的会议改到下午三点开始'), '%E4%BD%A0%E5%A5%BD.png', 'https://example.com/a?b=1&c=%20', 'C:\\Users\\a\\b.txt', '{\\"max_tokens\\":\\"4096\\"}']) {
      expect(redactWrappedSecrets(text), text).toBe(text)
    }
  })

  it('never keeps a wrapped secret, with random inputs', () => {
    const wrap = fc.constantFrom<(text: string) => string>(
      (text) => text, encodeURIComponent, packed, (text) => Buffer.from(text).toString('hex'), (text) => JSON.stringify(text), (text) => JSON.stringify(JSON.stringify(text)),
    )
    const field = fc.constantFrom('token', 'password', 'api_key', 'x-api-key', 'client_secret', 'Cookie')
    const around = fc.constantFrom('', ' ', '：', '\n', '"', '(', 'body=')
    fc.assert(fc.property(field, wrap, wrap, around, around, fc.string({ maxLength: 12 }), (name, inner, outer, before, after, other) => {
      const text = outer(inner(JSON.stringify({ other, [name]: value })))
      const shown = redactWrappedSecrets(`${before}${text}${after}`)
      for (const spelling of [value, packed(value).slice(4, 16), Buffer.from(value).toString('hex')]) expect(shown).not.toContain(spelling)
    }), { numRuns: 5_000 })
  })
})
