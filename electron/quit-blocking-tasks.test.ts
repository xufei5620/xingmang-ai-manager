import { describe, expect, it, vi } from 'vitest'
import { antigravityCliLaunchQueueKey, antigravityDesktopLaunchQueueKey, antigravityInstallQueueKey } from './antigravity-service'
import { providerIds } from './catalog'
import { externalToolIds } from './external-client-contract'
import { isKeepAwakeInstallKey } from './install-keep-awake'
import { codexRemoteLaunchQueueKey } from './provider-launch-service'
import {
  buildChatReplyQuitPrompt,
  buildCloseWindowWarning,
  buildUnfinishedRestartWorkPrompt,
  confirmQuitInterruptions,
  confirmUpdateRestart,
  confirmWindowsRestartWork,
  countUnsavedWorks,
  describeNotKept,
  describeUnsavedWorks,
  unsavedWorks,
  isRollbackInstall,
  resolveInstallableUpdateOnQuit,
  resolveInterruptibleInstallTask,
  waitForUpdateInstallFailure,
  waitForWindowsUpdateHandoff,
  type ChatReplyQuitPrompt,
  type InterruptibleInstallTask,
  type QuitInterruptionConfirmation,
  type UnfinishedRestartWorkPrompt,
  type UpdateRestartConfirmation,
  type WindowsRestartConfirmation,
  stoppedByQuit,
} from './quit-blocking-tasks'
import type { UpdateSnapshot } from './updater'

function snapshot(activeKey: string | null, pendingKeys: string[] = []) {
  return { activeKeys: activeKey ? [activeKey] : [], pendingKeys }
}

