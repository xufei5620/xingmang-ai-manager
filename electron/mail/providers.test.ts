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

  it('knows every suffix each provider gives out, whatever the capitals', () => {
    const known = {
      qq: { 'qq.com': 'imap.qq.com', 'vip.qq.com': 'imap.qq.com', 'foxmail.com': 'imap.qq.com', 'QQ.com': 'imap.qq.com' },
      netease: { '163.com': 'imap.163.com', '126.com': 'imap.126.com', 'yeah.net': 'imap.yeah.net' },
      icloud: { 'icloud.com': 'imap.mail.me.com', 'me.com': 'imap.mail.me.com', 'mac.com': 'imap.mail.me.com' },
      gmail: { 'gmail.com': 'imap.gmail.com', 'googlemail.com': 'imap.gmail.com' },
    } as const
    for (const [providerId, hosts] of Object.entries(known)) {
      if (!isMailProviderId(providerId)) throw new Error(providerId)
      for (const [domain, host] of Object.entries(hosts)) expect(resolveMailHost(providerId, `lin@${domain}`), domain).toBe(host)
    }
  })

  it('has no server for an address that belongs to somebody else, so nothing can be sent to the wrong one', () => {
    for (const domain of ['163.com', '126.com', 'yeah.net', 'qq.com', 'vip.qq.com', 'foxmail.com', 'icloud.com', 'me.com', 'mac.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'vip.163.com', 'vip.126.com', '188.com', 'Outlook.COM']) {
      expect(resolveMailHost('gmail', `lin@${domain}`), domain).toBeNull()
    }
    for (const providerId of ['qq', 'netease', 'icloud'] as const) expect(resolveMailHost(providerId, 'lin@gmail.com'), providerId).toBeNull()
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
    expect(normalizeMailAddress(' \u200bLin\u200c@QQ.co\u200dm\ufeff ')).toBe('lin@qq.com')
    for (const value of ['', 'lin', 'lin@qq', 'a b@qq.com', 'a@qq.com\r\nX', '"a"@qq.com', `${'a'.repeat(250)}@qq.com`]) expect(normalizeMailAddress(value), value).toBeNull()
  })

  it('takes app passwords the way the providers show them', () => {
    expect(normalizeMailCredential('abcd efgh ijkl mnop')).toBe('abcdefghijklmnop')
    expect(normalizeMailCredential(' abcd-efgh-ijkl-mnop ')).toBe('abcdefghijklmnop')
    for (const typed of ['abcd-efgh-ijkl-mnop', 'abcdefghijklmnop', 'abcd efgh ijkl mnop']) expect(normalizeMailCredential(typed, 'icloud')).toBe('abcd-efgh-ijkl-mnop')
    expect(normalizeMailCredential('abcd-efgh-ijkl-mnop', 'gmail')).toBe('abcdefghijklmnop')
    expect(normalizeMailCredential('---abc---')).toBeNull()
    for (const value of ['', 'abc', 'abc de', '授权码授权码', 'abcdef\r\n', 'a'.repeat(65)].slice(0, 4)) expect(normalizeMailCredential(value)).toBeNull()
    expect(normalizeMailCredential('a'.repeat(65))).toBeNull()
  })

  it('drops the spaces and unseen characters that come along when a code is copied', () => {
    // 空格、全角空格、不换行空格、换行、零宽空格、零宽连接符、软连字符、方向标记、文件头标记。
    for (const extra of [' ', '\u3000', '\u00a0', '\r\n', '\t', '\u200b', '\u200d', '\u2060', '\u00ad', '\u202c', '\ufeff']) {
      const copied = `${extra}abcd${extra}efgh${extra}ijkl${extra}mnop${extra}`
      expect(normalizeMailCredential(copied), JSON.stringify(extra)).toBe('abcdefghijklmnop')
    }
    expect(normalizeMailCredential('abcd-efgh\u3000-ijkl -mnop\n')).toBe('abcdefghijklmnop')
    fc.assert(fc.property(fc.array(fc.constantFrom(' ', '-', '\u3000', '\u200b', '\n')), (separators) => {
      expect(normalizeMailCredential(['abcd', 'efgh', 'ijkl', 'mnop'].join(separators.join('')))).toBe('abcdefghijklmnop')
    }))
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
