import { describe, expect, it } from 'vitest'
import type { MailDomainService } from '../core/mail-contract'
import { mailDomain } from './mail'

type MethodName = Exclude<keyof MailDomainService, 'subscribe' | 'getState'>

const ref = { reportId: 'report-0001', mailId: 'mail-000001' }
/** 每个方法一份填全了的入参。 */
const inputs: { readonly [TName in MethodName]: Parameters<MailDomainService[TName]>[0] } = {
  connectMailbox: { providerId: 'qq', address: 'lin@qq.com', credential: 'abcd efgh ijkl mnop', mailboxId: 'mailbox-0001' },
  disconnectMailbox: { mailboxId: 'mailbox-0001' },
  updateSettings: { expectedRevision: 3, dailyTime: '08:30', aiFamily: 'claude', filtered: { bank: false, payroll: true }, allowConfirmed: ['bank'], blockedKeywords: ['离婚'] },
  setSenderBlocked: { senderId: 'sender-0001', blocked: true },
  acceptAndStart: { clientRequestId: 'click-1', aiFamily: 'claude' },
  runNow: { clientRequestId: 'click-1' },
  rerun: { reportId: 'report-0001', aiFamily: 'gpt', clientRequestId: 'click-1', switchConfirmed: true },
  getReport: { reportId: 'report-0001' },
  readMail: ref,
  changeMail: { ...ref, change: { kind: 'done', done: true } },
  draftReply: { ...ref, source: { instruction: '可以，下周给' } },
  translateMail: ref,
  openWebmail: { providerId: 'gmail', page: 'inbox' },
}
const optional: Partial<Record<MethodName, readonly string[]>> = {
  connectMailbox: ['mailboxId'], updateSettings: ['dailyTime', 'aiFamily', 'filtered', 'allowConfirmed', 'blockedKeywords'], rerun: ['switchConfirmed'],
}

function parse(name: MethodName, value: unknown): unknown {
  return (mailDomain.methods[name].input as (value: unknown) => unknown)(value)
}

describe('mail domain', () => {
  it('only accepts page presence or a single reminder receipt on a state request', () => {
    const parseState = mailDomain.methods.getState.input
    expect(parseState(undefined)).toBeUndefined()
    for (const input of [{ viewingMail: true }, { viewingMail: false }, { seenReminderId: ref.mailId }]) expect(parseState(input)).toEqual(input)
    for (const input of [null, {}, [], { viewingMail: 1 }, { seenReminderId: '../other' }, { viewingMail: true, seenReminderId: ref.mailId }, { viewingMail: true, extra: 1 }]) {
      expect(() => parseState(input)).toThrow()
    }
  })

  it('accepts a complete input and passes nothing else on', () => {
    for (const name of Object.keys(inputs) as MethodName[]) {
      const parsed = parse(name, inputs[name])
      expect(parsed, name).toEqual(inputs[name])
      expect(parsed, name).not.toBe(inputs[name])
    }
  })

  it('refuses an extra field, a missing field and anything that is not an object', () => {
    for (const name of Object.keys(inputs) as MethodName[]) {
      const complete: Record<string, unknown> = { ...inputs[name] }
      expect(() => parse(name, { ...complete, extra: 1 }), name).toThrow()
      for (const value of [undefined, null, 'x', 7, [], [complete]]) expect(() => parse(name, value), name).toThrow()
      for (const key of Object.keys(complete)) {
        const { [key]: _removed, ...rest } = complete
        if (optional[name]?.includes(key)) expect(parse(name, rest), `${name}.${key}`).toEqual(rest)
        else expect(() => parse(name, rest), `${name}.${key}`).toThrow()
        expect(() => parse(name, { ...complete, [key]: { toString: () => 'x' } }), `${name}.${key}`).toThrow()
      }
    }
  })

  it('checks every kind of change on its own', () => {
    for (const change of [{ kind: 'bucket', bucket: null }, { kind: 'bucket', bucket: 'due' }, { kind: 'important-sender', important: false }, { kind: 'reminder', on: true }]) {
      expect(parse('changeMail', { ...ref, change })).toEqual({ ...ref, change })
    }
    for (const change of [{ kind: 'delete' }, { kind: 'bucket' }, { kind: 'bucket', bucket: 'spam' }, { kind: 'done', done: 1 }, { kind: 'done', done: true, bucket: 'due' }, { kind: 'reminder', on: 'yes' }]) {
      expect(() => parse('changeMail', { ...ref, change })).toThrow()
    }
  })

  it('takes one way to reply, not both and not neither', () => {
    expect(parse('draftReply', { ...ref, source: { optionId: 'r1' } })).toEqual({ ...ref, source: { optionId: 'r1' } })
    for (const source of [{}, { optionId: 'r1', instruction: '好的' }, { instruction: ' ' }, { instruction: '字'.repeat(201) }]) expect(() => parse('draftReply', { ...ref, source })).toThrow()
  })

  it('accepts only the fixed page names for the chosen provider, never a URL or an address', () => {
    for (const [providerId, page] of [['netease', 'credential-126'], ['netease', 'credential-yeah'], ['gmail', 'two-step']]) {
      expect(parse('openWebmail', { providerId, page })).toEqual({ providerId, page })
      for (const other of ['qq', 'icloud', providerId === 'gmail' ? 'netease' : 'gmail']) {
        expect(() => parse('openWebmail', { providerId: other, page })).toThrow()
      }
      expect(() => parse('openWebmail', { providerId, page, address: 'lin@126.com' })).toThrow()
    }
    for (const page of ['credential-126.com', 'https://mail.126.com/', 'credential-yeah/']) {
      expect(() => parse('openWebmail', { providerId: 'netease', page })).toThrow()
    }
  })

  it('refuses names and addresses it does not know', () => {
    expect(() => parse('connectMailbox', { ...inputs.connectMailbox, providerId: 'outlook' })).toThrow()
    expect(() => parse('openWebmail', { providerId: 'qq', page: 'https://evil.test' })).toThrow()
    expect(() => parse('acceptAndStart', { ...inputs.acceptAndStart, aiFamily: 'llama' })).toThrow()
    expect(() => parse('readMail', { reportId: '../profile', mailId: 'mail-000001' })).toThrow()
    expect(() => parse('rerun', { ...inputs.rerun, switchConfirmed: false })).toThrow()
  })

  it('logs nothing about what the customer typed', () => {
    for (const name of ['connectMailbox', 'updateSettings', 'draftReply'] as const) expect(mailDomain.methods[name].log).toBe('secret')
  })
})