describe('interruptible install tasks', () => {
  it('reports nothing while the installation queue is idle', () => {
    expect(resolveInterruptibleInstallTask(snapshot(null))).toBeNull()
  })

  it('names the CLI whose installation is running', () => {
    expect(resolveInterruptibleInstallTask(snapshot('cli:install:claude'))).toEqual({
      key: 'cli:install:claude', description: '正在安装 Claude Code', count: 1,
    })
  })

  it('finds an install running next to a launch, now that unrelated tasks run side by side', () => {
    expect(resolveInterruptibleInstallTask({ activeKeys: ['cli:launch:claude:new:/work', 'desktop:codex:install'], pendingKeys: ['external-client:install:opencode'] })).toEqual({
      key: 'desktop:codex:install', description: '正在安装 Codex 桌面端', count: 2,
    })
  })

  it('names the bundled runtimes and the Codex desktop download', () => {
    const descriptions = ['runtime:node', 'runtime:python', 'desktop:codex:install']
      .map((key) => resolveInterruptibleInstallTask(snapshot(key))?.description)
    expect(descriptions).toEqual(['正在安装 Node.js 运行环境', '正在安装 Python 运行环境', '正在安装 Codex 桌面端'])
  })

  it('names Git, which Windows installs right after Claude Code', () => {
    expect(resolveInterruptibleInstallTask(snapshot('runtime:git'))).toEqual({
      key: 'runtime:git', description: '正在安装 Git', count: 1,
    })
  })

  it('names DeepSeek, which the first open installs by itself', () => {
    expect(resolveInterruptibleInstallTask(snapshot('runtime:harness'))?.description).toBe('正在安装 DeepSeek')
  })

  it('names the external client being installed', () => {
    const descriptions = ['external-client:install:workbuddy', 'external-client:install:claudeDesktop', 'external-client:install:opencode']
      .map((key) => resolveInterruptibleInstallTask(snapshot(key))?.description)
    expect(descriptions).toEqual(['正在安装 WorkBuddy', '正在安装 Claude Desktop', '正在安装 OpenCode'])
  })

  it('names the Antigravity CLI and desktop installs the way their home cards do', () => {
    expect(resolveInterruptibleInstallTask(snapshot(antigravityInstallQueueKey('cli')))).toEqual({
      key: 'antigravity:install:cli', description: '正在安装 Antigravity 命令行', count: 1,
    })
    expect(resolveInterruptibleInstallTask(snapshot(antigravityInstallQueueKey('desktop')))).toEqual({
      key: 'antigravity:install:desktop', description: '正在安装 Antigravity', count: 1,
    })
  })

  it('does not block quitting while Antigravity is only being opened', () => {
    const keys = [antigravityDesktopLaunchQueueKey, antigravityCliLaunchQueueKey('C:\\work', 'win32'), antigravityCliLaunchQueueKey('/work', 'darwin')]
    for (const key of keys) expect(resolveInterruptibleInstallTask(snapshot(key, keys))).toBeNull()
    for (const key of ['antigravity:install:', 'antigravity:install:__proto__', 'antigravity:install:CLI']) {
      expect(resolveInterruptibleInstallTask(snapshot(key))).toBeNull()
    }
  })

  it('ignores launches and uninstalls, which lose nothing when interrupted', () => {
    const keys = ['cli:launch:codex', 'desktop:codex:launch:new:default', 'cli:uninstall:gemini', 'desktop:codex:uninstall', 'external-client:launch:workbuddy']
    for (const key of keys) expect(resolveInterruptibleInstallTask(snapshot(key, keys))).toBeNull()
  })

  // 手机遥控起 Codex 也排进安装队列（#1407 P3-3），但它和终端里打开 Codex 一样只是拉起进程：不拦退出、不挡睡眠。
  it('treats the remote control starting Codex as a launch', () => {
    expect(codexRemoteLaunchQueueKey.startsWith('cli:launch:')).toBe(true)
    expect(resolveInterruptibleInstallTask(snapshot(codexRemoteLaunchQueueKey))).toBeNull()
    expect(isKeepAwakeInstallKey(codexRemoteLaunchQueueKey)).toBe(false)
  })

  it('ignores an unknown or malformed provider so quitting is never blocked by a typo', () => {
    expect(resolveInterruptibleInstallTask(snapshot('cli:install:'))).toBeNull()
    expect(resolveInterruptibleInstallTask(snapshot('cli:install:__proto__'))).toBeNull()
    expect(resolveInterruptibleInstallTask(snapshot('something:else'))).toBeNull()
  })

  it('ignores an unknown or malformed external client the same way', () => {
    for (const key of ['external-client:install:', 'external-client:install:__proto__', 'external-client:install:cursor', 'external-client:install:claudedesktop']) {
      expect(resolveInterruptibleInstallTask(snapshot(key))).toBeNull()
    }
  })

  it('counts queued installs but keeps the name of the one the user is watching', () => {
    const result = resolveInterruptibleInstallTask(snapshot('cli:install:codex', ['cli:launch:grok', 'runtime:node']))
    expect(result).toEqual({ key: 'cli:install:codex', description: '正在安装 Codex CLI', count: 2 })
  })

  it('still warns when only a queued install is waiting behind a launch', () => {
    const result = resolveInterruptibleInstallTask(snapshot('cli:launch:grok', ['cli:install:gemini']))
    expect(result).toEqual({ key: 'cli:install:gemini', description: '正在安装 Gemini CLI', count: 1 })
  })

  it('counts a client queued behind the Git install and keeps naming Git', () => {
    const result = resolveInterruptibleInstallTask(snapshot('runtime:git', ['external-client:install:workbuddy']))
    expect(result).toEqual({ key: 'runtime:git', description: '正在安装 Git', count: 2 })
  })

  it('blocks quitting for exactly the queue keys that also keep the computer awake', () => {
    // 程序里会进安装队列的每一种 key。防睡和退出拦截各认一份，新加一种安装时两边要一起认，
    // 不然就是「电脑不睡了，退出却不拦」。
    const keys = [
      'runtime:node', 'runtime:python', 'runtime:git', 'runtime:harness', 'maintenance:install-leftovers',
      'desktop:codex:install', 'desktop:codex:uninstall', 'desktop:codex:reset', 'desktop:codex:launch:new:zh-CN',
      antigravityInstallQueueKey('cli'), antigravityInstallQueueKey('desktop'),
      antigravityDesktopLaunchQueueKey, antigravityCliLaunchQueueKey('/work', 'darwin'),
      ...providerIds.flatMap((provider) => [`cli:install:${provider}`, `cli:uninstall:${provider}`, `cli:launch:${provider}:new:/work`]),
      ...externalToolIds.flatMap((tool) => [`external-client:install:${tool}`, `external-client:launch:${tool}`]),
    ]
    const blocking = keys.map((key) => [key, resolveInterruptibleInstallTask(snapshot(key)) !== null])
    expect(blocking).toEqual(keys.map((key) => [key, isKeepAwakeInstallKey(key)]))
  })
})

function updateSnapshot(overrides: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    phase: 'downloaded',
    currentVersion: '0.2.8',
    availableVersion: '0.2.9',
    releaseName: null,
    releaseNotesText: null,
    checkedAt: null,
    progress: null,
    error: null,
    failedStep: null,
    development: false,
    ...overrides,
  }
}

