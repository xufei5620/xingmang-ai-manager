import { describe, expect, it } from 'vitest'
import { countCharacters, describeReloginAfterChange, describeResetLinkProblem, findNameProblem, findPasswordProblem, readResetLink } from './account-state'

const token = '0123456789abcdef0123456789abcdef'
const link = `https://example.com/user/reset?email=alex@example.com&token=${token}`

describe('nickname', () => {
  it('counts what the customer sees as one character once', () => {
    expect(countCharacters('陶小铺😀')).toBe(4)
  })

  it('accepts 20 characters and refuses 21 or none', () => {
    expect(findNameProblem('陶'.repeat(20))).toBeUndefined()
    expect(findNameProblem(` ${'陶'.repeat(20)} `)).toBeUndefined()
    expect(findNameProblem('陶'.repeat(21))).toBe('最多 20 个字符')
    expect(findNameProblem('   ')).toBe('请输入昵称')
  })
})

describe('reset link in a pasted mail', () => {
  it('finds the link inside a whole mail and stops before Chinese punctuation', () => {
    expect(readResetLink(`您正在重置密码，请点击：${link}。如非本人操作请忽略`)).toEqual({ status: 'found', link })
  })

  it('counts the same link shown twice as one', () => {
    expect(readResetLink(`${link}\n\n${link.replace(/&/g, '&amp;')}`)).toEqual({ status: 'found', link })
  })

  it('does not choose when two different links were pasted', () => {
    const reading = readResetLink(`${link}\n${link.replace(token, 'f'.repeat(32))}`)
    expect(reading).toEqual({ status: 'several' })
    expect(describeResetLinkProblem(reading)).toBe('识别到多个重置链接，请只粘贴最新一封邮件')
  })

  it('still finds the code when the mailbox broke the address into lines', () => {
    expect(readResetLink(`https://example.com/user/\nreset?email=a@b.c&token=${token}`)).toEqual({ status: 'found', link: token })
  })

  it('does not take an ordinary link for a reset link', () => {
    expect(readResetLink('')).toEqual({ status: 'empty' })
    expect(readResetLink('https://example.com/pricing')).toEqual({ status: 'none' })
  })
})

describe('new password', () => {
  it('points at the field that has to change', () => {
    expect(findPasswordProblem({ current: '', next: 'taoyi2026' })?.field).toBe('current')
    expect(findPasswordProblem({ current: '12345678', next: '' })?.field).toBe('next')
    expect(findPasswordProblem({ current: '12345678', next: '1234567' })?.message).toBe('至少 8 个字符')
    expect(findPasswordProblem({ current: '12345678', next: 'a'.repeat(21) })?.message).toBe('最多 20 个字符')
    expect(findPasswordProblem({ current: '12345678', next: '12345678' })?.message).toBe('新密码不能与当前密码相同')
    expect(findPasswordProblem({ current: '12345678', next: 'taoyi2026' })).toBeUndefined()
  })

  it('does not ask for the current password when a reset link is used', () => {
    expect(findPasswordProblem({ next: 'taoyi2026' })).toBeUndefined()
  })
})

describe('devices that have to sign in again', () => {
  it('says nothing while the devices are unknown or there are none', () => {
    expect(describeReloginAfterChange('xingmang', undefined)).toBeUndefined()
    expect(describeReloginAfterChange('xingmang', [])).toBeUndefined()
  })

  it('names the other devices, and only this one for a legacy account', () => {
    expect(describeReloginAfterChange('xingmang', ['MacBook Air', '办公室电脑'])).toBe('保存后，MacBook Air、办公室电脑 需要重新登录')
    expect(describeReloginAfterChange('legacy', undefined)).toBe('保存后需要重新登录')
  })
})
