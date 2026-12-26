// 1.0 手机遥控的组装。凭据和绑定的人跟经典界面用同一个 <userData>/codex-remote，别的放 <userData>/remote-control。
// 还没登记到同目录的 registry.ts。登记以前要做的几件写在 docs/1.0/18-remote-control-wiring.md，
// 其中 main.ts 那几行没有的话，经典界面那一套会跟这一套同时连着。
import { randomInt } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { app, powerSaveBlocker, safeStorage, shell } from 'electron'
import { feishuDeveloperConsoleUrl, type RemoteChannelLogDetail, type RemoteChannelLogLevel } from '../../codex-remote-channel'
import { createRemoteChannelAdapter } from '../../codex-remote-channels'
import { verifyFeishuCredential } from '../../codex-remote-feishu'
import { generateApprovalNonce } from '../../codex-remote-service'
import { CodexRemoteStore } from '../../codex-remote-store'
import { buildWeixinBotAgent } from '../../codex-remote-weixin-api'
import { createWeixinLoginController } from '../../codex-remote-weixin-login'
import { createChannelVault } from '../../remote-control/channel-vault'
import { phoneMessages } from '../../remote-control/messages'
import type { PhoneChats } from '../../remote-control/phone-desk'
import { createRemoteControl, type RemoteControl } from '../../remote-control/service'
import { createRemoteControlStateStore } from '../../remote-control/state-store'
import { sharedRemoteSystemLock, type RemoteSystemLock } from '../../remote-control/system-lock'
import { codexRemoteOffMessage } from '../../remote-features'
import type { RemoteControlDomainService } from '../../ui-bridge/core/remote-control-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'
import { resolveUnattendedParts } from './unattended'

/** `hostedChats` 是对话服务的内部入口，还没合进公用环境；合进来以后这里只写 `UiDomainEnvironment`。 */
export type RemoteControlEnvironment = UiDomainEnvironment & {
  readonly hostedChats: () => { port(origin: 'remote'): PhoneChats } | null
}

/** 退出最多等 2 秒。过了这么久软件还在，就是没退成（安装程序没起来），把刚关掉的遥控接回来。 */
const quitAbandonedMs = 10_000

const elevationUnknownMessage = '无法确认星芒是否以管理员身份运行，为保障安全，此时无法开启遥控。请重新打开星芒后重试。'

function setTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => clearTimeout(timer)
}

/** 经典界面那一套开着时不拿这把锁，直接看它有没有渠道开着；它打开以前会来看这把锁（见 ../codex-remote.ts）。 */
function lockAgainstClassic(classicIsOpen: () => boolean): RemoteSystemLock {
  return {
    acquire: (system, turnOff) => !classicIsOpen() && sharedRemoteSystemLock.acquire(system, turnOff),
    release: (system) => sharedRemoteSystemLock.release(system),
    holder: () => (classicIsOpen() ? 'classic' : sharedRemoteSystemLock.holder()),
    turnOff: () => sharedRemoteSystemLock.turnOff(),
    subscribe: (listener) => sharedRemoteSystemLock.subscribe(listener),
  }
}

