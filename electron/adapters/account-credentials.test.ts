import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { NewApiNetworkError } from '../new-api-client'
import { RealmAccountError } from '../realm-account'
import {
  buildUsernameCandidates,
  parseAccountChangePasswordInput,
  parseAccountDisplayNameInput,
  parseAccountRegisterInput,
  requestMayHaveLanded,
  resolveAccountRefusal,
  resolveResetToken,
} from './account-credentials'
import { AccountAdapterError } from './account-scope'

const origin = 'https://xm.solov.cc'
const email = 'lin+work@example.com'
const token = '0123456789abcdef0123456789abcdef'
const link = (value = token, owner = email, base = origin) => `${base}/user/reset?email=${owner}&token=${value}`

function rejection(work: () => unknown): AccountAdapterError {
  try {
    work()
  } catch (cause) {
    if (cause instanceof AccountAdapterError) return cause
    throw cause
  }
  throw new Error('expected a rejection')
}

describe('reset token extraction', () => {
  it('reads the token from a link, a whole mail, an escaped link and a bare code', () => {
    const mail = `您好，你正在进行密码重置。\n点击 此处 进行密码重置。\n${link()}\n如果不是本人操作：https://example.com/help?token=other`
    for (const text of [link(), `  ${link()}。`, mail, `<a href="${link()}">${link()}</a>`, link().replace('&', '&amp;'), token, `重置码：${token}`]) {
      expect(resolveResetToken(text, origin, email)).toBe(token)
    }
  })

  it('refuses foreign links, another mailbox, several different links and text without any link', () => {
    const cases: Array<[string, RegExp]> = [
      [link(token, email, 'https://xm.solov.cc.evil.test'), /不属于当前账号/],
      [link(token, email, 'http://xm.solov.cc'), /不属于当前账号/],
      [`${link(token, email, 'https://evil.test')}\n重置码：${token}`, /不属于当前账号/],
      [link(token, 'someone@example.com'), /另一个邮箱/],
      [`${link()}\n${link('f'.repeat(32))}`, /多个不同/],
      [`${link()}&token=${'f'.repeat(32)}`, /多个不同/],
      [link(''), /不完整/],
      ['请点击邮件中的链接', /没有找到/],
      [`${origin}/user/reset`, /没有找到/],
    ]
    for (const [text, message] of cases) {
      const error = rejection(() => resolveResetToken(text, origin, email))
      expect(error.code).toBe('INVALID_INPUT')
      expect(error.message).toMatch(message)
      expect(error.message).not.toContain(token)
    }
  })

  it('never returns a token that only a foreign origin carried, with random inputs', () => {
    fc.assert(fc.property(fc.webUrl({ withQueryParameters: false }), fc.stringMatching(/^[a-f0-9]{32}$/), fc.string(), (url, value, noise) => {
      fc.pre(new URL(url).origin !== origin && !noise.includes(value))
      const text = `${url}?token=${value}`
      expect(() => resolveResetToken(`${text} ${noise.replace(/[A-Za-z0-9_-]/g, '')}`, origin, email)).toThrow(AccountAdapterError)
    }))
  })
})

describe('username candidates', () => {
  it('starts from the mailbox name and appends digits on collision', () => {
    let next = 0
    expect(buildUsernameCandidates('', 'lin@example.com', 3, () => ++next)).toEqual(['lin', 'lin000001', 'lin000002'])
    expect(buildUsernameCandidates('昵称', 'lin@example.com', 1)).toEqual(['昵称'])
  })

  it('keeps every candidate distinct and within 20 characters, with random inputs', () => {
    fc.assert(fc.property(fc.emailAddress(), fc.string({ unit: 'grapheme', maxLength: 60 }), (address, name) => {
      const candidates = buildUsernameCandidates(name.trim(), address, 4)
      expect(new Set(candidates).size).toBe(4)
      for (const candidate of candidates) {
        expect(Array.from(candidate).length).toBeLessThanOrEqual(20)
        expect(candidate.length).toBeGreaterThan(0)
      }
    }))
  })
})

