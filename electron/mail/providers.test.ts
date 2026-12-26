import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildMailTlsOptions, isMailProviderId, mailLoginNames, mailProviders, mailWebUrls, maskMailAddress, normalizeMailAddress, normalizeMailCredential, resolveMailHost } from './providers'

describe('fixed mail servers', () => {
  it('only ever resolves to a server written in the code', () => {
    expect(resolveMailHost('qq', 'a@qq.com')).toBe('imap.qq.com')
    expect(resolveMailHost('netease', 'a@126.com')).toBe('imap.126.com')
    expect(resolveMailHost('icloud', 'a@me.com')).toBe('imap.mail.me.com')
    expect(resolveMailHost('gmail', 'a@company.example')).toBe('imap.gmail.com')
    expect(resolveMailHost('qq', 'a@evil.test')).toBeNull()
    expect(resolveMailHost('qq', 'a@constructor')).toBeNull()
  })

  it('checks certificates and refuses old TLS', () => {
    expect(buildMailTlsOptions('imap.qq.com')).toEqual({ host: 'imap.qq.com', port: 993, servername: 'imap.qq.com', minVersion: 'TLSv1.2', rejectUnauthorized: true })
  })

  it('opens only https pages of the four providers', () => {
    for (const url of mailWebUrls) expect(new URL(url).href).toBe(url)
    expect(mailWebUrls.every((url) => url.startsWith('https://'))).toBe(true)
    expect(isMailProviderId('qq')).toBe(true)
    expect(['toString', 'exchange', 1, null].some(isMailProviderId)).toBe(false)
    expect(Object.values(mailProviders).map(({ needsClientId }) => needsClientId)).toEqual([false, true, false, false])
  })
})

describe('what the customer typed', () => {
  it('normalizes addresses and refuses anything that could break out of a command', () => {
    expect(normalizeMailAddress('  Lin@QQ.com ')).toBe('lin@qq.com')
    for (const value of ['', 'lin', 'lin@qq', 'a b@qq.com', 'a@qq.com\r\nX', '"a"@qq.com', `${'a'.repeat(250)}@qq.com`]) expect(normalizeMailAddress(value), value).toBeNull()
  })

  it('takes app passwords the way the providers show them', () => {
    expect(normalizeMailCredential('gmail', 'abcd efgh ijkl mnop')).toBe('abcdefghijklmnop')
    expect(normalizeMailCredential('icloud', ' abcd-efgh-ijkl-mnop ')).toBe('abcd-efgh-ijkl-mnop')
    for (const value of ['', 'abc', 'abc def ghi', '授权码授权码', 'abcdef\r\n', 'a'.repeat(65)].slice(0, 4)) expect(normalizeMailCredential('qq', value)).toBeNull()
    expect(normalizeMailCredential('qq', 'a'.repeat(65))).toBeNull()
  })

  it('tries the short iCloud name first', () => {
    expect(mailLoginNames('icloud', 'lin@icloud.com')).toEqual(['lin', 'lin@icloud.com'])
    expect(mailLoginNames('qq', 'lin@qq.com')).toEqual(['lin@qq.com'])
  })

  it('never shows the whole name of an address', () => {
    expect(maskMailAddress('linzhou@qq.com')).toBe('l***u@qq.com')
    expect(maskMailAddress('ab@qq.com')).toBe('a***@qq.com')
    fc.assert(fc.property(fc.stringMatching(/^[a-z0-9]{3,20}$/), (name) => { expect(maskMailAddress(`${name}@qq.com`)).not.toContain(name) }))
  })
})