export function createRemoteControlRuntime(environment: RemoteControlEnvironment): UiDomainRuntime<RemoteControlDomainService> | null {
  const chats = environment.hostedChats()?.port('remote')
  if (!chats) return null
  const { userDataDirectory, platform, runtimeLog, sessionFetch, hostOptions } = environment
  const { codexRemote: classic, remoteFeatures } = hostOptions
  let sleepBlocker: number | null = null
  let transitioning = false
  let disposed = false
  let cancelComeback: (() => void) | null = null

  function log(level: RemoteChannelLogLevel, event: string, detail?: RemoteChannelLogDetail): void {
    runtimeLog.log(level, 'main', event, `手机遥控：${event}`, detail)
  }

  function noteFailure(step: string): (error: unknown) => void {
    return (error) => runtimeLog.exception('main', 'remote-control.failed', error, { step })
  }

  /** 只挡自动睡眠，屏幕照样关。挡不上不影响遥控。 */
  function keepAwake(active: boolean): void {
    if (active === (sleepBlocker !== null)) return
    try {
      if (sleepBlocker !== null) powerSaveBlocker.stop(sleepBlocker)
      sleepBlocker = active ? powerSaveBlocker.start('prevent-app-suspension') : null
    } catch (error) {
      sleepBlocker = null
      noteFailure('keep-awake')(error)
    }
  }

  const remote: RemoteControl = createRemoteControl({
    vault: createChannelVault(() => new CodexRemoteStore(path.join(userDataDirectory, 'codex-remote'), safeStorage, platform)),
    state: createRemoteControlStateStore(path.join(userDataDirectory, 'remote-control')),
    chats,
    // 跟自动任务、邮件、机器人共用一个计数器，加起来才不会超过每分钟的上限。
    limiter: resolveUnattendedParts(environment).limiter,
    lock: lockAgainstClassic(() => classic?.hasEnabledChannel() ?? false),
    createAdapter: createRemoteChannelAdapter,
    createWeixinLogin: (dependencies) => createWeixinLoginController({
      ...dependencies,
      fetch: sessionFetch,
      botAgent: buildWeixinBotAgent(app.getVersion()),
      now: Date.now,
      // 只有扫码登录用得到二维码库，到这一步才加载，不拖慢开机。
      renderQrCode: async (content) => (await import('qrcode')).default.toDataURL(content, { errorCorrectionLevel: 'M', margin: 2, width: 280 }),
      log,
    }),
    verifyFeishuCredential: (credential) => verifyFeishuCredential({ fetch: sessionFetch, now: Date.now, log }, credential),
    async openFeishuConsole() {
      // 固定网址，不收界面给的地址（I12）。
      await shell.openExternal(feishuDeveloperConsoleUrl)
      return true
    },
    // 是不是管理员身份跟经典界面那一套用同一个结论；问不到就当说不清，不开。
    unavailableReason: () => (classic ? classic.elevationReason() : elevationUnknownMessage)
      ?? (remoteFeatures?.isOff?.('remote-control') ? codexRemoteOffMessage : null),
    keepAwake,
    fetch: sessionFetch,
    appVersion: app.getVersion(),
    homeDirectory: os.homedir(),
    platform,
    now: Date.now,
    setTimer,
    randomInt: (maximum) => randomInt(maximum),
    createNonce: generateApprovalNonce,
    log,
  })

  function followAccount(): void {
    if (disposed || transitioning) return
    remote.follow(environment.captureAccount()?.lease ?? null).catch(noteFailure('follow-account'))
  }

  const unsubscribeFeatures = remoteFeatures?.subscribe?.(() => {
    remote.availabilityChanged().catch(noteFailure('availability'))
  })
  void environment.accountSessionReady.then(followAccount, followAccount)

  return {
    service: remote.service,
    async quiesce() {
      transitioning = true
      // 一开始换，登录代次就先加了一：不换成新的，叫对话停下会被当成过期的登录拒绝。
      remote.renew(environment.readAccountLease())
      await remote.leave(phoneMessages.accountChanged)
    },
    // 换账号的中间几步不看，等 transitionSettled 再说；同一个人续期、登录过期没有那一步，在这里跟上。
    accountChanged: followAccount,
    transitionSettled() {
      transitioning = false
      followAccount()
    },
    resumed: () => remote.woke(),
    activeWork: () => [{ label: '手机遥控任务', count: remote.runningCount(), mayCost: true }],
    prepareToQuit() {
      cancelComeback?.()
      cancelComeback = disposed ? null : setTimer(followAccount, quitAbandonedMs)
      return remote.quit()
    },
    dispose() {
      if (disposed) return
      disposed = true
      cancelComeback?.()
      unsubscribeFeatures?.()
      keepAwake(false)
      remote.dispose().catch(noteFailure('dispose'))
    },
  }
}
