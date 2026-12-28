import { describe, expect, it } from 'vitest'
import {
  IDLE_INSTALL_AFTER_PROMPT_MS,
  IDLE_INSTALL_IDLE_MS,
  IDLE_INSTALL_STATUS_WAIT_MS,
  IDLE_POLL_MS,
  PROMPT_POLL_MS,
  PROMPT_QUIET_INPUT_MS,
  buildInstallPrompt,
  createUpdateInstallPrompter,
  decideIdleInstall,
  isAwayFromComputer,
  resolveInstallPromptVersion,
  selectQuitUpdate,
  type IdleInstallInput,
  type InstallPrompt,
  type InstallPromptAnswer,
  type UpdateInstallPrompterOptions,
} from './update-install-prompt'
import type { UpdateSnapshot } from './updater'

function snapshot(patch: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    phase: 'downloaded',
    currentVersion: '0.2.21',
    availableVersion: '0.2.22',
    releaseName: null,
    releaseNotesText: null,
    checkedAt: null,
    progress: null,
    error: null,
    development: false,
    ...patch,
  }
}

function idleInput(patch: Partial<IdleInstallInput> = {}): IdleInstallInput {
  return {
    platform: 'darwin',
    unattended: true,
    autoUpdate: true,
    snapshot: snapshot(),
    idleMs: IDLE_INSTALL_IDLE_MS,
    locked: false,
    windowVisible: false,
    busy: false,
    toolsWorking: false,
    accelerationActive: false,
    remoteControlActive: false,
    videoWorking: false,
    rendererBusy: false,
    attempted: false,
    promptOpen: false,
    notBefore: null,
    now: 1_000,
    ...patch,
  }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve()
}

interface Harness {
  options: UpdateInstallPrompterOptions
  state: {
    snapshot: UpdateSnapshot; idleMs: number; locked: boolean; now: number; windowVisible: boolean; standardAccount: boolean | null; attempted: string | null
    autoUpdate: boolean; unattended: boolean; busy: boolean; tools: boolean; acceleration: boolean
    remote: boolean; remoteBusy: boolean; video: boolean; renderer: boolean; payment: boolean
  }
  timers: Array<{ callback: () => void; ms: number; cancelled: boolean }>
  asks: Array<{ prompt: InstallPrompt; signal: AbortSignal; answer(value: InstallPromptAnswer): void }>
  installedNow: string[]
  installedIdle: string[]
  events: string[]
  runTimers(): Promise<void>
}

function harness(platform: NodeJS.Platform = 'darwin', patch: Partial<UpdateInstallPrompterOptions> = {}): Harness {
  const state: Harness['state'] = {
    snapshot: snapshot(), idleMs: 0, locked: false, now: 1_000, windowVisible: false, standardAccount: false, attempted: null,
    autoUpdate: true, unattended: true, busy: false, tools: false, acceleration: false,
    remote: false, remoteBusy: false, video: false, renderer: false, payment: false,
  }
  const timers: Harness['timers'] = []
  const asks: Harness['asks'] = []
  const installedNow: string[] = []
  const installedIdle: string[] = []
  const events: string[] = []
  const options: UpdateInstallPrompterOptions = {
    platform,
    getState: () => state.snapshot,
    autoUpdate: () => state.autoUpdate,
    standardAccount: () => state.standardAccount,
    unattended: () => state.unattended,
    elevated: () => false,
    idleMs: () => state.idleMs,
    locked: () => state.locked,
    windowVisible: () => state.windowVisible,
    busy: () => state.busy,
    toolsWorking: () => state.tools,
    accelerationActive: () => state.acceleration,
    remoteControlActive: () => state.remote,
    remoteControlBusy: () => state.remoteBusy,
    videoWorking: () => state.video,
    rendererBusy: () => state.renderer,
    paymentWindowOpen: () => state.payment,
    attempted: (version) => state.attempted === version,
    ask: (prompt, signal) => new Promise<InstallPromptAnswer>((resolve) => {
      // Electron closes an aborted message box as if the cancel button was pressed.
      signal.addEventListener('abort', () => resolve('later'))
      asks.push({ prompt, signal, answer: resolve })
    }),
    installNow: async (version) => { installedNow.push(version) },
    refreshServiceStatus: async () => null,
    installWhileIdle: async (version) => { installedIdle.push(version) },
    log: (_level, event) => { events.push(event) },
    now: () => state.now,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cancelled: false }
      timers.push(timer)
      return () => { timer.cancelled = true }
    },
    ...patch,
  }
  return {
    options,
    state,
    timers,
    asks,
    installedNow,
    installedIdle,
    events,
    async runTimers() {
      const due = timers.splice(0).filter((timer) => !timer.cancelled)
      for (const timer of due) timer.callback()
      await settle()
    },
  }
}