describe('unfinished work before restarting to install an update', () => {
  it('says nothing when none of the listed work is running', () => {
    expect(buildUnfinishedRestartWorkPrompt([])).toBeNull()
  })

  it('uses the approved sentence word for word when all three are running', () => {
    expect(buildUnfinishedRestartWorkPrompt(['canvas', 'chat', 'video-compose'])).toEqual({
      kinds: ['chat', 'video-compose', 'canvas'],
      message: '仍有任务未完成',
      detail: '对话仍在回复或生成图片，视频剪辑仍在合成，或画布仍在生成。现在重启将停止这些任务，生成中的图片可能已产生扣费。',
      buttons: ['等待完成', '仍然重启'],
    })
  })

  it('says an unsent message will be lost, never that it may have cost anything', () => {
    const unsent = { label: '待发送消息', count: 1, mayCost: false, message: 'unsent' } as const
    expect(buildChatReplyQuitPrompt([], [unsent])).toEqual({ message: '还有 1 条消息没有发送，退出后不会保留，请先复制。', buttons: ['取消', '仍然退出'] })
    expect(buildUnfinishedRestartWorkPrompt([], [unsent])).toMatchObject({ detail: '还有 1 条消息没有发送，重启后不会保留，请先复制。', buttons: ['取消', '仍然重启'] })
    const maybeSent = { ...unsent, message: 'maybe-sent' } as const
    expect(buildChatReplyQuitPrompt([], [maybeSent])?.message).toBe('有 1 条消息可能已经发出，请先查看对话。')
    expect(buildUnfinishedRestartWorkPrompt([], [maybeSent])?.detail).toBe('有 1 条消息可能已经发出，请先查看对话。')
    const task = { label: '自动任务', count: 2, mayCost: false }
    expect(buildChatReplyQuitPrompt([], [task, unsent])?.message).toBe('自动任务还有 2 项未完成，现在退出将停止。\n还有 1 条消息没有发送，退出后不会保留，请先复制。')
    expect(buildUnfinishedRestartWorkPrompt([], [task, unsent])?.detail).toBe('自动任务还有 2 项未完成。现在重启将停止这些任务。还有 1 条消息没有发送，重启后不会保留，请先复制。')
  })

  it('says boards that are not stored will be lost, and the default answer is to stay', () => {
    const unsaved = { label: '画布', count: 2, mayCost: false, unsaved: true } as const
    expect(buildChatReplyQuitPrompt([], [unsaved])).toEqual({ message: '有 2 个画布还没存上，退出后就没了，请先回去存好。', buttons: ['取消', '仍然退出'] })
    expect(buildUnfinishedRestartWorkPrompt([], [unsaved])).toEqual({ kinds: [], message: '还有内容没存上', detail: '有 2 个画布还没存上，重启后就没了，请先回去存好。', buttons: ['取消', '仍然重启'] })
    expect(buildChatReplyQuitPrompt([], [{ ...unsaved, count: 0 }])).toBeNull()
    const task = { label: '自动任务', count: 1, mayCost: false }
    expect(buildChatReplyQuitPrompt([], [task, unsaved])?.message).toBe('自动任务还有 1 项未完成，现在退出将停止。\n有 2 个画布还没存上，退出后就没了，请先回去存好。')
    expect(buildUnfinishedRestartWorkPrompt([], [task, unsaved])?.detail).toBe('自动任务还有 1 项未完成。现在重启将停止这些任务。有 2 个画布还没存上，重启后就没了，请先回去存好。')
  })

  it('says in one place what quitting loses, boards and messages alike, and nothing while only tasks are running', () => {
    const task = { label: '自动任务', count: 1, mayCost: false }
    const unsaved = { label: '画布', count: 2, mayCost: false, unsaved: true } as const
    const unsent = { label: '首页消息', count: 1, mayCost: false, message: 'unsent' } as const
    expect(describeNotKept([task, unsaved, unsent], '退出')).toBe('还有 1 条消息没有发送，退出后不会保留，请先复制。有 2 个画布还没存上，退出后就没了，请先回去存好。')
    expect(describeNotKept([task], '退出')).toBeNull()
    expect(describeNotKept([], '退出')).toBeNull()
  })

  it('says finished works that have no folder yet are lost on exit and cost again, without calling them running tasks', () => {
    const works = unsavedWorks(2)
    const lost = '有 2 件生成好的作品还没存进素材文件夹，退出后就没了，重新生成会再扣费。素材文件夹能用以后会自动存好。'
    expect(describeNotKept([works], '退出')).toBe(lost)
    expect(describeUnsavedWorks([{ label: '自动任务', count: 1, mayCost: true }, works], '退出')).toBe(lost)
    expect(buildUnfinishedRestartWorkPrompt([], [works])?.detail).toContain(lost.replaceAll('退出', '重启'))
    expect(describeUnsavedWorks([unsavedWorks(0), { label: '画布', count: 2, mayCost: false, unsaved: true }], '退出')).toBe('')
    expect(countUnsavedWorks([works, { label: '画布', count: 2, mayCost: false, unsaved: true }])).toBe(2)
  })

  it('adds up unfinished work reported by the 1.0 domains and names it in both questions', () => {
    const work = [{ label: '自动任务', count: 1, mayCost: true }, { label: '群聊', count: 1, mayCost: false }, { label: '自动任务', count: 2, mayCost: false }]
    expect(buildUnfinishedRestartWorkPrompt([], work)).toMatchObject({ kinds: [], detail: '自动任务还有 3 项未完成，或群聊还有 1 项未完成。现在重启将停止这些任务，可能已产生扣费。' })
    const free = [{ label: '下载', count: 1, mayCost: false }]
    expect(buildUnfinishedRestartWorkPrompt([], free)?.detail).toBe('下载还有 1 项未完成。现在重启将停止这些任务。')
    expect(buildChatReplyQuitPrompt([], free)?.message).toBe('下载还有 1 项未完成，现在退出将停止。')
    expect(buildChatReplyQuitPrompt([], [])).toBeNull()
    expect(buildChatReplyQuitPrompt([], work)).toEqual({ message: '自动任务还有 3 项未完成，群聊还有 1 项未完成，现在退出将停止，可能已产生扣费。', buttons: ['等待完成', '仍然退出'] })
    expect(buildChatReplyQuitPrompt(['chat'], work)?.message).toBe('对话仍在回复或生成图片，现在退出将中断本次生成，生成图片可能已产生扣费。\n自动任务还有 3 项未完成，群聊还有 1 项未完成，也会一起停止。')
  })

  it('names the video studio drawing a shot picture in its approved place, after joining clips', () => {
    expect(buildUnfinishedRestartWorkPrompt(['video-image'])?.detail).toBe('视频剪辑仍在生成分镜图片。现在重启将停止这些任务，生成中的图片可能已产生扣费。')
    expect(buildUnfinishedRestartWorkPrompt(['canvas', 'video-image', 'chat', 'video-compose'])).toMatchObject({
      kinds: ['chat', 'video-compose', 'video-image', 'canvas'],
      detail: '对话仍在回复或生成图片，视频剪辑仍在合成，视频剪辑仍在生成分镜图片，或画布仍在生成。现在重启将停止这些任务，生成中的图片可能已产生扣费。',
    })
  })

  it('lists only the work that is actually running', () => {
    expect(buildUnfinishedRestartWorkPrompt(['chat'])?.detail).toBe('对话仍在回复或生成图片。现在重启将停止这些任务，生成中的图片可能已产生扣费。')
    expect(buildUnfinishedRestartWorkPrompt(['video-compose'])?.detail).toBe('视频剪辑仍在合成。现在重启将停止这些任务，生成中的图片可能已产生扣费。')
    expect(buildUnfinishedRestartWorkPrompt(['canvas'])?.detail).toBe('画布仍在生成。现在重启将停止这些任务，生成中的图片可能已产生扣费。')
    expect(buildUnfinishedRestartWorkPrompt(['canvas', 'chat'])?.detail).toBe('对话仍在回复或生成图片，或画布仍在生成。现在重启将停止这些任务，生成中的图片可能已产生扣费。')
  })

  it('names each kind once however often it is reported', () => {
    expect(buildUnfinishedRestartWorkPrompt(['chat', 'chat'])?.kinds).toEqual(['chat'])
  })
})

