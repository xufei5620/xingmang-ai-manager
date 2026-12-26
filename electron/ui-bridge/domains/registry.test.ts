import { describe, expect, it } from 'vitest'
import * as factories from '../../bootstrap/ui-domains/registry'
import type { UiResult, UiUnsubscribe } from '../core/common'
import { defineUiDomain, type AnyUiDomainDefinition } from './define'
import { exampleDomain } from './example.test-support'
import { assertUiDomainDefinitions, type UiDomainDefinitions } from './register'
import * as registry from './registry'

const method = { log: 'normal', input: 'none' } as const

function definition(overrides: Partial<AnyUiDomainDefinition>): UiDomainDefinitions {
  const value: AnyUiDomainDefinition = { id: 'example', events: 'device', methods: {}, ...overrides }
  return { [value.id]: value }
}

describe('1.0 UI domain registry', () => {
  it('holds only well-formed domains, and every connected domain is registered', () => {
    expect(() => assertUiDomainDefinitions(registry as UiDomainDefinitions)).not.toThrow()
    expect(Object.keys(registry)).toEqual(expect.arrayContaining(Object.keys(factories)))
    expect(() => assertUiDomainDefinitions({ example: exampleDomain })).not.toThrow()
  })

  it('refuses reserved or malformed names, a mismatched id, and a method without a log policy or input check', () => {
    for (const id of ['account', 'billing', 'chat', 'window', 'domains', 'Mail', 'a.b', '__proto']) {
      expect(() => assertUiDomainDefinitions(definition({ id })), id).toThrow('名字不能用')
    }
    expect(() => assertUiDomainDefinitions({ mail: exampleDomain })).toThrow('不一样')
    for (const name of ['event', 'subscribe', 'a.b']) {
      expect(() => assertUiDomainDefinitions(definition({ methods: { [name]: method } })), name).toThrow('方法名不能用')
    }
    expect(() => assertUiDomainDefinitions(definition({ methods: { read: { input: 'none' } as never } }))).toThrow('日志策略')
    expect(() => assertUiDomainDefinitions(definition({ methods: { read: { log: 'normal' } as never } }))).toThrow('入参核对')
  })

  it('turns a missing method, log policy, input check, or event revision into a compile error', () => {
    interface Service {
      read(): Promise<UiResult<string>>
      write(input: { readonly text: string }): Promise<UiResult<string>>
      subscribe(listener: (event: { readonly type: 'changed' }) => void): UiUnsubscribe
    }
    const define = defineUiDomain<Service>()
    const write = { log: 'normal', input: () => ({ text: '' }) } as const
    define({ id: 'example', events: 'device', methods: { read: method, write } })
    // @ts-expect-error 漏了 write
    define({ id: 'example', events: 'device', methods: { read: method } })
    // @ts-expect-error 没写日志策略
    define({ id: 'example', events: 'device', methods: { read: { input: 'none' }, write } })
    // @ts-expect-error 有参数的方法必须核对入参
    define({ id: 'example', events: 'device', methods: { read: method, write: method } })
    // @ts-expect-error 事件没带登录代次，不能说自己是跟账号走的
    define({ id: 'example', events: 'account', methods: { read: method, write } })
  })
})