describe('update install prompt copy', () => {
  it('matches the wording approved on 2026-10-25 for each kind of computer', () => {
    // The Mac keychain sentence was approved on 2026-10-28.
    expect(buildInstallPrompt('0.2.22', 'darwin', { unattended: true })).toEqual({
      title: '星芒AI管理工具',
      message: '新版 0.2.22 已下载，是否立即安装？',
      detail: '安装时星芒将先关闭，完成后自动打开。重启后 Mac 可能弹出钥匙串密码框，请输入本机开机密码并点击「始终允许」。如暂不安装，电脑空闲时星芒将自动安装，安装完成后仍保留在菜单栏。',
      buttons: ['稍后再说', '现在安装'],
    })
    expect(buildInstallPrompt('0.2.22', 'darwin', { unattended: false }).detail)
      .toBe('安装时星芒将先关闭，完成后自动打开。重启后 Mac 可能弹出钥匙串密码框，请输入本机开机密码并点击「始终允许」。如暂不安装，将在退出星芒或下次启动时自动安装。')
    expect(buildInstallPrompt('0.2.22', 'win32', { unattended: false }).detail)
      .toBe('安装时星芒将先关闭，完成后自动打开。Windows 弹出授权窗口时，请点击「是」。如暂不安装，将在关闭软件或下次启动时自动安装。')
    // Running elevated already, so no consent window appears.
    expect(buildInstallPrompt('0.2.22', 'win32', { unattended: false, elevated: true }).detail)
      .toBe('安装时星芒将先关闭，完成后自动打开。如暂不安装，将在关闭软件或下次启动时自动安装。')
  })

  it('mentions the keychain prompt only on a Mac', () => {
    for (const platform of ['win32', 'linux'] as const) {
      for (const unattended of [true, false]) expect(buildInstallPrompt('0.2.22', platform, { unattended }).detail).not.toContain('钥匙串')
    }
  })

  it('puts the safe answer first so it is the default and the cancel button', () => {
    expect(buildInstallPrompt('0.2.22', 'win32', { unattended: false }).buttons[0]).toBe('稍后再说')
  })

  it('asks about the suggested older version, in the settings page wording, when the install is a rollback', () => {
    // D11：只换问的那句，其余照旧。
    for (const platform of ['win32', 'darwin'] as const) {
      expect(buildInstallPrompt('0.2.21', platform, { unattended: false, rollback: true })).toEqual({
        ...buildInstallPrompt('0.2.21', platform, { unattended: false }),
        message: '建议回退的 0.2.21 版已下载，是否立即安装？',
      })
    }
    expect(buildInstallPrompt('0.2.22', 'win32', { unattended: false, rollback: false }))
      .toEqual(buildInstallPrompt('0.2.22', 'win32', { unattended: false }))
  })
})

describe('resolveInstallPromptVersion', () => {
  const base = { autoUpdate: true, snapshot: snapshot(), attempted: false, standardAccount: false }

  it('asks about a downloaded version that no automatic install has taken', () => {
    // Downloaded during this run, or downloaded before it while the launch install held it back
    // (a login launch waiting for the first window, or the two-minute launch window missed).
    expect(resolveInstallPromptVersion(base)).toBe('0.2.22')
  })

  it('leaves a version the launch install or another automatic install has taken to that install', () => {
    expect(resolveInstallPromptVersion({ ...base, attempted: true })).toBeNull()
  })

  it('does not ask when the customer cannot or did not choose to install automatically', () => {
    expect(resolveInstallPromptVersion({ ...base, autoUpdate: false })).toBeNull()
    expect(resolveInstallPromptVersion({ ...base, standardAccount: true })).toBeNull()
    // Whether the Windows account is an administrator is not known yet.
    expect(resolveInstallPromptVersion({ ...base, standardAccount: null })).toBeNull()
    expect(resolveInstallPromptVersion({ ...base, snapshot: snapshot({ installMethod: 'system-installer' }) })).toBeNull()
  })

  it('does not ask while the launch install notice is counting down or nothing is ready', () => {
    const notice = { version: '0.2.22', title: '星芒AI即将更新', body: '…', installAt: 5_000 }
    expect(resolveInstallPromptVersion({ ...base, snapshot: snapshot({ launchInstallNotice: notice }) })).toBeNull()
    expect(resolveInstallPromptVersion({ ...base, snapshot: snapshot({ phase: 'downloading' }) })).toBeNull()
    expect(resolveInstallPromptVersion({ ...base, snapshot: snapshot({ error: { code: 'X', message: '装失败了' } }) })).toBeNull()
  })
})