describe('account input parsing', () => {
  it('normalizes the emailed code and rejects unknown fields and control characters', () => {
    const base = { username: '', email: ' Lin@Example.com ', registerPassword: ' keep spaces ' }
    expect(parseAccountRegisterInput({ ...base, verificationCode: ' ３FA9c1 ' })).toMatchObject({
      email: 'lin@example.com',
      password: ' keep spaces ',
      verificationCode: '3fa9c1',
    })
    for (const hostile of [null, [], { ...base, role: 100 }, { ...base, email: 'a\n@b.c' }, { ...base, username: 'a\u0000' }, { ...base, registerPassword: '' }]) {
      expect(() => parseAccountRegisterInput(hostile)).toThrow(AccountAdapterError)
    }
  })

  it('never lets a typed password and the held temporary one be mixed', () => {
    expect(parseAccountChangePasswordInput({ useResetTemporaryCredential: true, newPassword: 'n' })).toEqual({ useResetTemporaryCredential: true, newPassword: 'n' })
    for (const hostile of [
      { useResetTemporaryCredential: true, currentPassword: 'c', newPassword: 'n' },
      { useResetTemporaryCredential: false, currentPassword: 'c', newPassword: 'n' },
      { newPassword: 'n' },
    ]) expect(() => parseAccountChangePasswordInput(hostile)).toThrow(AccountAdapterError)
  })

  it('limits the display name to 20 characters', () => {
    expect(parseAccountDisplayNameInput({ displayName: ' 林 ' })).toBe('林')
    expect(parseAccountDisplayNameInput({ displayName: 'x'.repeat(20) })).toHaveLength(20)
    for (const displayName of ['', '  ', 'x'.repeat(21), 'a\u0007b', 7]) {
      expect(() => parseAccountDisplayNameInput({ displayName })).toThrow(AccountAdapterError)
    }
  })
})

describe('server refusals', () => {
  it('classifies both the English and the Chinese wording', () => {
    const cases: Array<[string, ReturnType<typeof resolveAccountRefusal>]> = [
      ['Username already exists or has been deleted', 'username-taken'],
      ['用户名已存在，或已注销', 'username-taken'],
      ['邮箱地址已被占用', 'email-taken'],
      ['验证码错误或已过期', 'code'],
      ['重置链接非法或已过期', 'reset-link'],
      ['发送过于频繁，请等待 30 秒后再试', 'too-frequent'],
      ['发送邮箱验证码失败，服务返回 HTTP 429', 'too-frequent'],
      ['管理员关闭了新用户注册', 'registration-closed'],
      ['原密码错误', 'original-password'],
      ['需要进一步验证', 'needs-other-proof'],
      ['数据库出错', null],
    ]
    for (const [message, expected] of cases) expect(resolveAccountRefusal(new Error(message))).toBe(expected)
    expect(resolveAccountRefusal(new NewApiNetworkError('timeout', '用户名已存在'))).toBeNull()
  })

  it('only calls a request safe to repeat when it provably never left', () => {
    for (const reason of ['offline', 'dns', 'tls', 'certDate', 'proxy'] as const) expect(requestMayHaveLanded(new NewApiNetworkError(reason))).toBe(false)
    for (const reason of ['timeout', 'refused', 'intercepted', 'serviceUnavailable'] as const) expect(requestMayHaveLanded(new NewApiNetworkError(reason))).toBe(true)
    expect(requestMayHaveLanded(new Error('重置密码失败，服务返回 HTTP 500'))).toBe(true)
    expect(requestMayHaveLanded(new Error('重置链接非法或已过期'))).toBe(false)
    expect(requestMayHaveLanded(new RealmAccountError('TIMEOUT'))).toBe(true)
    expect(requestMayHaveLanded(new RealmAccountError('NETWORK'))).toBe(false)
    // 认不出原因的传输失败也说不准；服务端明说的拒绝才算没照办。
    for (const message of ['net::ERR_HTTP2_PROTOCOL_ERROR', 'net::ERR_FAILED', 'terminated']) expect(requestMayHaveLanded(new Error(message))).toBe(true)
    expect(requestMayHaveLanded(new TypeError('fetch failed'))).toBe(true)
    expect(requestMayHaveLanded(new Error('Turnstile 校验失败'))).toBe(false)
    // 网络切换断的是正在走的请求；没连网、域名解析不了是真的没送到。两种账号一样算。
    expect(requestMayHaveLanded(new NewApiNetworkError('offline', undefined, undefined, 'ERR_NETWORK_CHANGED'))).toBe(true)
    const legacy = (message: string) => requestMayHaveLanded(new RealmAccountError('NETWORK', new Error(message)))
    expect([legacy('net::ERR_INTERNET_DISCONNECTED'), legacy('net::ERR_NAME_NOT_RESOLVED')]).toEqual([false, false])
    expect([legacy('net::ERR_NETWORK_CHANGED'), legacy('net::ERR_CONNECTION_RESET'), legacy('terminated')]).toEqual([true, true, true])
  })
})