describe('confirming a restart to install an update', () => {
  const task: InterruptibleInstallTask = { key: 'cli:install:claude', description: '正在安装 Claude Code', count: 1 }
  const work = buildUnfinishedRestartWorkPrompt(['chat']) as UnfinishedRestartWorkPrompt

  function steps(overrides: Partial<UpdateRestartConfirmation> = {}) {
    return {
      installTask: vi.fn(() => null),
      confirmInstall: vi.fn(async () => true),
      unfinishedWork: vi.fn(() => null),
      confirmWork: vi.fn(async () => true),
      log: vi.fn(),
      ...overrides,
    } satisfies UpdateRestartConfirmation
  }

  it('installs without asking when nothing would be interrupted', async () => {
    const host = steps()
    await expect(confirmUpdateRestart(host)).resolves.toBe(true)
    expect(host.confirmInstall).not.toHaveBeenCalled()
    expect(host.confirmWork).not.toHaveBeenCalled()
    expect(host.log).not.toHaveBeenCalled()
  })

  it('asks about chat, video editing and canvas work even when no tool is installing', async () => {
    const host = steps({ unfinishedWork: () => work })
    await expect(confirmUpdateRestart(host)).resolves.toBe(true)
    expect(host.confirmWork).toHaveBeenCalledWith(work)
    expect(host.confirmInstall).not.toHaveBeenCalled()
  })

  it('keeps the downloaded update for later when the user waits for the work to finish', async () => {
    const host = steps({ unfinishedWork: () => work, confirmWork: vi.fn(async () => false) })
    await expect(confirmUpdateRestart(host)).resolves.toBe(false)
    expect(host.log).toHaveBeenLastCalledWith('install.postponed', '还有任务没做完，这次不装新版本，新版本留着')
  })

  it('asks about the running install first and stops there when the user keeps installing', async () => {
    const unfinishedWork = vi.fn(() => work)
    const host = steps({ installTask: () => task, confirmInstall: vi.fn(async () => false), unfinishedWork })
    await expect(confirmUpdateRestart(host)).resolves.toBe(false)
    expect(host.confirmInstall).toHaveBeenCalledWith(task)
    expect(unfinishedWork).not.toHaveBeenCalled()
    expect(host.confirmWork).not.toHaveBeenCalled()
  })

  it('still asks about the other work after the user agreed to interrupt the install, since that box never mentioned it', async () => {
    const host = steps({ installTask: () => task, unfinishedWork: () => work, confirmWork: vi.fn(async () => false) })
    await expect(confirmUpdateRestart(host)).resolves.toBe(false)
    expect(host.confirmInstall).toHaveBeenCalledOnce()
    expect(host.confirmWork).toHaveBeenCalledOnce()
  })

  it('reads the running work only after the install question, which can take the user minutes to answer', async () => {
    const order: string[] = []
    const host = steps({
      installTask: () => task,
      confirmInstall: async () => { order.push('install-asked'); return true },
      unfinishedWork: () => { order.push('work-read'); return null },
    })
    await expect(confirmUpdateRestart(host)).resolves.toBe(true)
    expect(order).toEqual(['install-asked', 'work-read'])
  })
})