describe('decideIdleInstall', () => {
  it('installs on an idle or locked Mac that can install without asking for a password', () => {
    expect(decideIdleInstall(idleInput())).toBe('0.2.22')
    expect(decideIdleInstall(idleInput({ idleMs: 0, locked: true }))).toBe('0.2.22')
  })

  it('never installs unattended on Windows or on a Mac that would ask for a password', () => {
    expect(decideIdleInstall(idleInput({ platform: 'win32' }))).toBeNull()
    expect(decideIdleInstall(idleInput({ unattended: false }))).toBeNull()
    expect(decideIdleInstall(idleInput({ autoUpdate: false }))).toBeNull()
  })

  it('waits while someone may be using the computer or 星芒', () => {
    expect(decideIdleInstall(idleInput({ idleMs: IDLE_INSTALL_IDLE_MS - 1 }))).toBeNull()
    expect(decideIdleInstall(idleInput({ windowVisible: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ busy: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ toolsWorking: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ accelerationActive: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ promptOpen: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ notBefore: 1_001 }))).toBeNull()
    expect(decideIdleInstall(idleInput({ notBefore: 1_000 }))).toBe('0.2.22')
  })

  it('waits while the phone remote is on, a video is being made, or the window has work in hand', () => {
    expect(decideIdleInstall(idleInput({ remoteControlActive: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ videoWorking: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ rendererBusy: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ locked: true, remoteControlActive: true }))).toBeNull()
  })

  it('waits while a remote that comes back after a restart still has work or recent messages (YR-3)', () => {
    expect(decideIdleInstall(idleInput({ remoteControlBusy: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ locked: true, remoteControlBusy: true }))).toBeNull()
    expect(decideIdleInstall(idleInput({ remoteControlBusy: false }))).toBe('0.2.22')
  })

  it('tries each version once', () => {
    expect(decideIdleInstall(idleInput({ attempted: true }))).toBeNull()
  })

  it('treats a locked screen or a long pause as nobody at the computer', () => {
    expect(isAwayFromComputer(0, true)).toBe(true)
    expect(isAwayFromComputer(IDLE_INSTALL_IDLE_MS, false)).toBe(true)
    expect(isAwayFromComputer(IDLE_INSTALL_IDLE_MS - 1, false)).toBe(false)
  })
})

describe('the download selected for quit', () => {
  it('drops a pending automatic quit install when the rollback pause resumes, but allows a new manual choice', () => {
    let state = snapshot({ downloadId: 7, requiredVersion: '0.2.22', pausedAfterRollback: false })
    const automatic = selectQuitUpdate(() => state)
    expect(automatic?.isCurrent()).toBe(true)
    state = { ...state, requiredVersion: null, pausedAfterRollback: true }
    expect(automatic?.isCurrent()).toBe(false)
    const manual = selectQuitUpdate(() => state)
    expect(manual?.isCurrent()).toBe(true)
  })

  it('keeps approval across unrelated notifications but never transfers it to a different download', () => {
    const original = snapshot({ downloadId: 7 })
    let state = original
    const selected = selectQuitUpdate(() => state)
    expect(selected).toMatchObject({ version: original.availableVersion, rollback: false })
    state = { ...original, releaseName: '新说明' }
    expect(selected?.isCurrent()).toBe(true)
    for (const change of [
      { downloadId: 8 }, { downloadId: undefined }, { availableVersion: '0.2.23' },
      { phase: 'idle' }, { requiredVersion: '0.2.23' }, { downloadedBelowMinimum: true },
      { installHandoffLocked: true }, { error: { code: 'FAILED', message: '安装失败' } },
    ] as const) {
      state = { ...original, ...change }
      expect(selected?.isCurrent()).toBe(false)
    }
  })

  it('skips unidentifiable, locked and below-minimum downloads before making an offer', () => {
    expect(selectQuitUpdate(() => snapshot())).toBeNull()
    expect(selectQuitUpdate(() => snapshot({ downloadId: 7, installHandoffLocked: true }))).toBeNull()
    expect(selectQuitUpdate(() => snapshot({
      downloadId: 7, installMethod: 'system-installer', requiredVersion: null, downloadedBelowMinimum: true,
    }))).toBeNull()
  })
})

