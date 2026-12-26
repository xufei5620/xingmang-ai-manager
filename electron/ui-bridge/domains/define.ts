import type { UiResult, UiUnsubscribe } from '../core/common'
import type { UiBridgeLogPolicy } from '../policy'

/** 每个领域的每个方法都可能回这四种，由公用部分统一给，领域的契约里不用写。 */
export type UiDomainBaseErrorCode = 'INVALID_INPUT' | 'ACCOUNT_SWITCHED' | 'UNAUTHENTICATED' | 'UNAVAILABLE'

export type UiDomainMethodName<TService> = Extract<Exclude<keyof TService, 'subscribe'>, string>

type MethodInput<TMethod> = TMethod extends (...args: infer TArgs) => Promise<UiResult<unknown, string>>
  ? TArgs extends readonly [] ? 'none' : (value: unknown) => TArgs[0]
  : never

type DomainEvent<TService> = TService extends { subscribe(listener: (event: infer TEvent) => void): UiUnsubscribe } ? TEvent : never

export interface UiDomainMethodDefinition<TInput = 'none' | ((value: unknown) => unknown)> {
  /**
   * 日志里记什么，必须写：`normal` 成功失败都记，`quiet-success` 只记失败（轮询、经常读的），
   * `secret` 只记失败的错误码（入参带正文、密码、个人信息的）。三种都不记入参和返回内容。
   */
  readonly log: UiBridgeLogPolicy
  /** 缺省要登录，并且只认界面当时显示的那次登录。没登录也能用、跟账号没关系的才写 `optional`。 */
  readonly login?: 'optional'
  /** 逐个字段核对（用 validators.ts 里现成的），多一个字段都不收。不带参数的方法写 `none`。 */
  readonly input: TInput
}

export interface UiDomainDefinition<TService> {
  readonly id: string
  /**
   * `account`：事件里必须带 `sessionRevision`，跟当前登录不是同一次的由公用部分丢掉。
   * `device`：跟账号没关系，比如软件更新进度。
   */
  readonly events: 'account' | 'device'
  readonly methods: { readonly [TName in UiDomainMethodName<TService>]: UiDomainMethodDefinition<MethodInput<TService[TName]>> }
  /** 类型上记住是哪个服务，运行时没有这一项。 */
  readonly service?: TService
}

/** 登记以后只按名字用，不再关心具体是哪个服务。 */
export interface AnyUiDomainDefinition {
  readonly id: string
  readonly events: 'account' | 'device'
  readonly methods: Readonly<Record<string, UiDomainMethodDefinition>>
}

export type UiDomainServiceOf<TDefinition> = TDefinition extends { readonly service?: infer TService } ? NonNullable<TService> : never

export const reservedUiDomainIds: readonly string[] = ['account', 'billing', 'chat', 'window', 'recovery', 'domains']

/** 界面问「现在接好的有哪几个领域」。 */
export const uiDomainListChannel = 'xingmang-ui:domains.list'

export function uiDomainChannel(domainId: string, name: string): string {
  return `xingmang-ui:${domainId}.${name}`
}

/**
 * 写一个领域：`defineUiDomain<MailDomainService>()({ … })`。漏了方法、漏了日志策略、
 * 入参核对的返回类型对不上、事件没带登录代次，都是编译错。
 */
export function defineUiDomain<TService extends { subscribe(listener: (event: unknown) => void): UiUnsubscribe }>() {
  return function define(
    definition: UiDomainDefinition<TService> & (
      DomainEvent<TService> extends { readonly sessionRevision: number } ? unknown : { readonly events: 'device' }
    ),
  ): UiDomainDefinition<TService> {
    return definition
  }
}
