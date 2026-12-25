import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createActiveIdentityReader, type ActiveIdentity } from './active-identity'
import {
  buildCanvasProjectFileOpenFailurePrompt,
  createCanvasProjectFileInbox,
  resolveCanvasProjectFileArgument,
  withoutCanvasProjectFileArguments,
} from './canvas-project-file-launch'

describe('canvas project file launch arguments', () => {
  it('takes the absolute path a file manager hands over on each system', () => {
    expect(resolveCanvasProjectFileArgument('C:\\Users\\客户\\Desktop\\样稿.xingcanvas', 'win32')).toBe('C:\\Users\\客户\\Desktop\\样稿.xingcanvas')
    expect(resolveCanvasProjectFileArgument('\\\\nas\\共享\\样稿.XingCanvas', 'win32')).toBe('\\\\nas\\共享\\样稿.XingCanvas')
    expect(resolveCanvasProjectFileArgument('/Users/kehu/Downloads/样稿.xingcanvas', 'darwin')).toBe('/Users/kehu/Downloads/样稿.xingcanvas')
    expect(resolveCanvasProjectFileArgument('/home/kehu/样稿.xingcanvas', 'linux')).toBe('/home/kehu/样稿.xingcanvas')
  })

  it('turns the file: URL a Linux desktop entry with %U may pass into a path', () => {
    expect(resolveCanvasProjectFileArgument('file:///home/kehu/%E6%A0%B7%E7%A8%BF.xingcanvas', 'linux')).toBe('/home/kehu/样稿.xingcanvas')
    expect(resolveCanvasProjectFileArgument('file://localhost/home/kehu/a.xingcanvas', 'linux')).toBe('/home/kehu/a.xingcanvas')
    expect(resolveCanvasProjectFileArgument('file://nas/home/kehu/a.xingcanvas', 'linux')).toBeNull()
    expect(resolveCanvasProjectFileArgument('file:///home/kehu/a.xingcanvas?x=1', 'linux')).toBeNull()
    expect(resolveCanvasProjectFileArgument('file:///home/kehu/a%00.xingcanvas', 'linux')).toBeNull()
    expect(resolveCanvasProjectFileArgument('file:///C:/a.xingcanvas', 'win32')).toBeNull()
    expect(resolveCanvasProjectFileArgument('file:///Users/a.xingcanvas', 'darwin')).toBeNull()
  })

  it.each([
    ['a Chromium switch', '--load-extension=C:\\a.xingcanvas', 'win32'],
    ['a relative path', 'Desktop\\a.xingcanvas', 'win32'],
    ['a drive-relative path', 'C:a.xingcanvas', 'win32'],
    ['a device path', '\\\\?\\C:\\a.xingcanvas', 'win32'],
    ['a device namespace', '\\\\.\\pipe\\a.xingcanvas', 'win32'],
    ['another extension', 'C:\\a.xingcanvas.exe', 'win32'],
    ['a deep link', 'xingmang://invite?code=a.xingcanvas', 'win32'],
    ['a relative POSIX path', 'a.xingcanvas', 'darwin'],
    ['a NUL byte', '/tmp/a\0.xingcanvas', 'linux'],
    ['an overlong argument', `/${'a'.repeat(40_000)}.xingcanvas`, 'linux'],
    ['the app itself', 'C:\\Program Files\\星芒AI管理工具\\星芒AI管理工具.exe', 'win32'],
  ] as const)('ignores %s', (_label, argument, platform) => {
    expect(resolveCanvasProjectFileArgument(argument, platform)).toBeNull()
  })

  it('ignores anything that is not a string', () => {
    expect(resolveCanvasProjectFileArgument(undefined, 'win32')).toBeNull()
    expect(resolveCanvasProjectFileArgument(42, 'linux')).toBeNull()
  })

  it('drops the project file from the arguments a relaunch carries, and nothing else', () => {
    expect(withoutCanvasProjectFileArguments(['--updated', 'C:\\a.xingcanvas', 'xingmang://pay', '--login-launch'], 'win32'))
      .toEqual(['--updated', 'xingmang://pay', '--login-launch'])
    expect(withoutCanvasProjectFileArguments(['.', '/home/a.xingcanvas'], 'linux')).toEqual(['.'])
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fileSession() {
  let userId: number | null = null
  let revision = 0
  const source = {
    getSessionState: () => ({ authenticated: userId !== null, account: userId === null ? null : { userId } }),
    getSessionRevision: () => revision,
  }
  const xm = createActiveIdentityReader({ siteId: 'solov', realmId: 'xm-account', accountOrigin: 'https://xm.invalid' }, source)
  const api = createActiveIdentityReader({ siteId: 'solov-api', realmId: 'api-account', accountOrigin: 'https://api.invalid' }, source)
  let reader = xm
  const deps = {
    capture: vi.fn(() => reader.read()),
    assertCurrent: (identity: ActiveIdentity) => reader.assertCurrent(identity),
    confirm: vi.fn(async (_path: string, _identity: ActiveIdentity, _signal: AbortSignal) => true),
    preview: vi.fn(async (_path: string, _identity: ActiveIdentity, _signal: AbortSignal): Promise<void> => {}),
    onError: vi.fn(),
  }
  return {
    deps,
    login(id: number | null) { userId = id; revision += 1 },
    switchSite() { reader = api },
  }
}

describe('canvas project file inbox (S7)', () => {
  const first = '/tmp/甲.xingcanvas'
  const second = '/tmp/乙.xingcanvas'
  const entries = ['cold start', 'second-instance', 'open-file']
  afterEach(() => { vi.useRealTimers() })

  it.each(entries)('previews two %s files once in arrival order, only on drain', async (entry) => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox(entry === 'open-file' ? 'darwin' : 'win32')
    login(7)
    if (entry !== 'cold start') inbox.connect(deps)
    const files = entry === 'open-file' ? [first, second] : ['C:\\甲.xingcanvas', 'C:\\乙.xingcanvas']
    if (entry === 'open-file') {
      for (const file of files) expect(inbox.accept(file)).toBe(true)
    } else {
      expect(inbox.acceptArguments(['app.exe', files[0], '--updated', files[1], files[0]])).toBe(true)
    }
    if (entry === 'cold start') {
      await inbox.drain()
      inbox.connect(deps)
    }
    expect(inbox.hasPending()).toBe(true)
    expect(deps.preview).not.toHaveBeenCalled()
    expect(deps.confirm).not.toHaveBeenCalled()
    await Promise.all([inbox.drain(), inbox.drain()])
    expect(deps.confirm.mock.calls.map(([file]) => file)).toEqual(entry === 'cold start' ? files : [])
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual(files)
    if (entry !== 'cold start') {
      expect(deps.capture).toHaveBeenCalledTimes(2)
      for (const [index, [, identity]] of deps.preview.mock.calls.entries()) {
        expect(identity).toBe(deps.capture.mock.results[index].value)
      }
    }
    expect(inbox.hasPending()).toBe(false)
  })

  it('never reads an unbound file before its own approval and allows resubmission after cancellation', async () => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    inbox.connect(deps)
    expect(inbox.acceptArguments([first, second])).toBe(true)
    await inbox.drain()
    expect(deps.confirm).not.toHaveBeenCalled()
    expect(deps.preview).not.toHaveBeenCalled()
    login(7)
    const answer = deferred<boolean>()
    const asked = deferred<void>()
    deps.confirm.mockResolvedValueOnce(false).mockImplementationOnce(() => { asked.resolve(); return answer.promise })
    const drain = inbox.drain()
    await asked.promise
    expect(deps.confirm.mock.calls.map(([file]) => file)).toEqual([first, second])
    expect(deps.preview).not.toHaveBeenCalled()
    answer.resolve(true)
    await drain
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual([second])
    expect(deps.preview.mock.calls[0][1]).toBe(deps.confirm.mock.calls[1][1])
    login(null)
    inbox.invalidate()
    expect(inbox.accept(first)).toBe(true)
    login(8)
    await inbox.drain()
    expect(deps.confirm.mock.calls[2][1].userId).toBe('8')
    expect(deps.preview.mock.calls[1][1]).toBe(deps.confirm.mock.calls[2][1])
  })

  const revocations = ['switch user', 'switch site', 'switch back', 'sign out and back']
  it.each(entries.flatMap((entry) => revocations.map((change) => ({ entry, change }))))('revokes both $entry files during a suspended read on $change', async ({ entry, change }) => {
    const { deps, login, switchSite } = fileSession()
    const inbox = createCanvasProjectFileInbox(entry === 'open-file' ? 'darwin' : 'win32')
    if (entry === 'cold start') inbox.acceptArguments(['app.exe', 'C:\\甲.xingcanvas', 'C:\\乙.xingcanvas'])
    login(7)
    inbox.connect(deps)
    const started = deferred<AbortSignal>()
    const read = deferred<void>()
    const displayed: string[] = []
    deps.preview.mockImplementation(async (file, identity, signal) => {
      started.resolve(signal)
      await read.promise
      if (signal.aborted) return
      deps.assertCurrent(identity)
      displayed.push(file)
    })
    if (entry === 'open-file') inbox.accept(first)
    if (entry === 'second-instance') inbox.acceptArguments(['app.exe', 'C:\\甲.xingcanvas'])
    const drain = inbox.drain()
    const signal = await started.promise
    if (entry === 'open-file') inbox.accept(second)
    if (entry === 'second-instance') inbox.acceptArguments(['app.exe', 'C:\\乙.xingcanvas'])
    if (change === 'switch site') switchSite()
    else login(change === 'sign out and back' ? null : 8)
    inbox.invalidate()
    if (change.endsWith('back')) login(7)
    expect(signal.aborted).toBe(true)
    expect(inbox.hasPending()).toBe(false)
    read.resolve()
    await drain
    await inbox.drain()
    expect(deps.confirm).toHaveBeenCalledTimes(entry === 'cold start' ? 1 : 0)
    expect(deps.preview).toHaveBeenCalledTimes(1)
    expect(displayed).toEqual([])
    expect(deps.onError).not.toHaveBeenCalled()
  })

  it('rejects an old bound queue at dequeue even before the switch notification arrives', async () => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    inbox.connect(deps)
    login(7)
    inbox.acceptArguments([first, second])
    login(8)
    login(7)
    await inbox.drain()
    expect(inbox.hasPending()).toBe(false)
    expect(deps.preview).not.toHaveBeenCalled()
    expect(deps.confirm).not.toHaveBeenCalled()
  })

  it('drops the entire unbound batch if the target changes during confirmation', async () => {
    const { deps, login, switchSite } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    inbox.acceptArguments([first, second])
    inbox.connect(deps)
    login(7)
    deps.confirm.mockImplementationOnce(async () => { switchSite(); return true })
    await inbox.drain()
    expect(deps.confirm).toHaveBeenCalledTimes(1)
    expect(deps.confirm.mock.calls[0][2].aborted).toBe(true)
    expect(deps.preview).not.toHaveBeenCalled()
    expect(inbox.hasPending()).toBe(false)
  })

  it('deduplicates interleaved paths and recent double-clicks, without extending the window', async () => {
    let time = 0
    const inbox = createCanvasProjectFileInbox('win32', () => time)
    const { deps, login } = fileSession()
    inbox.connect(deps)
    login(7)
    expect(inbox.acceptArguments(['--updated', 'relative.xingcanvas'])).toBe(false)
    expect(inbox.acceptArguments(['C:\\a.xingcanvas', 'C:\\b.xingcanvas'])).toBe(true)
    expect(inbox.accept('c:/A.XingCanvas')).toBe(false)
    await inbox.drain()
    time = 500
    expect(inbox.accept('C:\\a.xingcanvas')).toBe(false)
    time = 2_000
    expect(inbox.accept('C:\\a.xingcanvas')).toBe(true)
    time += 10_000
    expect(inbox.accept('C:\\a.xingcanvas')).toBe(false)
    await inbox.drain()
    expect(deps.preview).toHaveBeenCalledTimes(3)
    inbox.dispose()
  })

  it('retains the earliest 32 distinct paths, including the suspended one, and frees capacity on success', async () => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    inbox.connect(deps)
    login(7)
    const paths = Array.from({ length: 32 }, (_, index) => '/tmp/' + index + '.xingcanvas')
    const started = deferred<void>()
    const read = deferred<void>()
    deps.preview.mockImplementationOnce(() => { started.resolve(); return read.promise })
    inbox.accept(paths[0])
    const drain = inbox.drain()
    await started.promise
    expect(inbox.acceptArguments(paths)).toBe(true)
    expect(inbox.accept(first)).toBe(false)
    read.resolve()
    await drain
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual(paths)
    expect(inbox.accept(first)).toBe(true)
    await inbox.drain()
    expect(deps.preview).toHaveBeenCalledTimes(33)
  })

  it('expires idle requests ten minutes after their own receipt, even before connection', async () => {
    let time = 0
    const inbox = createCanvasProjectFileInbox('linux', () => time)
    inbox.accept(first)
    time = 1_000
    inbox.accept(second)
    time = 10 * 60_000
    expect(inbox.hasPending()).toBe(true)
    const { deps, login } = fileSession()
    inbox.connect(deps)
    login(7)
    await inbox.drain()
    expect(deps.confirm.mock.calls.map(([file]) => file)).toEqual([second])
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual([second])
    inbox.accept(first)
    time += 10 * 60_000
    expect(inbox.hasPending()).toBe(false)
    inbox.dispose()
  })

  it.each(['confirmation', 'read'])('expires only the outstanding %s and continues without waiting for its late answer', async (stage) => {
    vi.useFakeTimers()
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    const started = deferred<AbortSignal>()
    const read = deferred<void>()
    inbox.connect(deps)
    if (stage === 'read') login(7)
    inbox.accept(first)
    if (stage === 'confirmation') {
      login(7)
      deps.confirm.mockImplementationOnce(async (_file, _identity, signal) => {
        started.resolve(signal)
        await read.promise
        return true
      })
    } else {
      deps.preview.mockImplementationOnce((_file, _identity, signal) => { started.resolve(signal); return read.promise })
    }
    const drain = inbox.drain()
    const signal = await started.promise
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
    expect(signal.aborted).toBe(false)
    const nextRead = deferred<void>()
    deps.preview.mockImplementationOnce(() => nextRead.promise)
    expect(inbox.accept(second)).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    expect(inbox.hasPending()).toBe(true)
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual(stage === 'read' ? [first, second] : [second])
    const nextSignal = deps.preview.mock.calls.at(-1)![2]
    expect(nextSignal.aborted).toBe(false)
    read.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(inbox.drain()).toBe(drain)
    expect(nextSignal.aborted).toBe(false)
    nextRead.resolve()
    await drain
    expect(inbox.hasPending()).toBe(false)
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual(stage === 'read' ? [first, second] : [second])
    expect(deps.onError).not.toHaveBeenCalled()
    expect(inbox.accept(second)).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('checks each deadline again when approval arrives before the expiry timer runs', async () => {
    let time = 0
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux', () => time)
    inbox.acceptArguments([first, '/tmp/same-deadline.xingcanvas'])
    time = 1_000
    inbox.accept(second)
    inbox.connect(deps)
    login(7)
    deps.confirm.mockImplementationOnce(async () => { time = 10 * 60_000; return true })
    await inbox.drain()
    expect(deps.confirm.mock.calls.map(([file]) => file)).toEqual([first, second])
    expect(deps.confirm.mock.calls[0][2].aborted).toBe(true)
    expect(deps.confirm.mock.calls[1][1]).toBe(deps.confirm.mock.calls[0][1])
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual([second])
    inbox.dispose()
  })

  it('does not rebind unexpired requests if the account changes while the first is expiring', async () => {
    vi.useFakeTimers()
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    inbox.accept(first)
    await vi.advanceTimersByTimeAsync(1_000)
    inbox.accept(second)
    inbox.connect(deps)
    login(7)
    const answer = deferred<boolean>()
    deps.confirm.mockImplementationOnce(() => answer.promise)
    const drain = inbox.drain()
    await vi.advanceTimersByTimeAsync(0)
    login(8)
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000)
    await drain
    answer.resolve(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(inbox.hasPending()).toBe(false)
    expect(deps.confirm).toHaveBeenCalledOnce()
    expect(deps.preview).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('revokes old approvals on quit preparation and accepts fresh files only after an aborted quit', async () => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('darwin')
    const asked = deferred<AbortSignal>()
    const answer = deferred<boolean>()
    deps.confirm.mockImplementationOnce((_file, _identity, signal) => { asked.resolve(signal); return answer.promise })
    inbox.acceptArguments([first, second])
    inbox.connect(deps)
    login(7)
    const drain = inbox.drain()
    const signal = await asked.promise
    inbox.suspendForQuit()
    expect(signal.aborted).toBe(true)
    expect(inbox.accept(first)).toBe(false)
    expect(inbox.hasPending()).toBe(false)
    await drain
    inbox.resumeAfterAbortedQuit()
    inbox.resumeAfterAbortedQuit()
    await inbox.drain()
    expect(deps.preview).not.toHaveBeenCalled()
    expect(inbox.accept(first)).toBe(true)
    answer.resolve(true)
    await inbox.drain()
    expect(deps.preview.mock.calls.map(([file]) => file)).toEqual([first])
    expect(deps.onError).not.toHaveBeenCalled()
    inbox.suspendForQuit()
    inbox.dispose()
    inbox.resumeAfterAbortedQuit()
    inbox.connect(deps)
    expect(inbox.accept(second)).toBe(false)
  })

  it('does not admit a file when aborting the expired read synchronously starts shutdown', async () => {
    let time = 0
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux', () => time)
    const started = deferred<void>()
    const read = deferred<void>()
    deps.preview.mockImplementationOnce((_file, _identity, signal) => {
      signal.addEventListener('abort', () => inbox.dispose(), { once: true })
      started.resolve()
      return read.promise
    })
    inbox.connect(deps)
    login(7)
    inbox.accept(first)
    const drain = inbox.drain()
    await started.promise
    time = 10 * 60_000
    expect(inbox.accept(second)).toBe(false)
    expect(inbox.hasPending()).toBe(false)
    read.resolve()
    await drain
    expect(deps.preview).toHaveBeenCalledOnce()
  })

  it('keeps a new drain intact when a cancelled OS dialog resolves late with approval', async () => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    const asked = deferred<void>()
    const answer = deferred<boolean>()
    const started = deferred<void>()
    const read = deferred<void>()
    deps.confirm.mockImplementationOnce(() => { asked.resolve(); return answer.promise })
    deps.preview.mockImplementationOnce(() => { started.resolve(); return read.promise })
    inbox.accept(first)
    inbox.connect(deps)
    login(7)
    const stale = inbox.drain()
    await asked.promise
    inbox.invalidate()
    await stale
    login(8)
    expect(inbox.acceptArguments([first, second])).toBe(true)
    const fresh = inbox.drain()
    await started.promise
    answer.resolve(true)
    await answer.promise
    expect(inbox.drain()).toBe(fresh)
    read.resolve()
    await fresh
    expect(deps.preview.mock.calls.map(([file, identity]) => [file, identity.userId])).toEqual([[first, '8'], [second, '8']])
    expect(deps.onError).not.toHaveBeenCalled()
  })

  it('reports a current read failure once, then continues, but suppresses stale errors after disposal', async () => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    inbox.connect(deps)
    login(7)
    const failure = new Error('无法读取文件')
    deps.preview.mockRejectedValueOnce(failure).mockImplementationOnce(async () => {
      inbox.dispose()
      throw new Error('已取消')
    })
    inbox.acceptArguments([first, second])
    await inbox.drain()
    expect(deps.preview).toHaveBeenCalledTimes(2)
    expect(deps.onError.mock.calls).toEqual([[failure]])
    inbox.connect(deps)
    expect(inbox.accept(first)).toBe(false)
    expect(inbox.hasPending()).toBe(false)
  })

  it('never treats a broken identity source as an unbound file', async () => {
    const { deps, login } = fileSession()
    const inbox = createCanvasProjectFileInbox('linux')
    inbox.connect(deps)
    deps.capture.mockImplementationOnce(() => { throw new Error('账号刚刚切换') })
    expect(inbox.accept(first)).toBe(false)
    login(7)
    await inbox.drain()
    expect(deps.onError).toHaveBeenCalledTimes(1)
    expect(deps.confirm).not.toHaveBeenCalled()
    expect(deps.preview).not.toHaveBeenCalled()
  })

  it('only reads independently approved files in order with random inputs', async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 32 }), async (answers) => {
      const { deps, login } = fileSession()
      const inbox = createCanvasProjectFileInbox('linux')
      const files = answers.map((_, index) => '/tmp/' + index + '.xingcanvas')
      for (const answer of answers) deps.confirm.mockResolvedValueOnce(answer)
      inbox.acceptArguments([...files, ...files])
      inbox.connect(deps)
      login(7)
      await inbox.drain()
      expect(deps.preview.mock.calls.map(([file]) => file)).toEqual(files.filter((_, i) => answers[i]))
      inbox.dispose()
    }))
  })
})

describe('canvas project file open failure prompt', () => {
  it('passes on the plain Chinese reason the checks give', () => {
    expect(buildCanvasProjectFileOpenFailurePrompt(new Error('画布项目版本不受支持'))).toEqual({
      title: '无法打开画布项目',
      message: '无法打开该画布项目文件。',
      detail: '画布项目版本不受支持',
      buttons: ['知道了'],
    })
  })

  it('keeps a raw system error, with its English code and full path, out of the box', () => {
    const missing = Object.assign(new Error("ENOENT: no such file or directory, lstat 'C:\\Users\\客户\\a.xingcanvas'"), { code: 'ENOENT' })
    const prompt = buildCanvasProjectFileOpenFailurePrompt(missing)
    expect(prompt.detail).toBe('无法读取该文件，文件可能已被移动或删除，或星芒没有读取权限。')
    expect(JSON.stringify(prompt)).not.toContain('ENOENT')
    expect(buildCanvasProjectFileOpenFailurePrompt('boom').detail).toBe(prompt.detail)
  })
})