describe('createUpdateInstallPrompter', () => {
  it('does not carry an open prompt over to another download of the same version', async () => {
    const test = harness()
    test.state.snapshot = snapshot({ downloadId: 1 })
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    test.state.snapshot = snapshot({ downloadId: 2 })
    prompter.observe(test.state.snapshot)
    test.asks[0].answer('install')
    await settle()
    expect(test.installedNow).toEqual([])
    await test.runTimers()
    expect(test.asks).toHaveLength(2)
    test.asks[1].answer('install')
    await settle()
    expect(test.installedNow).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('words the prompt as a rollback when the package waiting on disk is older than this version', async () => {
    const test = harness()
    test.state.snapshot = snapshot({ currentVersion: '0.2.22', availableVersion: '0.2.21', rollback: true })
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.asks[0].prompt.message).toBe('建议回退的 0.2.21 版已下载，是否立即安装？')
    prompter.dispose()
  })

  it('waits for a pause in typing, asks once, and holds the idle install until well after "later"', async () => {
    const test = harness()
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    expect(test.timers.map((timer) => timer.ms)).toEqual([PROMPT_POLL_MS])
    await test.runTimers()
    expect(test.asks).toHaveLength(0)

    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.asks[0].prompt.message).toBe('新版 0.2.22 已下载，是否立即安装？')

    test.asks[0].answer('later')
    await settle()
    prompter.observe(test.state.snapshot)
    expect(test.asks).toHaveLength(1)

    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    test.state.now += IDLE_INSTALL_AFTER_PROMPT_MS - 1
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
    test.state.now += 1
    expect(test.timers.map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    // One idle attempt per version: nothing keeps polling afterwards.
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    expect(test.timers).toEqual([])
    prompter.dispose()
  })

  it('keeps the pending poll when the update state is reported again', async () => {
    const test = harness()
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    prompter.observe(test.state.snapshot)
    prompter.observe(test.state.snapshot)
    expect(test.timers.filter((timer) => !timer.cancelled)).toHaveLength(1)
    expect(test.timers).toHaveLength(1)
    prompter.dispose()
  })

  it('installs the asked version when the customer clicks install, and not one that changed meanwhile', async () => {
    const accepted = harness('win32')
    const prompter = createUpdateInstallPrompter(accepted.options)
    accepted.state.idleMs = PROMPT_QUIET_INPUT_MS
    prompter.observe(accepted.state.snapshot)
    await accepted.runTimers()
    accepted.asks[0].answer('install')
    await settle()
    expect(accepted.installedNow).toEqual(['0.2.22'])
    prompter.dispose()

    const changed = harness('win32')
    const other = createUpdateInstallPrompter(changed.options)
    changed.state.idleMs = PROMPT_QUIET_INPUT_MS
    other.observe(changed.state.snapshot)
    await changed.runTimers()
    changed.state.snapshot = snapshot({ availableVersion: '0.2.23' })
    changed.asks[0].answer('install')
    await settle()
    expect(changed.installedNow).toEqual([])
    other.dispose()
  })

  it('says a question is up from the moment it appears until it is answered', async () => {
    const test = harness('win32')
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    prompter.observe(test.state.snapshot)
    expect(prompter.prompting()).toBe(false)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(prompter.prompting()).toBe(true)
    test.asks[0].answer('later')
    await settle()
    expect(prompter.prompting()).toBe(false)
    prompter.dispose()
  })

  it('skips the question and installs while idle when nobody is at the Mac', async () => {
    const test = harness()
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.locked = true
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.events).toContain('install.prompt.away')
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('reads the service status again before installing while idle and skips a version withdrawn meanwhile', async () => {
    const order: string[] = []
    const test = harness('darwin', {
      refreshServiceStatus: async () => {
        order.push('refresh')
        // The updater drops a downloaded offer the moment it learns it was withdrawn (withdrawOffer).
        if (test.state.snapshot.availableVersion === '0.2.22') test.state.snapshot = snapshot({ phase: 'idle', availableVersion: null })
        return null
      },
      installWhileIdle: async (version) => { order.push(`install ${version}`) },
    })
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.locked = true
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(order).toEqual(['refresh'])
    expect(test.events).toContain('install.idle.withdrawn')
    expect(test.events).not.toContain('install.idle')

    // The fixed version downloaded later in the same run still installs while idle.
    test.state.snapshot = snapshot({ availableVersion: '0.2.23' })
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(order).toEqual(['refresh', 'refresh', 'install 0.2.23'])
    prompter.dispose()
  })

  it('installs on the last known withdrawal list when the service status is slow or unreadable', async () => {
    const slow = harness('darwin', { refreshServiceStatus: () => new Promise<never>(() => undefined) })
    const slowPrompter = createUpdateInstallPrompter(slow.options)
    slow.state.locked = true
    slowPrompter.observe(slow.state.snapshot)
    await slow.runTimers()
    await slow.runTimers()
    expect(slow.installedIdle).toEqual([])
    expect(slow.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_INSTALL_STATUS_WAIT_MS])
    await slow.runTimers()
    expect(slow.installedIdle).toEqual(['0.2.22'])
    slowPrompter.dispose()

    const failing = harness('darwin', { refreshServiceStatus: async () => { throw new Error('offline') } })
    const failingPrompter = createUpdateInstallPrompter(failing.options)
    failing.state.locked = true
    failingPrompter.observe(failing.state.snapshot)
    await failing.runTimers()
    await failing.runTimers()
    expect(failing.installedIdle).toEqual(['0.2.22'])
    // The wait timer is dropped once the read settles.
    expect(failing.timers.filter((timer) => timer.ms === IDLE_INSTALL_STATUS_WAIT_MS).every((timer) => timer.cancelled)).toBe(true)
    failingPrompter.dispose()
  })

  it('does not install while idle if 星芒 is closing while the service status is read', async () => {
    const test = harness('darwin', { refreshServiceStatus: () => new Promise<never>(() => undefined) })
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.locked = true
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    prompter.dispose()
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
  })

  it('closes an unanswered question once the customer has walked away, then installs without the extra wait', async () => {
    const test = harness()
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    // Still around: the question stays up.
    await test.runTimers()
    expect(test.asks[0].signal.aborted).toBe(false)

    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    await test.runTimers()
    expect(test.asks[0].signal.aborted).toBe(true)
    expect(test.events).toContain('install.prompt.abandoned')
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    expect(test.installedNow).toEqual([])
    prompter.dispose()
  })

  it('waits for the customer to come back before asking when a 星芒 window is open on a Mac nobody is at', async () => {
    const test = harness()
    test.state.windowVisible = true
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    // An idle install needs every window tucked away, so marking the version as asked would leave it alone for the whole run.
    expect(test.asks).toHaveLength(0)
    expect(test.events).not.toContain('install.prompt.away')
    expect(test.events).toContain('install.prompt.away-window-open')
    // Away may last all night: look less often until someone is back.
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.installedIdle).toEqual([])
    expect(test.events.filter((event) => event === 'install.prompt.away-window-open')).toHaveLength(1)

    // Back and typing: wait for the usual pause, checking at the usual pace.
    test.state.locked = false
    test.state.idleMs = 0
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([PROMPT_POLL_MS])
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.asks[0].prompt.message).toBe('新版 0.2.22 已下载，是否立即安装？')
    prompter.dispose()
  })

  it('treats a window state that cannot be read as open and waits for the customer', async () => {
    const test = harness('darwin', { windowVisible: () => { throw new Error('gone') } })
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.events).not.toContain('install.prompt.away')
    expect(test.asks).toHaveLength(0)
    expect(test.installedIdle).toEqual([])
    test.state.locked = false
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    prompter.dispose()
  })

  it('goes back to the idle install once every window is tucked away while nobody is there', async () => {
    const test = harness()
    test.state.windowVisible = true
    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.events).toContain('install.prompt.away-window-open')

    test.state.windowVisible = false
    await test.runTimers()
    expect(test.events).toContain('install.prompt.away')
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('keeps the question up for the customer when a window was already open before it appeared', async () => {
    const test = harness()
    test.state.windowVisible = true
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)

    test.state.idleMs = IDLE_INSTALL_IDLE_MS * 6
    await test.runTimers()
    await test.runTimers()
    expect(test.asks[0].signal.aborted).toBe(false)
    expect(test.events).not.toContain('install.prompt.abandoned')
    expect(test.installedIdle).toEqual([])

    test.asks[0].answer('install')
    await settle()
    expect(test.installedNow).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('still closes a question it brought a hidden window up for, although that window is showing now', async () => {
    const test = harness('darwin', {
      ask: (prompt, signal) => new Promise<InstallPromptAnswer>((resolve) => {
        // Like the host: the main window comes up for the question and goes back once it closes.
        test.state.windowVisible = true
        signal.addEventListener('abort', () => {
          test.state.windowVisible = false
          resolve('later')
        })
        test.asks.push({ prompt, signal, answer: resolve })
      }),
    })
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.state.windowVisible).toBe(true)

    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    await test.runTimers()
    expect(test.asks[0].signal.aborted).toBe(true)
    expect(test.events).toContain('install.prompt.abandoned')
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('waits for the customer to come back before asking while the phone remote holds off the idle install, and keeps the question up', async () => {
    const test = harness()
    test.state.remote = true
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    // The remote may stay on all day, so marking the version as asked would leave it alone for the whole run.
    expect(test.asks).toHaveLength(0)
    expect(test.events).not.toContain('install.prompt.away')
    expect(test.events).toContain('install.prompt.away-remote-on')
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.installedIdle).toEqual([])

    test.state.locked = false
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    // An idle install cannot come while the remote stays on, so the question does not promise one.
    expect(test.asks[0].prompt.detail).toBe(buildInstallPrompt('0.2.22', 'darwin', { unattended: false }).detail)
    expect(test.asks[0].prompt.detail).toContain('将在退出星芒或下次启动时自动安装。')

    // Away again, still unanswered: the question stays for when the customer comes back.
    test.state.idleMs = IDLE_INSTALL_IDLE_MS * 6
    await test.runTimers()
    await test.runTimers()
    expect(test.asks[0].signal.aborted).toBe(false)
    expect(test.installedIdle).toEqual([])

    // Remote switched off (or closed after four idle hours) while still away: back to the idle-install rules.
    test.state.remote = false
    await test.runTimers()
    expect(test.asks[0].signal.aborted).toBe(true)
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('holds the idle install while the remote is on after "later", then installs once it is off', async () => {
    const test = harness()
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    test.asks[0].answer('later')
    await settle()

    test.state.remote = true
    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    test.state.now += IDLE_INSTALL_AFTER_PROMPT_MS
    await test.runTimers()
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
    expect(test.timers.map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])

    test.state.remote = false
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('does not wait for the customer when the remote comes back after a restart, and installs once the phone has gone quiet (YR-3)', async () => {
    const test = harness()
    test.state.remoteBusy = true
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    // Switch-on-launch reconnects the remote after the restart, so the away rule skips the question as usual.
    expect(test.asks).toHaveLength(0)
    expect(test.events).toContain('install.prompt.away')
    expect(test.events).not.toContain('install.prompt.away-remote-on')
    await test.runTimers()
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])

    test.state.remoteBusy = false
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('promises the idle install in the question when the remote comes back after a restart (YR-3)', async () => {
    const test = harness()
    test.state.remoteBusy = true
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.asks[0].prompt.detail).toBe(buildInstallPrompt('0.2.22', 'darwin', { unattended: true }).detail)
    prompter.dispose()
  })

  it('looks at the remote again after reading the service status and leaves the install for later when a phone message just came in (YR-3)', async () => {
    const test = harness()
    test.options.refreshServiceStatus = async () => {
      test.state.remoteBusy = true
      return null
    }
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
    expect(test.events).toContain('install.idle.remote-busy')

    test.options.refreshServiceStatus = async () => null
    test.state.remoteBusy = false
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('aborts the idle install without calling installWhileIdle when a window opens during the service-status wait, then retries once hidden again', async () => {
    const test = harness('darwin', { refreshServiceStatus: () => new Promise<never>(() => undefined) })
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_INSTALL_STATUS_WAIT_MS])

    // Customer opens a window during the 3s status refresh window.
    test.state.locked = false
    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    test.state.windowVisible = true
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
    expect(test.events).toContain('install.idle.skipped')
    expect(test.events).not.toContain('install.idle')
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])

    // Once the window is tucked away again while idle, the background install proceeds.
    test.options.refreshServiceStatus = async () => null
    test.state.windowVisible = false
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('aborts the idle install without calling installWhileIdle when the Mac is no longer idle during the service-status wait', async () => {
    const test = harness('darwin', { refreshServiceStatus: () => new Promise<never>(() => undefined) })
    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_INSTALL_STATUS_WAIT_MS])

    // Customer moves the mouse or types during the 3s status refresh window.
    test.state.idleMs = IDLE_INSTALL_IDLE_MS - 1
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
    expect(test.events).toContain('install.idle.skipped')
    expect(test.events).not.toContain('install.idle')
    expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])

    test.options.refreshServiceStatus = async () => null
    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('aborts the idle install without calling installWhileIdle when the queue, CLI tools, acceleration, video, or renderer becomes busy during the service-status read', async () => {
    const keys = ['busy', 'tools', 'acceleration', 'video', 'renderer'] as const
    for (const key of keys) {
      const test = harness()
      test.options.refreshServiceStatus = async () => {
        test.state[key] = true
        return null
      }
      test.state.locked = true
      const prompter = createUpdateInstallPrompter(test.options)
      prompter.observe(test.state.snapshot)
      await test.runTimers()
      await test.runTimers()
      expect(test.installedIdle).toEqual([])
      expect(test.events).toContain('install.idle.skipped')
      expect(test.events).not.toContain('install.idle')
      expect(test.timers.filter((timer) => !timer.cancelled).map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])

      test.options.refreshServiceStatus = async () => null
      test.state[key] = false
      await test.runTimers()
      expect(test.installedIdle).toEqual(['0.2.22'])
      prompter.dispose()
    }
  })

  it('aborts the idle install when service status disables unattended install, auto-update turns off, or another path takes the version meanwhile', async () => {
    const cases: Array<(test: Harness) => void> = [
      (test) => { test.state.unattended = false },
      (test) => { test.state.autoUpdate = false },
      (test) => { test.state.attempted = '0.2.22' },
    ]
    for (const mutate of cases) {
      const test = harness()
      test.options.refreshServiceStatus = async () => {
        mutate(test)
        return null
      }
      test.state.locked = true
      const prompter = createUpdateInstallPrompter(test.options)
      prompter.observe(test.state.snapshot)
      await test.runTimers()
      await test.runTimers()
      expect(test.installedIdle).toEqual([])
      expect(test.events).toContain('install.idle.skipped')
      expect(test.events).not.toContain('install.idle')
      prompter.dispose()
    }
  })

  it('treats a remote work state that cannot be read as busy (YR-3)', async () => {
    const test = harness('darwin', { remoteControlBusy: () => { throw new Error('gone') } })
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    await test.runTimers()
    expect(test.installedIdle).toEqual([])
    prompter.dispose()
  })

  it('lets a video being made or stitched finish before installing while nobody is at the Mac', async () => {
    const test = harness()
    test.state.locked = true
    test.state.video = true
    test.state.renderer = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    // A video ends within minutes, so the away rule still skips the question.
    expect(test.asks).toHaveLength(0)
    expect(test.events).toContain('install.prompt.away')
    await test.runTimers()
    await test.runTimers()
    expect(test.installedIdle).toEqual([])

    // Clips are back, the stitching in the window still runs.
    test.state.video = false
    await test.runTimers()
    expect(test.installedIdle).toEqual([])

    test.state.renderer = false
    await test.runTimers()
    expect(test.installedIdle).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('treats a remote, video or window-work state that cannot be read as busy', async () => {
    const test = harness('darwin', {
      remoteControlActive: () => { throw new Error('gone') },
      videoWorking: () => { throw new Error('gone') },
      rendererBusy: () => { throw new Error('gone') },
    })
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.events).toContain('install.prompt.away-remote-on')
    expect(test.asks).toHaveLength(0)
    expect(test.installedIdle).toEqual([])
    prompter.dispose()
  })

  it('on Windows still asks when nobody is around and never installs on its own', async () => {
    const test = harness('win32', { unattended: () => false })
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.idleMs = IDLE_INSTALL_IDLE_MS * 3
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.asks[0].prompt.detail).toContain('Windows 弹出授权窗口时，请点击「是」。')
    // No poll while the question waits: nothing on Windows would close it.
    expect(test.timers).toEqual([])
    test.asks[0].answer('later')
    await settle()
    expect(test.timers).toEqual([])
    expect(test.installedIdle).toEqual([])
    prompter.dispose()
  })

  it('holds the question while network acceleration is on and asks once it is off', async () => {
    let accelerating = true
    const test = harness('win32', { unattended: () => false, accelerationActive: () => accelerating })
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    // A gaming session can last hours: look slowly, and log the hold once.
    expect(test.timers.map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])
    expect(test.events.filter((event) => event === 'install.prompt.held')).toHaveLength(1)

    accelerating = false
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.installedNow).toEqual([])
    prompter.dispose()
  })

  it('does not treat a Mac gamer as away while acceleration is on', async () => {
    let accelerating = true
    const test = harness('darwin', { accelerationActive: () => accelerating })
    const prompter = createUpdateInstallPrompter(test.options)
    // Gamepad input does not reset the system idle time.
    test.state.idleMs = IDLE_INSTALL_IDLE_MS
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.events).not.toContain('install.prompt.away')
    expect(test.asks).toHaveLength(0)
    expect(test.installedIdle).toEqual([])

    accelerating = false
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    prompter.dispose()
  })

  it('holds the question while a payment window is open, a reply is streaming or a video is being made', async () => {
    const test = harness('win32', { unattended: () => false })
    const prompter = createUpdateInstallPrompter(test.options)
    // Scanning a payment code or waiting for a reply leaves the mouse alone long enough to look like a pause.
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    test.state.payment = true
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.timers.map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])
    expect(test.events.filter((event) => event === 'install.prompt.held-work')).toHaveLength(1)

    test.state.payment = false
    test.state.renderer = true
    await test.runTimers()
    test.state.renderer = false
    test.state.video = true
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    // One line per kind of work it waited for.
    expect(test.events.filter((event) => event === 'install.prompt.held-work')).toHaveLength(3)

    test.state.video = false
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.installedNow).toEqual([])
    prompter.dispose()
  })

  it('goes back to waiting for a pause in typing once the work is done', async () => {
    const test = harness('win32', { unattended: () => false })
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.renderer = true
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.timers.map((timer) => timer.ms)).toEqual([IDLE_POLL_MS])

    test.state.renderer = false
    test.state.idleMs = 0
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.timers.map((timer) => timer.ms)).toEqual([PROMPT_POLL_MS])
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    prompter.dispose()
  })

  it('holds the question when it cannot tell whether a payment window is open', async () => {
    const test = harness('win32', {
      unattended: () => false,
      paymentWindowOpen: () => { throw new Error('payment window state unavailable') },
    })
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.events).toContain('install.prompt.held-work')
    prompter.dispose()
  })

  it('holds the question when it cannot tell whether acceleration is on', async () => {
    const test = harness('win32', {
      unattended: () => false,
      accelerationActive: () => { throw new Error('acceleration state unavailable') },
    })
    const prompter = createUpdateInstallPrompter(test.options)
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.events).toContain('install.prompt.held')
    prompter.dispose()
  })

  it('waits to ask until it is known whether the Windows account is an administrator', async () => {
    const test = harness('win32', { unattended: () => false })
    test.state.standardAccount = null
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    expect(test.timers).toEqual([])
    test.state.standardAccount = false
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    prompter.dispose()
  })

  it('asks about a version the launch install held for the first window on a Windows login launch', async () => {
    // The launch install decided 'window' and wrote nothing, so the question is the only way this
    // computer installs before it is shut down again.
    const test = harness('win32', { unattended: () => false })
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(1)
    expect(test.asks[0].prompt.message).toBe('新版 0.2.22 已下载，是否立即安装？')
    test.asks[0].answer('install')
    await settle()
    expect(test.installedNow).toEqual(['0.2.22'])
    prompter.dispose()
  })

  it('stops waiting to ask once the launch install takes the version', async () => {
    // The customer opened the window from the tray before the computer went quiet: the launch
    // install announced the version and marked it attempted.
    const test = harness('win32', { unattended: () => false })
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    expect(test.timers.map((timer) => timer.ms)).toEqual([PROMPT_POLL_MS])
    test.state.attempted = '0.2.22'
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.timers).toEqual([])
    prompter.dispose()
  })

  it('does not ask when it cannot tell whether an automatic install has taken the version', async () => {
    const test = harness('win32', {
      unattended: () => false,
      attempted: () => { throw new Error('record unreadable') },
    })
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    prompter.dispose()
  })

  it('leaves a version already tried by another automatic install alone', async () => {
    const test = harness()
    test.state.attempted = '0.2.22'
    test.state.locked = true
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    await test.runTimers()
    expect(test.asks).toHaveLength(0)
    expect(test.installedIdle).toEqual([])
    prompter.dispose()
  })

  it('closes the question and stops polling when disposed', async () => {
    const test = harness()
    test.state.idleMs = PROMPT_QUIET_INPUT_MS
    const prompter = createUpdateInstallPrompter(test.options)
    prompter.observe(test.state.snapshot)
    await test.runTimers()
    prompter.dispose()
    expect(test.asks[0].signal.aborted).toBe(true)
    await settle()
    expect(test.timers.every((timer) => timer.cancelled)).toBe(true)
    expect(test.installedIdle).toEqual([])
  })
})
