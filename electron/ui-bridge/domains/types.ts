import type { UiResult } from '../core/common'
import type { UiDomainBaseErrorCode, UiDomainServiceOf } from './define'
import type * as registry from './registry'

/** 登记了哪些领域、各是哪个服务，从总表推出来，不另写一份。 */
export type UiDomainServices = {
  readonly [TId in keyof typeof registry]: UiDomainServiceOf<(typeof registry)[TId]>
}

/** 界面拿到的样子：方法跟服务一样，错误码多了公用部分给的那几种。 */
export type UiDomainApi<TService> = {
  readonly [TName in keyof TService]: TName extends 'subscribe'
    ? TService[TName]
    : TService[TName] extends (...args: infer TArgs) => Promise<UiResult<infer TData, infer TCode>>
      ? (...args: TArgs) => Promise<UiResult<TData, TCode | UiDomainBaseErrorCode>>
      : never
}

export type UiDomainApis = { readonly [TId in keyof UiDomainServices]: UiDomainApi<UiDomainServices[TId]> }

export interface UiDomainNames {
  readonly ready: readonly string[]
  /** 该有、但这次打开没起来的。故意没开放的不在里面，界面不能替它们摆出入口。 */
  readonly failed: readonly string[]
}

export interface UiDomainAccess {
  /** 这次打开接好了的，和没起来的领域。两边都没有的，界面上不该有入口。 */
  list(): Promise<UiResult<UiDomainNames>>
  /**
   * 拿到绑在这一次登录上的各领域。换了账号以后，用旧的这份发出去的请求一律回 `ACCOUNT_SWITCHED`，
   * 不会落到新账号上；事件也只收这一次登录的。没登录传 `null`。
   */
  forSession(sessionRevision: number | null): UiDomainApis
}

