import { ipcMain as electronIpcMain, type IpcMainInvokeEvent } from 'electron'
import type { AccountWorkGate } from '../account-work-gate'
import { isPromiseLike } from '../input-guards'
import { isTrustedIpcSenderUrl, type ApplicationUrlPolicy } from '../security'

export type TrustedIpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

export type CustomTrustedInvokeResult =
  | { readonly handled: true; readonly value: unknown }
  | { readonly handled: false }

export interface TrustedIpcRegistrarOptions<Channel extends string, Policy> {
  policies: Readonly<Record<Channel, Policy>>
  urlPolicy: ApplicationUrlPolicy
  ipcMain?: Pick<typeof electronIpcMain, 'handle' | 'removeHandler'>
  isTrustedSender?: (event: IpcMainInvokeEvent, urlPolicy: ApplicationUrlPolicy) => boolean
  accountWork?: Pick<AccountWorkGate, 'run'>
  accountSessionReady?: Promise<void>
  awaitAccountSession?: boolean
  isAccountScoped: (policy: Policy, channel: Channel, args: readonly unknown[]) => boolean
  shouldWrapAccountWork?: (policy: Policy, channel: Channel, args: readonly unknown[]) => boolean
  shouldCheckRevision: (policy: Policy, channel: Channel, args: readonly unknown[]) => boolean
  customInvoke?: (
    channel: Channel,
    event: IpcMainInvokeEvent,
    args: readonly unknown[],
    invoke: () => unknown,
  ) => CustomTrustedInvokeResult
  onDenied?: (channel: Channel, event: IpcMainInvokeEvent) => void
  onSuccess?: (channel: Channel, policy: Policy, args: readonly unknown[], result: unknown, startedAt: number) => void
  onFailure?: (channel: Channel, policy: Policy, args: readonly unknown[], error: unknown, startedAt: number) => void
  mapError?: (channel: Channel, policy: Policy, args: readonly unknown[], error: unknown, startedAt: number) => unknown
}

export interface TrustedIpcRegistrar<Channel extends string> {
  registerTrustedHandler(channel: Channel, handler: TrustedIpcHandler): void
  readonly registeredChannels: readonly Channel[]
  dispose(): void
}

function defaultTrustedSender(event: IpcMainInvokeEvent, urlPolicy: ApplicationUrlPolicy): boolean {
  const senderUrl = event.senderFrame?.url ?? event.sender.getURL()
  return isTrustedIpcSenderUrl(senderUrl, urlPolicy)
}

/**
 * 所有 ipcMain.handle 的统一受信任包装（I4）：校验发送者身份、接入账号工作隔离与错误审计日志。
 */
export function createTrustedIpcRegistrar<Channel extends string, Policy>(
  options: TrustedIpcRegistrarOptions<Channel, Policy>,
): TrustedIpcRegistrar<Channel> {
  const ipc = options.ipcMain ?? electronIpcMain
  const isTrustedSender = options.isTrustedSender ?? defaultTrustedSender
  const accountSessionReady = options.accountSessionReady ?? Promise.resolve()
  const registeredChannels: Channel[] = []

  function registerTrustedHandler(channel: Channel, handler: TrustedIpcHandler): void {
    registeredChannels.push(channel)
    const policy = options.policies[channel]
    ipc.handle(channel, (event, ...args) => {
      if (!isTrustedSender(event, options.urlPolicy)) {
        options.onDenied?.(channel, event)
        throw new Error('已拒绝来自非应用页面的操作请求')
      }
      const startedAt = Date.now()
      try {
        const scoped = options.isAccountScoped(policy, channel, args)
        const shouldWrap = options.shouldWrapAccountWork?.(policy, channel, args) ?? true
        const invoke = () => (scoped && options.accountWork && shouldWrap
          ? options.accountWork.run(() => handler(event, ...args), {
              checkRevision: options.shouldCheckRevision(policy, channel, args),
            })
          : handler(event, ...args))

        let result: unknown
        if (scoped && options.awaitAccountSession) {
          const custom = options.customInvoke?.(channel, event, args, invoke)
          result = custom?.handled ? custom.value : accountSessionReady.then(invoke)
        } else {
          result = invoke()
        }

        if (isPromiseLike(result)) {
          return Promise.resolve(result).then((value) => {
            options.onSuccess?.(channel, policy, args, value, startedAt)
            return value
          }, (error: unknown) => {
            options.onFailure?.(channel, policy, args, error, startedAt)
            if (options.mapError) return options.mapError(channel, policy, args, error, startedAt)
            throw error
          })
        }
        options.onSuccess?.(channel, policy, args, result, startedAt)
        return result
      } catch (error) {
        options.onFailure?.(channel, policy, args, error, startedAt)
        if (options.mapError) return options.mapError(channel, policy, args, error, startedAt)
        throw error
      }
    })
  }

  function dispose(): void {
    for (const channel of registeredChannels) {
      ipc.removeHandler(channel)
    }
  }

  return {
    registerTrustedHandler,
    registeredChannels,
    dispose,
  }
}
