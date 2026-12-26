// 1.0 手机遥控的组装。凭据和绑定的人跟经典界面用同一个 <userData>/codex-remote，别的放 <userData>/remote-control。
// 还没登记到同目录的 registry.ts：要等对话服务的内部入口合进来，见 RemoteControlRuntimeParts。
import { randomInt } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { app, powerSaveBlocker, safeStorage, shell } from 'electron'
import { sharedUnattendedRateLimiter } from '../../automations/unattended-rate-limiter'
import { feishuDeveloperConsoleUrl, type RemoteChannelLogDetail, type RemoteChannelLogLevel } from '../../codex-remote-channel'
import { createRemoteChannelAdapter } from '../../codex-remote-channels'
import { verifyFeishuCredential } from '../../codex-remote-feishu'
import { generateApprovalNonce } from '../../codex-remote-service'
import { CodexRemoteStore } from '../../codex-remote-store'
import { buildWeixinBotAgent } from '../../codex-remote-weixin-api'
import { createWeixinLoginController } from '../../codex-remote-weixin-login'
import { createChannelVault } from '../../remote-control/channel-vault'
import type { HostedChatPort } from '../../remote-control/hosted-chat-port'
import { phoneMessages } from '../../remote-control/messages'
import { createRemoteControl, type RemoteControl } from '../../remote-control/service'
import { createRemoteControlStateStore, type PhoneConversation } from '../../remote-control/state-store'
import { sharedRemoteSystemLock, type RemoteSystemLock } from '../../remote-control/system-lock'
import type { RemoteFeatureGate } from '../../remote-feature-gate'
import { codexRemoteOffMessage } from '../../remote-features'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { RemoteControlDomainService } from '../../ui-bridge/core/remote-control-contract'
import { resolveCodexRemoteAvailability, type CodexRemoteWindowsExecution } from '../codex-remote'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 公用环境里还没有的几样，由登记的地方补上。 */
export interface RemoteControlRuntimeParts {
  /** 对话服务给手机遥控的那一个入口（来源 `remote`），跟首页对话是同一个实例。 */
  readonly chats: HostedChatPort
  /** 启动时那次权限探测的结论，跟经典界面的手机遥控用同一份。 */
  readonly windowsExecution: CodexRemoteWindowsExecution
  readonly features: Pick<RemoteFeatureGate, 'isOff' | 'subscribe'>
  /** 电脑上最近的对话。不给时手机上只列在手机上开过的。 */
  readonly listComputerConversations?: (lease: UiAccountLease) => Promise<readonly PhoneConversation[]>
}

function setTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => clearTimeout(timer)
}

/** 经典界面那一套不认得这把锁，直接看它有没有渠道开着。 */
function lockAgainstClassic(classicIsOpen: () => boolean): RemoteSystemLock {
  return {
    acquire: (system) => !classicIsOpen() && sharedRemoteSystemLock.acquire(system),
    release: (system) => sharedRemoteSystemLock.release(system),
    holder: () => (classicIsOpen() ? 'classic' : sharedRemoteSystemLock.holder()),
  }
}

export function createRemoteControlRuntime(environment: UiDomainEnvironment, parts: RemoteControlRuntimeParts): UiDomainRuntime<RemoteControlDomainService> {
  const { userDataDirectory, platform, runtimeLog, sessionFetch } = environment
  let sleepBlocker: number | null = null
  let transitioning = false
  let disposed = false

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
    chats: parts.chats,
    limiter: sharedUnattendedRateLimiter,
    lock: lockAgainstClassic(() => environment.hostOptions.codexRemote?.hasEnabledChannel() ?? false),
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
    unavailableReason: () => resolveCodexRemoteAvailability(platform, parts.windowsExecution)
      ?? (parts.features.isOff('remote-control') ? codexRemoteOffMessage : null),
    keepAwake,
    ...(parts.listComputerConversations ? { listComputerConversations: parts.listComputerConversations } : {}),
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

  const unsubscribeFeatures = parts.features.subscribe(() => {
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
    prepareToQuit: () => remote.leave(phoneMessages.quitting),
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeFeatures()
      keepAwake(false)
      remote.dispose().catch(noteFailure('dispose'))
    },
  }
}
