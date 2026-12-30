import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { cutAtBreak, redactTruncatedSuffix, redactWrappedSecrets, unescapeOnce } from './wrapped-secrets'

const value = 'Zq8xW2mN4pR7tY1u'
const packed = (text: string) => Buffer.from(text).toString('base64')

describe('wrapped secrets', () => {
  it('hides credentials shorter than the old readable byte threshold in all supported encodings', () => {
    for (const plain of ['token=xy', 'pwd=xy', 'sk-abcdef', 'otp=123456', 'a@b.co']) {
      for (const encoding of ['base64', 'base64url', 'hex'] as const) {
        const encoded = Buffer.from(plain).toString(encoding)
        expect(redactWrappedSecrets('before ' + encoded + ' after'), encoding).toBe('before [REDACTED] after')
      }
    }
    for (const text of ['npm install -g @openai/codex', 'versions 1.0.0', 'request 3f2c9a1e-77b0-4d1c-9a55-0c1b2d3e4f5a', packed('visible')]) {
      expect(redactWrappedSecrets(text)).toBe(text)
    }
  })

  it('recognises a short caller-provided value in a packed payload', () => {
    const redactPlain = (text: string) => text.replaceAll('Zq8xW2', '[REDACTED]')
    for (const encoded of [packed('Zq8xW2'), Buffer.from('Zq8xW2').toString('hex')]) {
      expect(redactWrappedSecrets(encoded, { redactPlain })).toBe('[REDACTED]')
    }
  })

  it('checks complete three-byte known values without treating every short word as packed data', () => {
    const redactPlain = (text: string) => text.replaceAll('Zq8', '[REDACTED]')
    for (const encoded of [packed('Zq8'), Buffer.from('Zq8').toString('hex')]) {
      expect(redactWrappedSecrets(encoded, { redactPlain })).toBe('[REDACTED]')
    }
    expect(redactWrappedSecrets('node boot failed', { redactPlain })).toBe('node boot failed')
  })

  it('hides a complete short printable payload in diagnostics without hiding checksums or protocol names', () => {
    const options = { hideAllPacked: true }
    for (const encoded of [packed('private'), Buffer.from('邮件').toString('hex')]) {
      expect(redactWrappedSecrets(encoded, options)).toBe('[REDACTED]')
    }
    for (const text of ['app:///dist/assets/main.js', 'elapsedMilliseconds', 'sha512-many-words', 'd41d8cd98f00b204e9800998ecf8427e5a5a5a5a']) {
      expect(redactWrappedSecrets(text, options)).toBe(text)
    }
  })

  it('checks bounded short identifiers against known values and still hides packed words and codes', () => {
    const options = { hideAllPacked: true }
    for (const raw of ['ABCDE', '19650', '123456', 'private', '短语', 'a@b.co', 'pwd=x']) {
      for (const encoding of ['base64', 'base64url', 'hex'] as const) {
        expect(redactWrappedSecrets(Buffer.from(raw).toString(encoding), options), raw).toBe('[REDACTED]')
      }
    }
    fc.assert(fc.property(fc.integer({ min: 100000, max: 999999 }), (n) => {
      const code = Buffer.from(String(n)).toString('hex')
      expect(redactWrappedSecrets(code, options)).toBe('[REDACTED]')
    }))
    for (const label of ['fileSystems', 'all-file', 'allCalls', '3132333435']) {
      const known = Buffer.from(label, /^\d+$/.test(label) ? 'hex' : 'base64url').toString()
      expect(redactWrappedSecrets(label, { ...options, mentions: (part) => part === known })).toBe('[REDACTED]')
    }
  })

  it('distinguishes long ordinary letters from oversized encoded blobs at the diagnostic display limit', () => {
    for (const plain of ['A', 'x', 'status', 'PlainText']) {
      const source = plain.repeat(Math.ceil(204_096 / plain.length))
      expect(redactWrappedSecrets(source, { hideAllPacked: true }) === source, plain).toBe(true)
    }
  })

  it('never slices a privacy marker into a misleading fragment', () => {
    for (const marker of ['[REDACTED]', '[已隐去]', '[REDACTED_EMAIL]', '[REDACTED_URL]', '[ABSOLUTE_PATH]']) {
      expect(cutAtBreak('正文' + marker + '后面', 2 + marker.length - 1)).toBe('正文')
    }
  })

  it('keeps a long opaque run and the remaining privacy labels intact at a display boundary', () => {
    expect(cutAtBreak('Zq8x'.repeat(100), 300)).toBe('')
    for (const marker of ['[IP]', '[文件]', '%USERPROFILE%']) {
      expect(cutAtBreak('正文' + marker + '后面', 2 + marker.length - 1)).toBe('正文')
    }
  })

  it('retains complete sentences and labels while a log is waiting for configured values', () => {
    const prose = 'Reading local configuration. '.repeat(100)
    expect(cutAtBreak(prose + 'opaqueMarker word two', prose.length + 18, 'pending-secrets')).toBe(prose.trimEnd())
    expect(cutAtBreak('正文[文件]opaqueMarker', 10, 'pending-secrets')).toBe('正文[文件]')
    expect(cutAtBreak('正文opaqueMarker word two', 20, 'pending-secrets')).toBe('正文')
  })

  it('keeps complete words of ordinary log prose without cutting through a trailing value', () => {
    const prose = 'Cannot find the installation directory ' + 'disk space low '.repeat(600)
    fc.assert(fc.property(fc.integer({ min: 8000, max: 8192 }), (limit) => {
      const text = prose.slice(0, limit - 18) + ' opaqueMarker word two'
      const shown = cutAtBreak(text, limit, 'pending-secrets')
      expect(shown.startsWith(prose.slice(0, 200))).toBe(true)
      expect(shown.includes('opaque')).toBe(false)
      expect(shown.length).toBeLessThanOrEqual(limit)
    }))
  })

  it('keeps the cause of a long system log with a diagnostic prefix', () => {
    for (const label of ['[WARN] ', 'ENOENT: ', '404 - ', 'npm ERR! code EACCES ']) {
      const cause = label + 'Cannot find the installation directory'
      const shown = cutAtBreak(cause + ' disk space low'.repeat(600), 8192, 'pending-secrets')
      expect(shown.startsWith(cause)).toBe(true)
    }
  })

  it('keeps punctuation, version pins and ordinary file names when a long log is still awaiting configuration', () => {
    for (const reason of ['disk space low, ', 'disk space low,', '19.0.1 failed, ', 'missing: react@19.0.1, vite@8.0.3, ', 'Cannot load manifest.json, ']) {
      const text = reason.repeat(600).slice(0, 8193)
      expect(cutAtBreak(text, 8192, 'pending-secrets').startsWith(text.slice(0, 200)), reason).toBe(true)
    }
  })

  it('removes every overlap at a persisted cut, even when later configuration is the only evidence', () => {
    const tail = '[TRUNCATED]'
    for (const value of ['marker. one two', 'marker。其余', 'marker，剩下', 'marker[文件]rest', 'abababababc']) {
      for (let length = 1; length <= value.length; length++) {
        const input = '正常记录 ' + value.slice(0, length) + tail
        expect(redactTruncatedSuffix(input, [value])).toBe('正常记录 [REDACTED]' + tail)
      }
    }
    expect(redactTruncatedSuffix('marker', ['marker. one two'])).toBe('marker')
    expect(redactTruncatedSuffix('safe' + tail, ['marker. one two'])).toBe('safe' + tail)
    // A message can hold two shortened layers, so every cut is checked, not only the last one.
    expect(redactTruncatedSuffix(`first marker. one${tail} second marker. o${tail} rest marker`, ['marker. one two']))
      .toBe(`first [REDACTED]${tail} second [REDACTED]${tail} rest marker`)
  })

  it('never keeps even a single character of a matching clipped suffix with random inputs', () => {
    const word = fc.string({ unit: fc.constantFrom(...'ababbg. 。甲,?éé'), minLength: 3, maxLength: 100 })
    fc.assert(fc.property(word, fc.nat(), (secret, position) => {
      const part = secret.slice(0, 1 + position % secret.length)
      const input = 'ok|' + part + '[TRUNCATED]'
      expect(redactTruncatedSuffix(input, [secret.slice(0, 3), secret])).toBe('ok|[REDACTED][TRUNCATED]')
    }))
  })

  it('cannot expose another complete value by removing a partial value that overlaps it', () => {
    const secrets = ['leftPartShared', 'SharedRightPart']
    const shown = redactTruncatedSuffix('failed leftPartSharedRight[TRUNCATED]', secrets)
    expect(shown).not.toMatch(/leftPart|Shared|Right/)
    expect(shown).toContain('[REDACTED]')
  })

  it('keeps the prefix of long unbroken prose and redacts before cutting at a secret boundary', () => {
    const prose = '无需分隔的普通说明'.repeat(10_000)
    expect(cutAtBreak(prose, 120)).toBe(prose.slice(0, 120))
    expect(cutAtBreak('status'.repeat(600), 128)).toBe('status'.repeat(600).slice(0, 128))
    expect(cutAtBreak('甲'.repeat(100) + '🔍后面', 101)).toBe('甲'.repeat(100))
    const prefix = '说明'.repeat(20)
    const shown = cutAtBreak(redactWrappedSecrets(prefix + 'sk-fake-opaque-value'), prefix.length + 6)
    expect(shown).toBe(prefix)
  })

  it('preserves ordinary encodings and removes short encoded credentials with random inputs', () => {
    const body = fc.string({ unit: fc.constantFrom(...'abcdef0123456789'), minLength: 2, maxLength: 8 })
    const encodings = ['base64', 'base64url', 'hex'] as const
    fc.assert(fc.property(fc.constantFrom('pwd=', 'token=', 'otp='), body, fc.constantFrom(...encodings), (name, secret, encoding) => {
      const encoded = Buffer.from(name + secret).toString(encoding)
      expect(redactWrappedSecrets('start ' + encoded + ' end')).toBe('start [REDACTED] end')
    }), { numRuns: 200 })
  })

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