describe('confirming a computer restart from the restart dialog', () => {
  const work = buildUnfinishedRestartWorkPrompt(['chat', 'canvas']) as UnfinishedRestartWorkPrompt

  function steps(overrides: Partial<WindowsRestartConfirmation> = {}) {
    return {
      queueBusy: vi.fn(() => false),
      unfinishedWork: vi.fn(() => null),
      confirmWork: vi.fn(async () => true),
      log: vi.fn(),
      ...overrides,
    } satisfies WindowsRestartConfirmation
  }

  it('restarts without asking when nothing in the creative workspace is running', async () => {
    const host = steps()
    await expect(confirmWindowsRestartWork(host)).resolves.toBe(true)
    expect(host.confirmWork).not.toHaveBeenCalled()
    expect(host.log).not.toHaveBeenCalled()
  })

  it('requires an explicit choice from a direct restart button even when idle', async () => {
    const host = steps({ confirmWork: vi.fn(async () => false) })
    await expect(confirmWindowsRestartWork(host, 'button')).resolves.toBe(false)
    expect(host.confirmWork).toHaveBeenCalledExactlyOnceWith({
      kinds: [],
      message: '要重启整台电脑吗？',
      detail: '请先保存其他软件里的文件。确认后，电脑将在约 15 秒后重启。',
      buttons: ['取消', '重启电脑'],
    })
    const agreed = steps()
    await expect(confirmWindowsRestartWork(agreed, 'button')).resolves.toBe(true)
    expect(agreed.confirmWork).toHaveBeenCalledTimes(1)
  })

  it('combines the computer warning and existing work details in one question', async () => {
    const host = steps({ unfinishedWork: () => work })
    await expect(confirmWindowsRestartWork(host, 'button')).resolves.toBe(true)
    expect(host.confirmWork).toHaveBeenCalledExactlyOnceWith({
      ...work,
      message: '要重启整台电脑吗？',
      detail: expect.stringContaining('请先保存其他软件里的文件。'),
    })
    expect(host.confirmWork).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining(work.detail) }))
  })

  it('never treats a busy queue as consent from a direct button', async () => {
    const host = steps({ queueBusy: () => true })
    await expect(confirmWindowsRestartWork(host, 'button')).resolves.toBe(false)
    expect(host.confirmWork).not.toHaveBeenCalled()
  })

  it('asks the same question as restarting to install an update, naming what is running', async () => {
    const host = steps({ unfinishedWork: () => work })
    await expect(confirmWindowsRestartWork(host)).resolves.toBe(true)
    expect(host.confirmWork).toHaveBeenCalledWith(work)
    expect(host.log).toHaveBeenCalledWith('restart.work-in-progress', '重启电脑前确认：chat,canvas')
  })

  it('does not restart when the user waits for the work to finish', async () => {
    const host = steps({ unfinishedWork: () => work, confirmWork: vi.fn(async () => false) })
    await expect(confirmWindowsRestartWork(host)).resolves.toBe(false)
    expect(host.log).toHaveBeenLastCalledWith('restart.postponed', '还有任务没做完，这次不重启电脑')
  })

  it('leaves a busy install queue to the restart guard instead of asking a question that cannot lead to a restart', async () => {
    const unfinishedWork = vi.fn(() => work)
    const host = steps({ queueBusy: () => true, unfinishedWork })
    await expect(confirmWindowsRestartWork(host)).resolves.toBe(true)
    expect(unfinishedWork).not.toHaveBeenCalled()
    expect(host.confirmWork).not.toHaveBeenCalled()
  })
})

describe('work that carries on the next time the app opens', () => {
  const clips = (count: number, resumesNextTime: number) => ({ label: '等待取回的视频', count, mayCost: count > resumesNextTime, resumesNextTime })

  it('is not named when quitting, restarting or closing the window', () => {
    const left = stoppedByQuit([clips(2, 2)])
    expect(left).toEqual([])
    expect(buildChatReplyQuitPrompt([], left)).toBeNull()
    expect(buildUnfinishedRestartWorkPrompt([], left)).toBeNull()
    expect(buildCloseWindowWarning(left, false)).toBeUndefined()
  })

  it('still warns about the part that would be lost, and about everything else', () => {
    const left = stoppedByQuit([clips(2, 1), { label: '画布生成', count: 1, mayCost: true }])
    expect(left).toEqual([{ label: '等待取回的视频', count: 1, mayCost: true }, { label: '画布生成', count: 1, mayCost: true }])
    expect(buildChatReplyQuitPrompt([], left)?.message).toBe('等待取回的视频还有 1 项未完成，画布生成还有 1 项未完成，现在退出将停止，可能已产生扣费。')
  })
})

