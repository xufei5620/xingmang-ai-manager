import { describe, expect, it, vi } from 'vitest'
import { extensionCommandQueueKey, InstallationQueue, resolveInstallationQueueClaims, type InstallationQueueClaims } from './installation-queue'

describe('InstallationQueue', () => {
  it('serializes different writes and deduplicates the same write', async () => {
    const queue = new InstallationQueue()
    const events: string[] = []
    let release!: () => void
    const first = queue.enqueue('cli:codex', async () => {
      events.push('start-codex')
      await new Promise<void>((resolve) => { release = resolve })
      events.push('finish-codex')
      return 'codex'
    })
    const duplicate = queue.enqueue('cli:codex', async () => {
      events.push('duplicate-should-not-run')
      return 'duplicate'
    })
    const second = queue.enqueue('cli:claude', async () => {
      events.push('run-claude')
      return 'claude'
    })

    expect(duplicate).toBe(first)
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:codex'], pendingKeys: ['cli:claude'] })
    release()
    await expect(first).resolves.toBe('codex')
    await expect(second).resolves.toBe('claude')
    expect(events).toEqual(['start-codex', 'finish-codex', 'run-claude'])
    expect(queue.snapshot()).toEqual({ activeKeys: [], pendingKeys: [] })
  })

  it('releases the lock after a failed job', async () => {
    const queue = new InstallationQueue()
    await expect(queue.enqueue('node', async () => {
      throw new Error('first failed')
    })).rejects.toThrow('first failed')
    await expect(queue.enqueue('npm', async () => 'next')).resolves.toBe('next')
    expect(queue.busy).toBe(false)
  })


  it('moves its revision whenever an entry starts or finishes, including a failed one', async () => {
    const queue = new InstallationQueue()
    const idle = queue.revision
    let release!: () => void
    const running = queue.enqueue('cli:codex', () => new Promise<void>((resolve) => { release = resolve }))
    await Promise.resolve()
    const started = queue.revision
    expect(started).toBeGreaterThan(idle)
    release()
    await running
    expect(queue.revision).toBeGreaterThan(started)
    const beforeFailure = queue.revision
    await expect(queue.enqueue('cli:claude', async () => { throw new Error('install failed') })).rejects.toThrow('install failed')
    expect(queue.revision).toBe(beforeFailure + 2)
  })
  it('notifies listeners when entries start and finish without an idle gap between queued entries', async () => {
    const queue = new InstallationQueue()
    const seen: string[][] = []
    const stop = queue.onChange((snapshot) => {
      seen.push(snapshot.activeKeys)
      throw new Error('listener failure must not break the queue')
    })
    const first = queue.enqueue('runtime:node', async () => 'node')
    const second = queue.enqueue('cli:install:claude', async () => 'claude')
    await expect(first).resolves.toBe('node')
    await expect(second).resolves.toBe('claude')
    expect(seen).toEqual([['runtime:node'], ['cli:install:claude'], []])
    stop()
    await queue.enqueue('runtime:python', async () => undefined)
    expect(seen).toHaveLength(3)
  })

  it('drops an entry whose signal aborts while it waits, without running it or waiting for the one ahead', async () => {
    const queue = new InstallationQueue()
    const events: string[] = []
    let release!: () => void
    const ahead = queue.enqueue('runtime:node', () => new Promise<void>((resolve) => { release = resolve }))
    const controller = new AbortController()
    const waiting = queue.enqueue('external-client:install:claudeDesktop', async () => {
      events.push('cancelled-entry-ran')
    }, { signal: controller.signal })
    const behind = queue.enqueue('cli:install:codex', async () => { events.push('codex') })
    const settled = waiting.then(() => 'resolved', (reason: unknown) => reason)
    const revision = queue.revision
    const reason = new Error('安装已取消')

    controller.abort(reason)
    await new Promise<void>((resolve) => setImmediate(resolve))

    // 前面那项还在跑：出队的这一项不等它，拒绝的就是信号带来的那个 reason。
    expect(await Promise.race([settled, Promise.resolve('still waiting for the entry ahead')])).toBe(reason)
    expect(queue.snapshot()).toEqual({ activeKeys: ['runtime:node'], pendingKeys: ['cli:install:codex'] })
    // 它没开始过，机器上什么都没变。
    expect(queue.revision).toBe(revision)
    // 同一个 key 能重新排进去，不会拿到出队那一项的结果。
    const again = queue.enqueue('external-client:install:claudeDesktop', async () => { events.push('claude-desktop') })
    expect(again).not.toBe(waiting)
    release()
    await Promise.all([ahead, behind, again])
    expect(events).toEqual(['codex', 'claude-desktop'])
  })

  it('leaves an entry that has started to its own task when its signal aborts', async () => {
    const queue = new InstallationQueue()
    const controller = new AbortController()
    let finish!: () => void
    const running = queue.enqueue('cli:install:claude', () => new Promise<string>((resolve) => {
      finish = () => resolve('finished')
    }), { signal: controller.signal })
    const next = queue.enqueue('cli:install:codex', async () => 'codex')

    controller.abort(new Error('安装已取消'))
    await new Promise<void>((resolve) => setImmediate(resolve))

    // 轮到它以后停不停由任务自己决定：队列不替它拒绝，也不放后面的插队。
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:claude'], pendingKeys: ['cli:install:codex'] })
    finish()
    await expect(running).resolves.toBe('finished')
    await expect(next).resolves.toBe('codex')
  })

  it('turns away an entry whose signal was aborted before it was queued', async () => {
    const queue = new InstallationQueue()
    const controller = new AbortController()
    const reason = new Error('安装已取消')
    controller.abort(reason)
    let ran = false

    await expect(queue.enqueue('cli:install:claude', async () => { ran = true }, { signal: controller.signal })).rejects.toBe(reason)
    expect(ran).toBe(false)
    expect(queue.busy).toBe(false)
  })
})

