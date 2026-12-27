import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { cutAtBreak, redactWrappedSecrets, unescapeOnce } from './wrapped-secrets'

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

  it('hides a value with real line breaks in it up to its closing quote', () => {
    for (const quote of ['\\"', '\\u0022', '&quot;']) {
      const text = `{${quote}password${quote}:${quote}first\n${value}\r\nlast${quote},${quote}port${quote}:1}\nafter`
      expect(redactWrappedSecrets(text), quote).toBe(`{${quote}password${quote}:${quote}[REDACTED]${quote},${quote}port${quote}:1}\nafter`)
    }
  })

  it('stops a cut-off value at the end of its line', () => {
    expect(redactWrappedSecrets(`{\\"token\\":\\"${value}\n请回复「同意 3」或「拒绝 3」。`)).toBe('{\\"token\\":\\"[REDACTED]\n请回复「同意 3」或「拒绝 3」。')
    expect(redactWrappedSecrets(`{\\"token\\":\\"${value}\n后面的讲解`)).toBe('{\\"token\\":\\"[REDACTED]\n后面的讲解')
  })

  it('recognises a secret whose letters or name are escaped, once or twice', () => {
    const spell = (text: string) => [...text].map((letter) => `\\u${letter.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
    const twice = (text: string) => JSON.stringify(text).slice(1, -1)
    for (const text of [spell(`sk-${value}${value}`), `{"to\\u006ben":"${value}"}`, `{\\"to\\u006ben\\":\\"${value}\\"}`, `token\\u003d${value}`, `token&#61;${value}`, `token&#x3d;${value}`, `token\\x3d${value}`]) {
      for (const shown of [text, twice(text), twice(twice(text))].map((escaped) => redactWrappedSecrets(`before ${escaped}\nafter`))) {
        expect(unescapeOnce(unescapeOnce(unescapeOnce(shown))), text).not.toContain(value)
        expect(shown).toContain('before ')
        expect(shown.endsWith('\nafter')).toBe(true)
      }
    }
    for (const text of ['C:\\new\\table\\x41.txt', "sed 's/a\\/b/c\\n/'", '{\\"a\\":\\"\\u4f60\\u597d\\"}', 'a &amp; b &lt;c&gt;']) expect(redactWrappedSecrets(text), text).toBe(text)
  })

  it('finishes quickly on huge unbroken text and never lets it through half read', () => {
    const started = Date.now()
    expect(redactWrappedSecrets(encodeURIComponent('密').repeat(600_000))).toBe('[REDACTED]')
    expect(redactWrappedSecrets('A'.repeat(6_000_000))).toBe('[REDACTED]')
    redactWrappedSecrets('{\\"token\\":\\\\"a\n'.repeat(50_000))
    redactWrappedSecrets('token&quot;:&quot;\\'.repeat(50_000))
    expect(redactWrappedSecrets('\\u0061'.repeat(200_000))).not.toContain('aaaa')
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(cutAtBreak(`one two ${value}`, 12)).toBe('one two')
    expect(cutAtBreak(value, 8)).toBe('')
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