describe('warnings in the close window question', () => {
  it('distinguishes paid work, interrupted installs and unrelated work', () => {
    const paid = { label: '对话', count: 1, mayCost: true }
    const local = { label: '文件整理', count: 1, mayCost: false }
    expect(buildCloseWindowWarning([local, { ...paid, count: 0 }], false)).toBeUndefined()
    expect(buildCloseWindowWarning([paid], false)).toBe('正在进行的任务可能已扣费。')
    expect(buildCloseWindowWarning([local], true)).toBe('安装会中断，下次需要重新下载并安装。')
    expect(buildCloseWindowWarning([paid], true)).toBe('正在进行的任务可能已扣费。安装会中断，下次需要重新下载并安装。')
  })
})

describe('chat reply still streaming on quit', () => {
  it('uses the approved sentence and buttons word for word', () => {
    expect(buildChatReplyQuitPrompt(['chat'])).toEqual({
      message: '对话仍在回复或生成图片，现在退出将中断本次生成，生成图片可能已产生扣费。',
      buttons: ['等待完成', '仍然退出'],
    })
  })

  it('stays quiet when the chat is not replying, whatever else is running', () => {
    expect(buildChatReplyQuitPrompt([])).toBeNull()
    // 视频剪辑拼片、画布不在这一问里：画布有自己的关窗确认，拼片没批过退出时的字。
    expect(buildChatReplyQuitPrompt(['video-compose', 'canvas'])).toBeNull()
  })

  it('asks once however the work is reported', () => {
    expect(buildChatReplyQuitPrompt(['video-compose', 'chat', 'chat'])?.message).toBe('对话仍在回复或生成图片，现在退出将中断本次生成，生成图片可能已产生扣费。')
  })

  it('asks with the approved sentence while the video studio draws a shot picture, and only the chat one when both run', () => {
    expect(buildChatReplyQuitPrompt(['video-image'])).toEqual({
      message: '视频剪辑仍在生成分镜图片，现在退出将中止生成，可能已产生扣费。',
      buttons: ['等待完成', '仍然退出'],
    })
    expect(buildChatReplyQuitPrompt(['video-image', 'video-image', 'canvas'])?.message).toBe('视频剪辑仍在生成分镜图片，现在退出将中止生成，可能已产生扣费。')
    expect(buildChatReplyQuitPrompt(['video-image', 'chat'])?.message).toBe('对话仍在回复或生成图片，现在退出将中断本次生成，生成图片可能已产生扣费。')
  })
})

describe('confirming a quit that would interrupt work', () => {
  const task: InterruptibleInstallTask = { key: 'cli:install:claude', description: '正在安装 Claude Code', count: 1 }
  const reply = buildChatReplyQuitPrompt(['chat']) as ChatReplyQuitPrompt

  function steps(overrides: Partial<QuitInterruptionConfirmation> = {}) {
    return {
      installTask: vi.fn(() => null),
      confirmInstall: vi.fn(async () => true),
      chatReply: vi.fn(() => null),
      confirmChatReply: vi.fn(async () => true),
      log: vi.fn(),
      ...overrides,
    } satisfies QuitInterruptionConfirmation
  }

  it('asks nothing and leaves the update question to the caller when nothing would be interrupted', async () => {
    const host = steps()
    await expect(confirmQuitInterruptions(host)).resolves.toBe('none')
    expect(host.confirmInstall).not.toHaveBeenCalled()
    expect(host.confirmChatReply).not.toHaveBeenCalled()
    expect(host.log).not.toHaveBeenCalled()
  })

  it('asks before stopping a chat reply and quits cleanly when the user still wants to', async () => {
    const host = steps({ chatReply: () => reply })
    await expect(confirmQuitInterruptions(host)).resolves.toBe('quit')
    expect(host.confirmChatReply).toHaveBeenCalledWith(reply)
    expect(host.log).toHaveBeenCalledWith('quit.chat-replying', '退出前确认：聊天还在回复')
  })

  it('cancels the quit when the user waits for the reply to finish', async () => {
    const host = steps({ chatReply: () => reply, confirmChatReply: vi.fn(async () => false) })
    await expect(confirmQuitInterruptions(host)).resolves.toBe('cancel')
  })

  it('keeps the install question as it was and stops there when the user keeps installing', async () => {
    const chatReply = vi.fn(() => reply)
    const host = steps({ installTask: () => task, confirmInstall: vi.fn(async () => false), chatReply })
    await expect(confirmQuitInterruptions(host)).resolves.toBe('cancel')
    expect(host.confirmInstall).toHaveBeenCalledWith(task)
    expect(host.log).toHaveBeenCalledWith('quit.install-in-progress', '退出前确认：cli:install:claude')
    expect(chatReply).not.toHaveBeenCalled()
    expect(host.confirmChatReply).not.toHaveBeenCalled()
  })

  it('quits after the install question alone when no reply is streaming', async () => {
    const host = steps({ installTask: () => task })
    await expect(confirmQuitInterruptions(host)).resolves.toBe('quit')
    expect(host.confirmChatReply).not.toHaveBeenCalled()
  })

  it('still asks about the reply after the user agreed to interrupt the install, since that box never mentioned it', async () => {
    const host = steps({ installTask: () => task, chatReply: () => reply, confirmChatReply: vi.fn(async () => false) })
    await expect(confirmQuitInterruptions(host)).resolves.toBe('cancel')
    expect(host.confirmInstall).toHaveBeenCalledOnce()
    expect(host.confirmChatReply).toHaveBeenCalledOnce()
  })

  it('checks for a streaming reply only after the install question, which can take the user minutes to answer', async () => {
    const order: string[] = []
    const host = steps({
      installTask: () => task,
      confirmInstall: async () => { order.push('install-asked'); return true },
      chatReply: () => { order.push('reply-read'); return null },
    })
    await expect(confirmQuitInterruptions(host)).resolves.toBe('quit')
    expect(order).toEqual(['install-asked', 'reply-read'])
  })
})