function lanes() {
  return new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
}

function gate() {
  let release!: () => void
  const opened = new Promise<void>((resolve) => { release = resolve })
  return { opened, release }
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

describe('InstallationQueue lanes', () => {
  it('opens and installs other tools while Codex Desktop is still downloading, and queues only what shares the system installer', async () => {
    // yoyo 2026-12-04：Codex 桌面端下到 79% 时，别的工具「打开」「安装」都在干等它。
    const queue = lanes()
    const events: string[] = []
    const desktop = gate()
    const codexDesktop = queue.enqueue('desktop:codex:install', async () => {
      events.push('codex-desktop:start')
      await desktop.opened
      events.push('codex-desktop:done')
    })
    const openClaude = queue.enqueue('cli:launch:claude:new:/work', async () => { events.push('open-claude') })
    const installAgy = queue.enqueue('antigravity:install:cli', async () => { events.push('install-antigravity-cli') })
    const installGrok = queue.enqueue('cli:install:grok', async () => { events.push('install-grok') })
    const installClaudeDesktop = queue.enqueue('external-client:install:claudeDesktop', async () => { events.push('install-claude-desktop') })

    await Promise.all([openClaude, installAgy, installGrok])
    expect(events).toEqual(['codex-desktop:start', 'open-claude', 'install-antigravity-cli', 'install-grok'])
    // Claude Desktop 也要交给系统安装程序：自动排在 Codex 桌面端后面，不用客户等完再点。
    expect(queue.snapshot()).toEqual({ activeKeys: ['desktop:codex:install'], pendingKeys: ['external-client:install:claudeDesktop'] })

    desktop.release()
    await Promise.all([codexDesktop, installClaudeDesktop])
    expect(events.slice(4)).toEqual(['codex-desktop:done', 'install-claude-desktop'])
    expect(queue.busy).toBe(false)
  })

  it('keeps one tool in order: its launch waits for its own install, other tools do not', async () => {
    const queue = lanes()
    const events: string[] = []
    const install = gate()
    const installing = queue.enqueue('cli:install:codex', async () => { await install.opened; events.push('codex-installed') })
    const openCodex = queue.enqueue('cli:launch:codex:new:/work', async () => { events.push('open-codex') })
    const openClaude = queue.enqueue('cli:launch:claude:new:/work', async () => { events.push('open-claude') })

    await openClaude
    expect(events).toEqual(['open-claude'])
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:codex'], pendingKeys: ['cli:launch:codex:new:/work'] })
    install.release()
    await Promise.all([installing, openCodex])
    expect(events).toEqual(['open-claude', 'codex-installed', 'open-codex'])
  })

  it('installs command-line tools one after another, since they share the npm directory and may swap Node.js', async () => {
    const queue = lanes()
    const events: string[] = []
    const claude = gate()
    const first = queue.enqueue('cli:install:claude', async () => { await claude.opened; events.push('claude') })
    const second = queue.enqueue('cli:install:codex', async () => { events.push('codex') })
    const remote = queue.enqueue('cli:launch:codex:remote', async () => { events.push('remote-codex') })
    const openGrok = queue.enqueue('cli:launch:grok:new:/work', async () => { events.push('open-grok') })

    await openGrok
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:claude'], pendingKeys: ['cli:install:codex', 'cli:launch:codex:remote'] })
    claude.release()
    await Promise.all([first, second, remote])
    expect(events).toEqual(['open-grok', 'claude', 'codex', 'remote-codex'])
  })

  it('holds every command-line launch while Node.js, Git or Python installs, but not the desktop apps', async () => {
    const queue = lanes()
    const events: string[] = []
    const node = gate()
    const runtime = queue.enqueue('runtime:node', async () => { await node.opened; events.push('node') })
    const openClaude = queue.enqueue('cli:launch:claude:new:/work', async () => { events.push('open-claude') })
    const openAgy = queue.enqueue('cli:launch:antigravity:/work', async () => { events.push('open-antigravity-cli') })
    const openDesktop = queue.enqueue('desktop:codex:launch:open:zh-CN', async () => { events.push('open-codex-desktop') })
    const openAgyDesktop = queue.enqueue('antigravity:launch:desktop', async () => { events.push('open-antigravity-desktop') })

    await Promise.all([openDesktop, openAgyDesktop])
    expect(events).toEqual(['open-codex-desktop', 'open-antigravity-desktop'])
    node.release()
    await Promise.all([runtime, openClaude, openAgy])
    expect(events.slice(2)).toEqual(['node', 'open-claude', 'open-antigravity-cli'])
  })

  it('runs a plugin-page command only when its own tool is not being installed, removed or cleaned up', async () => {
    // C4-41：首页正在更新 Claude Code 时，插件页的 `claude …` 不能同时跑，也不能从换了一半的目录起。
    for (const action of ['install', 'uninstall', 'clean-leftovers']) {
      const queue = lanes()
      const events: string[] = []
      const change = gate()
      const changing = queue.enqueue(`cli:${action}:claude`, async () => { await change.opened; events.push(`claude-${action}`) })
      const claudeCommand = queue.enqueue(extensionCommandQueueKey('claude', 1), async () => { events.push('claude-plugins') })
      const codexCommand = queue.enqueue(extensionCommandQueueKey('codex', 2), async () => { events.push('codex-plugins') })
      const openClaude = queue.enqueue('cli:launch:claude:new:/work', async () => { events.push('open-claude') })

      await codexCommand
      expect(events).toEqual(['codex-plugins'])
      expect(queue.snapshot()).toEqual({
        activeKeys: [`cli:${action}:claude`],
        pendingKeys: ['extension:claude:1', 'cli:launch:claude:new:/work'],
      })
      change.release()
      await Promise.all([changing, claudeCommand, openClaude])
      expect(events).toEqual(['codex-plugins', `claude-${action}`, 'claude-plugins', 'open-claude'])
    }
  })

  it('makes a later install of the tool wait for a plugin-page command already running, and later commands wait behind that install', async () => {
    const queue = lanes()
    const events: string[] = []
    const command = gate()
    const listing = queue.enqueue(extensionCommandQueueKey('claude', 1), async () => { await command.opened; events.push('claude-plugins') })
    const update = queue.enqueue('cli:install:claude', async () => { events.push('claude-updated') })
    // 排在更新后面的那条照先后等，更新不会被一串插件页的命令饿着。
    const nextListing = queue.enqueue(extensionCommandQueueKey('claude', 2), async () => { events.push('claude-plugins-again') })

    await settle()
    expect(queue.snapshot()).toEqual({ activeKeys: ['extension:claude:1'], pendingKeys: ['cli:install:claude', 'extension:claude:2'] })
    command.release()
    await Promise.all([listing, update, nextListing])
    expect(events).toEqual(['claude-plugins', 'claude-updated', 'claude-plugins-again'])
  })

  it('lets plugin-page commands run together and beside launches, installs of other tools and desktop installs, but not a runtime install', async () => {
    const queue = lanes()
    const events: string[] = []
    const first = gate()
    const listing = queue.enqueue(extensionCommandQueueKey('claude', 1), async () => { await first.opened; events.push('claude-list') })
    const health = queue.enqueue(extensionCommandQueueKey('claude', 2), async () => { events.push('claude-health') })
    const openClaude = queue.enqueue('cli:launch:claude:new:/work', async () => { events.push('open-claude') })
    const installCodex = queue.enqueue('cli:install:codex', async () => { events.push('install-codex') })
    const installDesktop = queue.enqueue('desktop:codex:install', async () => { events.push('install-codex-desktop') })

    await Promise.all([health, openClaude, installCodex, installDesktop])
    expect(events).toEqual(['claude-health', 'open-claude', 'install-codex', 'install-codex-desktop'])

    // Node.js、Git、Python 换着的时候命令跑不起来：等正在跑的那条做完再装，之后的命令等它装完。
    const node = queue.enqueue('runtime:node', async () => { events.push('node') })
    const grokCommand = queue.enqueue(extensionCommandQueueKey('grok', 3), async () => { events.push('grok-plugins') })
    await settle()
    expect(queue.snapshot()).toEqual({ activeKeys: ['extension:claude:1'], pendingKeys: ['runtime:node', 'extension:grok:3'] })
    first.release()
    await Promise.all([listing, node, grokCommand])
    expect(events.slice(4)).toEqual(['claude-list', 'node', 'grok-plugins'])
  })

  it('does not let a later shared entry jump ahead of an earlier exclusive one', async () => {
    const queue = lanes()
    const events: string[] = []
    const launch = gate()
    const openClaude = queue.enqueue('cli:launch:claude:new:/work', async () => { await launch.opened; events.push('open-claude') })
    const runtime = queue.enqueue('runtime:git', async () => { events.push('git') })
    // 不跟正在打开的 Claude Code 冲突，但跟排在前面的 Git 冲突：照先后等 Git 装完，Git 才不会被一串「打开」饿着。
    const openCodex = queue.enqueue('cli:launch:codex:new:/work', async () => { events.push('open-codex') })

    await settle()
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:launch:claude:new:/work'], pendingKeys: ['runtime:git', 'cli:launch:codex:new:/work'] })
    launch.release()
    await Promise.all([openClaude, runtime, openCodex])
    expect(events).toEqual(['open-claude', 'git', 'open-codex'])
  })

  it('lets later entries pass a queued leftover cleanup, which runs once no install is using the download folders', async () => {
    const queue = lanes()
    const events: string[] = []
    const desktop = gate()
    const cleanup = gate()
    const codexDesktop = queue.enqueue('desktop:codex:install', async () => { await desktop.opened; events.push('codex-desktop') })
    const sweep = queue.enqueue('maintenance:install-leftovers', async () => { events.push('sweep:start'); await cleanup.opened; events.push('sweep:done') })
    const installClaude = queue.enqueue('cli:install:claude', async () => { events.push('claude') })
    const openCodex = queue.enqueue('cli:launch:codex:new:/work', async () => { events.push('open-codex') })

    await Promise.all([installClaude, openCodex])
    expect(events).toEqual(['claude', 'open-codex'])
    desktop.release()
    await vi.waitFor(() => expect(events).toContain('sweep:start'))
    // 清理在删东西时新点的安装等它删完；打开不碰下载目录，照常。
    const installCodex = queue.enqueue('cli:install:codex', async () => { events.push('codex') })
    const openGrok = queue.enqueue('cli:launch:grok:new:/work', async () => { events.push('open-grok') })
    await openGrok
    expect(events).toEqual(['claude', 'open-codex', 'codex-desktop', 'sweep:start', 'open-grok'])
    cleanup.release()
    await Promise.all([codexDesktop, sweep, installCodex])
    expect(events.slice(5)).toEqual(['sweep:done', 'codex'])
  })

  it('starts what an entry was holding up as soon as that entry is cancelled while queued', async () => {
    const queue = lanes()
    const claude = gate()
    const events: string[] = []
    const controller = new AbortController()
    const installing = queue.enqueue('cli:install:claude', async () => { await claude.opened })
    const queuedInstall = queue.enqueue('cli:install:codex', async () => { events.push('codex-installed') }, { signal: controller.signal })
    const openCodex = queue.enqueue('cli:launch:codex:new:/work', async () => { events.push('open-codex') })
    const settled = queuedInstall.catch((reason: unknown) => reason)
    await settle()
    expect(events).toEqual([])

    controller.abort(new Error('安装已取消'))
    await openCodex
    expect(events).toEqual(['open-codex'])
    await expect(settled).resolves.toEqual(new Error('安装已取消'))
    claude.release()
    await installing
  })

  it('reports every running entry in its snapshot and to listeners', async () => {
    const queue = lanes()
    const seen: string[][] = []
    queue.onChange((snapshot) => { seen.push(snapshot.activeKeys) })
    const desktop = gate()
    const launch = gate()
    const first = queue.enqueue('desktop:codex:install', () => desktop.opened)
    const second = queue.enqueue('cli:launch:claude:new:/work', () => launch.opened)
    expect(queue.snapshot()).toEqual({ activeKeys: ['desktop:codex:install', 'cli:launch:claude:new:/work'], pendingKeys: [] })
    launch.release()
    await second
    desktop.release()
    await first
    expect(seen).toEqual([['desktop:codex:install'], ['desktop:codex:install', 'cli:launch:claude:new:/work'], ['desktop:codex:install'], []])
  })

  it('serializes an unregistered key against everything, the way the queue always worked', async () => {
    const queue = lanes()
    const events: string[] = []
    const unknown = gate()
    const first = queue.enqueue('something:new', async () => { await unknown.opened; events.push('new') })
    const openClaude = queue.enqueue('cli:launch:claude:new:/work', async () => { events.push('open-claude') })
    await settle()
    expect(events).toEqual([])
    unknown.release()
    await Promise.all([first, openClaude])
    expect(events).toEqual(['new', 'open-claude'])
  })
})

describe('InstallationQueue wait notice', () => {
  it('tells only the entry that has to wait, before enqueue returns, and again right before it starts', async () => {
    // yoyo 2026-12-04：排着队的那张卡照旧写「正在安装」，看不出是在等。
    const queue = lanes()
    const events: string[] = []
    const desktop = gate()
    const notice = (name: string) => ({
      waiting: () => { events.push(`${name}:waiting`) },
      started: () => { events.push(`${name}:started`) },
    })
    const codexDesktop = queue.enqueue('desktop:codex:install', async () => {
      events.push('codex-desktop:run')
      await desktop.opened
    }, { waitNotice: notice('codex-desktop') })
    const claudeDesktop = queue.enqueue('external-client:install:claudeDesktop', async () => {
      events.push('claude-desktop:run')
    }, { waitNotice: notice('claude-desktop') })
    // 跟谁都不冲突的那一项马上开始，不说排队。
    const grok = queue.enqueue('cli:install:grok', async () => { events.push('grok:run') }, { waitNotice: notice('grok') })
    // waiting 在 enqueue 返回之前就调了，卡片不会先闪一下「正在安装」。
    expect(events).toEqual(['codex-desktop:run', 'claude-desktop:waiting', 'grok:run'])

    await grok
    desktop.release()
    await Promise.all([codexDesktop, claudeDesktop])
    expect(events).toEqual(['codex-desktop:run', 'claude-desktop:waiting', 'grok:run', 'claude-desktop:started', 'claude-desktop:run'])
  })

  it('does not tell a repeated click, which shares the entry already queued', async () => {
    const queue = lanes()
    const held = gate()
    const waiting = vi.fn()
    const first = queue.enqueue('runtime:node', () => held.opened)
    const queued = queue.enqueue('cli:install:claude', async () => undefined, { waitNotice: { waiting } })
    const again = queue.enqueue('cli:install:claude', async () => undefined, { waitNotice: { waiting } })
    expect(again).toBe(queued)
    expect(waiting).toHaveBeenCalledTimes(1)
    held.release()
    await Promise.all([first, queued])
  })

  it('never says started for an entry cancelled while it waits', async () => {
    const queue = lanes()
    const held = gate()
    const started = vi.fn()
    const controller = new AbortController()
    const first = queue.enqueue('runtime:node', () => held.opened)
    const queued = queue.enqueue('cli:install:codex', async () => undefined, {
      signal: controller.signal,
      waitNotice: { waiting: () => undefined, started },
    })
    controller.abort(new Error('cancelled'))
    await expect(queued).rejects.toThrow('cancelled')
    held.release()
    await first
    expect(started).not.toHaveBeenCalled()
  })

  it('keeps installing when the card cannot be told', async () => {
    const queue = lanes()
    const held = gate()
    const first = queue.enqueue('runtime:node', () => held.opened)
    const queued = queue.enqueue('cli:install:codex', async () => 'installed', {
      waitNotice: {
        waiting: () => { throw new Error('window closed') },
        started: () => { throw new Error('window closed') },
      },
    })
    held.release()
    await first
    await expect(queued).resolves.toBe('installed')
    expect(queue.busy).toBe(false)
  })
})

describe('resolveInstallationQueueClaims', () => {
  function shape(claims: InstallationQueueClaims): string[] {
    return claims.claims.map((claim) => `${claim.mode === 'exclusive' ? 'X' : 'S'}:${claim.resource}`).sort()
  }

  it('gives every task family the resources it really shares', () => {
    expect(shape(resolveInstallationQueueClaims('runtime:node'))).toEqual(['S:downloads', 'X:npm', 'X:runtime', 'X:setup'])
    expect(shape(resolveInstallationQueueClaims('runtime:python'))).toEqual(['S:downloads', 'X:npm', 'X:runtime', 'X:setup'])
    expect(shape(resolveInstallationQueueClaims('runtime:git'))).toEqual(['S:downloads', 'X:npm', 'X:runtime', 'X:setup'])
    for (const action of ['install', 'uninstall', 'clean-leftovers']) {
      expect(shape(resolveInstallationQueueClaims(`cli:${action}:claude`))).toEqual(['S:downloads', 'S:runtime', 'X:npm', 'X:program:claude', 'X:tool:claude'])
    }
    expect(shape(resolveInstallationQueueClaims(extensionCommandQueueKey('claude', 7)))).toEqual(['S:program:claude', 'S:runtime'])
    expect(shape(resolveInstallationQueueClaims(extensionCommandQueueKey('codex', 12)))).toEqual(['S:program:codex', 'S:runtime'])
    expect(shape(resolveInstallationQueueClaims('cli:launch:codex:resumeLast=abc:/work/a:b'))).toEqual(['S:runtime', 'X:tool:codex'])
    expect(shape(resolveInstallationQueueClaims('cli:launch:codex:remote'))).toEqual(['S:runtime', 'X:tool:codex'])
    expect(shape(resolveInstallationQueueClaims('cli:launch:antigravity:c:\\work'))).toEqual(['S:runtime', 'X:tool:antigravity'])
    for (const action of ['install', 'uninstall', 'reset']) {
      expect(shape(resolveInstallationQueueClaims(`desktop:codex:${action}`))).toEqual(['S:downloads', 'X:setup', 'X:tool:codexDesktop'])
    }
    expect(shape(resolveInstallationQueueClaims('desktop:codex:launch:restart:default'))).toEqual(['X:tool:codexDesktop'])
    expect(shape(resolveInstallationQueueClaims('desktop:deepseek:launch'))).toEqual(['X:tool:deepseekDesktop'])
    for (const action of ['install', 'uninstall']) {
      expect(shape(resolveInstallationQueueClaims(`desktop:deepseek:${action}`))).toEqual(['S:downloads', 'X:setup', 'X:tool:deepseekDesktop'])
    }
    expect(shape(resolveInstallationQueueClaims('external-client:install:opencode'))).toEqual(['S:downloads', 'X:setup', 'X:tool:opencode'])
    expect(shape(resolveInstallationQueueClaims('antigravity:install:cli'))).toEqual(['S:downloads', 'X:tool:antigravity'])
    expect(shape(resolveInstallationQueueClaims('antigravity:install:desktop'))).toEqual(['S:downloads', 'X:setup', 'X:tool:antigravityDesktop'])
    expect(shape(resolveInstallationQueueClaims('antigravity:launch:desktop'))).toEqual(['X:tool:antigravityDesktop'])
    for (const key of ['maintenance:install-leftovers', 'maintenance:install-leftovers-manual']) {
      expect(resolveInstallationQueueClaims(key)).toEqual({ claims: [{ resource: 'downloads', mode: 'exclusive' }], background: true })
    }
  })

  it('falls back to conflicting with everything for keys it does not know', () => {
    for (const key of ['something:new', 'cli:install:', 'cli:install:claude:extra', 'external-client:install:', 'antigravity:install:', 'antigravity:install:other', 'desktop:codex:repair', 'extension:claude', 'extension::1', 'extension:claude:x', 'extension:claude:1:extra']) {
      expect(resolveInstallationQueueClaims(key)).toEqual({ claims: [{ resource: '*', mode: 'exclusive' }] })
    }
  })
})
