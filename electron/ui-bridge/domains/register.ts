import { isRecord } from '../../input-guards'
import type { UiAccountLease } from '../core/common'
import type { UiBridgeChannelPolicy } from '../policy'
import {
  bridgeFailure,
  createUiBridgeRegistrar,
  isAccountSwitchedError,
  sendToUiMainFrame,
  type UiBridgeConnection,
  type UiBridgeFailure,
} from '../registrar'
import { UiBridgeValidationError } from '../validators'
import {
  reservedUiDomainIds,
  uiDomainChannel,
  uiDomainListChannel,
  type AnyUiDomainDefinition,
} from './define'

export type UiDomainDefinitions = Readonly<Record<string, AnyUiDomainDefinition>>
type UiDomainServiceInstance = Readonly<Record<string, unknown>>

export interface RegisterUiDomainsOptions extends UiBridgeConnection {
  readonly definitions: UiDomainDefinitions
  /** 建好了的服务。总表里有、这里没有的，方法照样登记，一律回「暂时用不了」。 */
  readonly services: Readonly<Record<string, UiDomainServiceInstance | undefined>>
  readonly readAccountLease: () => UiAccountLease | null
  /** 该建、但没建起来的。这里接不上界面的也由 `onDomainUnavailable` 记进去。 */
  readonly failedDomainIds: () => readonly string[]
  /** 这个领域没能接上界面：它在主进程那一半也要停掉，不然活照干，客户却没有入口去停。 */
  readonly onDomainUnavailable: (id: string) => void
}

class UiDomainFailure extends Error {
  constructor(readonly result: UiBridgeFailure) {
    super(result.error.code)
  }
}

const namePattern = /^[a-z][a-zA-Z0-9]*$/
/** `event`、`subscribe` 是公用部分自己用的名字。 */
const reservedMethodNames: ReadonlySet<string> = new Set(['event', 'subscribe'])

/** 总表写错了当场说清楚是哪一个，不等到界面上点了才发现。 */
export function assertUiDomainDefinitions(definitions: UiDomainDefinitions): void {
  for (const [id, definition] of Object.entries(definitions)) {
    if (!namePattern.test(id) || reservedUiDomainIds.includes(id)) throw new Error(`领域名字不能用：${id}`)
    if (definition.id !== id) throw new Error(`领域 ${id} 登记的名字和它自己写的不一样：${definition.id}`)
    for (const [name, method] of Object.entries(definition.methods)) {
      if (!namePattern.test(name) || reservedMethodNames.has(name)) throw new Error(`${id} 的方法名不能用：${name}`)
      if (!['normal', 'quiet-success', 'secret'].includes(method.log)) throw new Error(`${id}.${name} 没写日志策略`)
      if (method.input !== 'none' && typeof method.input !== 'function') throw new Error(`${id}.${name} 没写入参核对`)
    }
  }
}

function mapDomainFailure(_channel: string, error: unknown): UiBridgeFailure {
  if (error instanceof UiDomainFailure) return error.result
  if (error instanceof UiBridgeValidationError) return bridgeFailure('INVALID_INPUT', '请检查填写的内容。')
  if (isAccountSwitchedError(error)) return bridgeFailure('ACCOUNT_SWITCHED', '账号已变化，请在原账号中核对操作结果。')
  // 服务抛错时说不准做没做成，所以不叫客户直接再试一次。
  return bridgeFailure('UNAVAILABLE', '操作未能完成，请先核对结果。')
}

/**
 * The caller states which sign-in it was showing when the request was made. Comparing it inside the
 * account gate means a click that raced an account switch is refused instead of acting on the new account.
 */
function assertDisplayedSession(displayed: unknown, lease: UiAccountLease | null): void {
  if (displayed !== null && !(typeof displayed === 'number' && Number.isSafeInteger(displayed) && displayed >= 0)) {
    throw new UiBridgeValidationError('登录代次格式错误')
  }
  if (!lease) throw new UiDomainFailure(bridgeFailure('UNAUTHENTICATED', '请先登录。'))
  if (displayed !== lease.sessionRevision) {
    throw new UiDomainFailure(bridgeFailure('ACCOUNT_SWITCHED', '账号已变化，请在原账号中核对操作结果。'))
  }
}

export function registerUiDomainHandlers(options: RegisterUiDomainsOptions): () => void {
  const { definitions } = options
  const services: Record<string, UiDomainServiceInstance | undefined> = { ...options.services }
  assertUiDomainDefinitions(definitions)

  const policies: Record<string, UiBridgeChannelPolicy> = { [uiDomainListChannel]: { log: 'quiet-success', account: 'none' } }
  for (const [id, definition] of Object.entries(definitions)) {
    for (const [name, method] of Object.entries(definition.methods)) {
      policies[uiDomainChannel(id, name)] = { log: method.log, account: method.login === 'optional' ? 'none' : 'scoped' }
    }
  }
  const unsubscribes: Array<() => void> = []
  for (const [id, definition] of Object.entries(definitions)) {
    const service = services[id]
    const subscribe = service?.subscribe
    if (typeof subscribe !== 'function') continue
    const channel = uiDomainChannel(id, 'event')
    try {
      unsubscribes.push(Reflect.apply(subscribe, service, [(payload: unknown) => {
        // 登记到一半抛错的，之前加上的监听还可能来叫，不能再往界面送。
        if (services[id] === undefined) return
        if (definition.events === 'account') {
          // 旧账号晚到的事件丢掉；没带代次的说不清是谁的，也不发。
          const lease = options.readAccountLease()
          if (!lease || !isRecord(payload) || payload.sessionRevision !== lease.sessionRevision) return
        }
        sendToUiMainFrame(options, channel, payload)
      }]) as () => void)
    } catch (error) {
      // 收不到事件的领域不算接通：只关掉它自己，别的照常，软件照样打得开。
      services[id] = undefined
      options.runtimeLog.exception('ipc', 'ui-domains.subscribe-failed', error, { domain: id })
      options.onDomainUnavailable(id)
    }
  }

  const registrar = createUiBridgeRegistrar(options, policies, mapDomainFailure)

  registrar.registerTrustedHandler(uiDomainListChannel, (_event, ...args) => {
    if (args.length > 0) throw new UiBridgeValidationError('接口不接受参数')
    return { ok: true, data: { ready: Object.keys(definitions).filter((id) => services[id] !== undefined), failed: options.failedDomainIds() } }
  })

  for (const [id, definition] of Object.entries(definitions)) {
    const service = services[id]
    for (const [name, method] of Object.entries(definition.methods)) {
      registrar.registerTrustedHandler(uiDomainChannel(id, name), async (_event, ...args) => {
        const [displayed, input] = args
        if (args.length < 1 || args.length > 2) throw new UiBridgeValidationError('接口参数个数不对')
        if (method.login !== 'optional') assertDisplayedSession(displayed, options.readAccountLease())
        if (method.input === 'none' && input !== undefined) throw new UiBridgeValidationError('接口不接受参数')
        const callArgs = method.input === 'none' ? [] : [method.input(input)]
        const handler = service?.[name]
        if (typeof handler !== 'function') {
          throw new UiDomainFailure(bridgeFailure('UNAVAILABLE', '这项功能暂时用不了，请重新打开星芒再试。'))
        }
        return await Reflect.apply(handler, service, callArgs)
      })
    }
  }

  return () => {
    for (const unsubscribe of unsubscribes) {
      try {
        unsubscribe()
      } catch (error) {
        options.runtimeLog.exception('ipc', 'ui-domains.unsubscribe-failed', error)
      }
    }
    registrar.dispose()
  }
}