describe('update ready to install on quit', () => {
  it('does not offer a package below the active minimum, without blocking a rollback', () => {
    const update = updateSnapshot({ currentVersion: '1.0.0', availableVersion: '1.0.2', requiredVersion: '1.0.3' })
    expect(resolveInstallableUpdateOnQuit(update)).toBeNull()
    expect(resolveInstallableUpdateOnQuit({ ...update, requiredVersion: '1.0.2' })?.version).toBe('1.0.2')
    expect(resolveInstallableUpdateOnQuit({ ...update, requiredVersion: null })?.version).toBe('1.0.2')
    expect(resolveInstallableUpdateOnQuit({ ...update, currentVersion: '1.0.3', requiredVersion: '1.0.4', rollback: true })?.rollback).toBe(true)
  })

  it('offers the verified package waiting on disk', () => {
    expect(resolveInstallableUpdateOnQuit(updateSnapshot())).toEqual({ version: '0.2.9', rollback: false })
  })

  it('says when the package waiting on disk is an older version the publisher rolled back to', () => {
    const rollback = updateSnapshot({ currentVersion: '0.2.24', availableVersion: '0.2.23', rollback: true })
    expect(resolveInstallableUpdateOnQuit(rollback)).toEqual({ version: '0.2.23', rollback: true })
  })

  it('stays quiet until the download and its verification are finished', () => {
    const phases = ['disabled', 'idle', 'checking', 'available', 'not-available', 'downloading', 'cancelled', 'error'] as const
    for (const phase of phases) {
      expect(resolveInstallableUpdateOnQuit(updateSnapshot({ phase }))).toBeNull()
    }
  })

  it('stays quiet when the installer already failed on this package', () => {
    const failed = updateSnapshot({ error: { code: 'UPDATE_INSTALL_LAUNCH_TIMEOUT', message: '更新程序未能启动' }, failedStep: 'install' })
    expect(resolveInstallableUpdateOnQuit(failed)).toBeNull()
  })

  it('never offers an install in development, where the updater refuses it anyway', () => {
    expect(resolveInstallableUpdateOnQuit(updateSnapshot({ development: true }))).toBeNull()
  })

  it('still offers the install when the snapshot carries no version to name', () => {
    expect(resolveInstallableUpdateOnQuit(updateSnapshot({ availableVersion: null }))).toEqual({ version: null, rollback: false })
  })
})

describe('rollback install wording', () => {
  it('treats the install as a rollback only while that very version is still the one waiting on disk', () => {
    const rollback = updateSnapshot({ currentVersion: '0.2.24', availableVersion: '0.2.23', rollback: true })
    expect(isRollbackInstall(rollback, '0.2.23')).toBe(true)
    // 等预告、等人停手的那几秒里换成了别的版本，或者下好的那份没了：按平时的说法。
    expect(isRollbackInstall(rollback, '0.2.22')).toBe(false)
    expect(isRollbackInstall({ ...rollback, phase: 'available' }, '0.2.23')).toBe(false)
    expect(isRollbackInstall(null, '0.2.23')).toBe(false)
  })

  it('keeps the usual wording for an ordinary upgrade and for old snapshots without the flag', () => {
    expect(isRollbackInstall(updateSnapshot({ rollback: false }), '0.2.9')).toBe(false)
    expect(isRollbackInstall(updateSnapshot(), '0.2.9')).toBe(false)
  })
})

describe('waiting on the Mac installer at quit', () => {
  function updates() {
    const listeners = new Set<(snapshot: UpdateSnapshot) => void>()
    return {
      listeners,
      subscribe(listener: (snapshot: UpdateSnapshot) => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      emit(snapshot: UpdateSnapshot) {
        for (const listener of [...listeners]) listener(snapshot)
      },
    }
  }

  it('settles once the installer reports it could not install, and stops listening', async () => {
    const source = updates()
    let settled = false
    const waiting = waitForUpdateInstallFailure(source).then(() => { settled = true })
    source.emit(updateSnapshot())
    source.emit(updateSnapshot({ phase: 'downloading' }))
    await Promise.resolve()
    expect(settled).toBe(false)
    source.emit(updateSnapshot({ error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '校验没通过' }, failedStep: 'install' }))
    await waiting
    expect(settled).toBe(true)
    expect(source.listeners.size).toBe(0)
  })

  it('keeps waiting through a failure in another step, which the installer did not report', async () => {
    const source = updates()
    let settled = false
    void waitForUpdateInstallFailure(source).then(() => { settled = true })
    source.emit(updateSnapshot({ phase: 'error', error: { code: 'UPDATE_ERROR', message: '下载失败' }, failedStep: 'download' }))
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(source.listeners.size).toBe(1)
  })

  it('keeps waiting through the launch watchdog, which only means the installer has not quit yet', async () => {
    const source = updates()
    let settled = false
    void waitForUpdateInstallFailure(source).then(() => { settled = true })
    source.emit(updateSnapshot({ error: { code: 'UPDATE_INSTALL_LAUNCH_TIMEOUT', message: '新版本没装上：安装程序没起来。' }, failedStep: 'install' }))
    await Promise.resolve()
    expect(settled).toBe(false)
    // 看门狗之后才到的验签结果照样算数（updater.ts 的 macInstallHandoffRegistered 那条）。
    source.emit(updateSnapshot({ error: { code: 'UPDATE_SIGNATURE_REJECTED', message: '校验没通过' }, failedStep: 'install' }))
    await Promise.resolve()
    expect(settled).toBe(true)
  })

  it('copes with a source that reports its current state while subscribing', async () => {
    const failed = updateSnapshot({ error: { code: 'UPDATE_ERROR', message: '没装上' }, failedStep: 'install' })
    const listeners = new Set<(snapshot: UpdateSnapshot) => void>()
    const source = {
      subscribe(listener: (snapshot: UpdateSnapshot) => void) {
        listeners.add(listener)
        listener(failed)
        return () => { listeners.delete(listener) }
      },
    }
    await waitForUpdateInstallFailure(source)
    expect(listeners.size).toBe(0)
  })
})

describe('waiting on the Windows install handoff at quit', () => {
  function updates(initial: UpdateSnapshot = updateSnapshot()) {
    const listeners = new Set<(snapshot: UpdateSnapshot) => void>()
    return {
      listeners,
      getState: () => initial,
      subscribe(listener: (snapshot: UpdateSnapshot) => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      emit(snapshot: UpdateSnapshot) {
        for (const listener of [...listeners]) listener(snapshot)
      },
    }
  }

  it('settles on a cancelled prompt or a handoff that failed, and stops listening', async () => {
    for (const code of ['UPDATE_INSTALL_CANCELLED', 'UPDATE_HANDOFF_FAILED']) {
      const source = updates()
      let settled = false
      const waiting = waitForWindowsUpdateHandoff(source).then(() => { settled = true })
      source.emit(updateSnapshot())
      await Promise.resolve()
      expect(settled).toBe(false)
      source.emit(updateSnapshot({ error: { code, message: '没装上' }, failedStep: 'install' }))
      await waiting
      expect(source.listeners.size).toBe(0)
    }
  })

  it('settles when the package turned out to have changed, which sends it back to downloading', async () => {
    const source = updates()
    const waiting = waitForWindowsUpdateHandoff(source)
    source.emit(updateSnapshot({ phase: 'error', error: { code: 'UPDATE_PACKAGE_CHANGED', message: '安装包变了' }, failedStep: 'download' }))
    await waiting
    expect(source.listeners.size).toBe(0)
  })

  it('settles at once when install() already failed before anyone listened', async () => {
    const source = updates(updateSnapshot({ phase: 'error', error: { code: 'UPDATE_PACKAGE_PATH_MISSING', message: '找不到安装包' }, failedStep: 'download' }))
    await waitForWindowsUpdateHandoff(source)
    expect(source.listeners.size).toBe(0)
  })

  it('keeps waiting while the check is still running or has passed', async () => {
    const source = updates()
    let settled = false
    void waitForWindowsUpdateHandoff(source).then(() => { settled = true })
    source.emit(updateSnapshot({ phase: 'downloaded', error: null }))
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(source.listeners.size).toBe(1)
  })
})
