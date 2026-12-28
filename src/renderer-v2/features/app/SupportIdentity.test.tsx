import { describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as redaction from '../../../../electron/redaction-patterns'
import { renderToStaticMarkup } from 'react-dom/server'
import { SupportIdentity, buildLastFailureLine, buildSupportBundle, buildSupportIdentityLine, copySupportText, linuxSystemDetail } from './SupportIdentity'

describe('SupportIdentity', () => {
  it('checks the entire support copy under the report rules before writing to the clipboard', async () => {
    const writeText = vi.fn()
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const input = { signedIn: false, account: null, os: 'win' as const, version: '1.0.0' }
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 250 }), async (n) => {
        const raw = '192.168.10.' + n
        await expect(copySupportText('打开失败 ' + raw)).rejects.toThrow('隐私')
        const message = buildSupportBundle(input, { message: '打开失败 ' + raw, at: new Date() })
        expect(message).not.toContain(raw)
        expect(message).toContain('打开失败')
      }))
      for (const raw of ['/mnt/fixture/file.txt', 'app://callback?code=fixture', btoa('fixture-only-encoded-message')]) {
        await expect(copySupportText('失败 ' + raw)).rejects.toThrow('隐私')
      }
      expect(writeText).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('requires an affirmative main-process check in the application before copying the same text', async () => {
    const copyFeedbackReport = vi.fn()
    const writeText = vi.fn()
    vi.stubGlobal('window', { xingmang: { copyFeedbackReport } })
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const text = '安装失败，磁盘已满'
      copyFeedbackReport.mockRejectedValueOnce(new Error('fixture')).mockResolvedValueOnce({ entries: 0 })
      await expect(copySupportText(text)).rejects.toThrow('隐私')
      await expect(copySupportText(text)).rejects.toThrow('隐私')
      copyFeedbackReport.mockImplementationOnce(() => { throw new Error('not ready') })
      await expect(copySupportText(text)).rejects.toThrow('隐私')
      expect(writeText).not.toHaveBeenCalled()
      copyFeedbackReport.mockResolvedValueOnce({ entries: 0, supportTextChecked: true })
      await copySupportText(text)
      expect(copyFeedbackReport).toHaveBeenLastCalledWith({ verifySupportText: text })
      expect(writeText).toHaveBeenCalledExactlyOnceWith(text)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('drops a late approval when the originating page or account has changed', async () => {
    const writeText = vi.fn()
    let current = true
    const copyFeedbackReport = async () => ({ entries: 0, supportTextChecked: true })
    vi.stubGlobal('window', { xingmang: { copyFeedbackReport } })
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const pending = copySupportText('安装失败', () => current)
      current = false
      await expect(pending).rejects.toThrow()
      expect(writeText).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('never overwrites the clipboard when a support copy is withheld', async () => {
    const writeText = vi.fn(async (_text: string) => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      await fc.assert(fc.asyncProperty(fc.nat(), async (n) => {
        await expect(copySupportText('账号信息\npassword=simulated' + n)).rejects.toThrow('隐私')
      }))
      await expect(copySupportText('[REDACTED]')).rejects.toThrow('隐私')
      expect(writeText).not.toHaveBeenCalled()
      await copySupportText('安装失败\n[EACCES]')
      expect(writeText).toHaveBeenCalledExactlyOnceWith('安装失败\n[EACCES]')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('lists account name, id, version and system for a signed-in user', () => {
    expect(buildSupportIdentityLine({ signedIn: true, account: { userId: 10086, username: '张三' }, version: '0.2.10', os: 'win' }))
      .toBe('账号 张三（ID 10086） · 星芒AI管理工具 0.2.10 · Windows')
    expect(buildSupportIdentityLine({ signedIn: true, account: { userId: 7, username: 'peaker' }, version: '0.2.11', os: 'mac' }))
      .toBe('账号 peaker（ID 7） · 星芒AI管理工具 0.2.11 · macOS')
  })

  it('adds the Linux distribution and chip so support does not have to ask again', () => {
    const systemDetail = linuxSystemDetail('Ubuntu 24.04.1 LTS', 'arm64')
    expect(systemDetail).toBe('Ubuntu 24.04.1 LTS · ARM 芯片')
    expect(buildSupportIdentityLine({ signedIn: true, account: { userId: 7, username: 'peaker' }, version: '0.2.14', os: 'linux', systemDetail }))
      .toBe('账号 peaker（ID 7） · 星芒AI管理工具 0.2.14 · Linux（Ubuntu 24.04.1 LTS · ARM 芯片）')
    expect(buildSupportBundle({ signedIn: false, account: null, version: '0.2.14', os: 'linux', systemDetail: linuxSystemDetail(undefined, 'x64') },
      { at: new Date(2026, 9, 2, 9, 5), message: '安装未完成' }).split('\n')[2]).toBe('版本 0.2.14 · Linux（64 位）')
    expect(buildSupportIdentityLine({ signedIn: false, account: null, version: '0.2.14', os: 'linux' })).toBe('未登录 · 星芒AI管理工具 0.2.14 · Linux')
    expect(linuxSystemDetail(undefined, undefined)).toBeUndefined()
  })

  it('keeps the Windows and macOS label unchanged even if a system detail is passed', () => {
    expect(buildSupportIdentityLine({ signedIn: false, account: null, version: '0.2.14', os: 'win', systemDetail: 'x' })).toBe('未登录 · 星芒AI管理工具 0.2.14 · Windows')
    expect(buildSupportIdentityLine({ signedIn: false, account: null, version: '0.2.14', os: 'mac', systemDetail: 'x' })).toBe('未登录 · 星芒AI管理工具 0.2.14 · macOS')
  })

  it('says not signed in when there is no account', () => {
    expect(buildSupportIdentityLine({ signedIn: false, account: null, version: '0.2.10', os: 'win' }))
      .toBe('未登录 · 星芒AI管理工具 0.2.10 · Windows')
    expect(buildSupportIdentityLine({ signedIn: false, account: { userId: 1, username: 'stale' }, version: '0.2.10', os: 'mac' }))
      .toBe('未登录 · 星芒AI管理工具 0.2.10 · macOS')
  })

  it('omits the id instead of inventing one when the account has no usable numeric id', () => {
    for (const userId of [0, Number.NaN, -3, 1.5]) {
      expect(buildSupportIdentityLine({ signedIn: true, account: { userId, username: 'legacy' }, version: '0.2.10', os: 'win' }))
        .toBe('账号 legacy · 星芒AI管理工具 0.2.10 · Windows')
    }
  })

  it('drops the version when it is not known yet', () => {
    expect(buildSupportIdentityLine({ signedIn: false, account: null, version: undefined, os: 'win' })).toBe('未登录 · 星芒AI管理工具 · Windows')
  })

  it('never includes an email or site name', () => {
    const line = buildSupportIdentityLine({ signedIn: true, account: { userId: 5, username: 'a' }, version: '1.0.0', os: 'win' })
    expect(line).not.toMatch(/@|solov|xm\./)
  })

  it('omits email-based names from both identity and failure copies with random inputs', () => {
    fc.assert(fc.property(fc.nat(), fc.constantFrom('@', '%40', '＠'), (id, separator) => {
      const username = 'sample' + id + separator + 'example.invalid'
      const account = { userId: 7, username }
      const input = { signedIn: true, account, version: '0.2.10', os: 'win' as const }
      for (const value of [buildSupportIdentityLine(input), buildSupportBundle(input, { at: new Date(), message: '写入失败' })]) {
        expect(/sample|@|example\.invalid|未登录/.test(value)).toBe(false)
        expect(value).toContain('ID 7')
        expect(value).toContain('0.2.10')
      }
    }))
  })

  it('sanitises every dynamic field of support copies and keeps surrounding diagnostics', () => {
    const input = {
      signedIn: true, account: { userId: 7, username: 'test' }, version: '0.2.10 token=fixtureValue',
      os: 'linux' as const, systemDetail: 'Ubuntu /home/sample-person/files',
    }
    const failure = {
      at: new Date(), action: '保存 /Users/sample-person/config.json', message: '写入失败 sample-person@example.invalid',
      reason: 'EBUSY C:\\Users\\Sample Person\\data', detail: 'spawn ENOSYS Bearer fixtureValue',
    }
    const line = buildSupportIdentityLine(input)
    const last = buildLastFailureLine(failure)
    const bundle = buildSupportBundle(input, failure)
    for (const value of [line, last, bundle]) expect(/sample-person|Sample Person|fixtureValue/.test(value)).toBe(false)
    expect(line).toContain('Ubuntu')
    expect(last).toContain('EBUSY')
    expect(bundle).toContain('写入失败')
    expect(bundle).toContain('spawn ENOSYS')
  })

  it('does not release a support copy when the final check rejects its assembled text', () => {
    const guard = vi.spyOn(redaction, 'isSecretFree').mockReturnValue(false)
    try {
      const input = { signedIn: false, account: null, version: 'fixtureValue', os: 'win' as const }
      const failure = { at: new Date(), message: 'fixtureValue' }
      for (const text of [buildSupportIdentityLine(input), buildLastFailureLine(failure), buildSupportBundle(input, failure)]) {
        expect(text.includes('fixtureValue')).toBe(false)
      }
      expect(guard).toHaveBeenCalled()
    } finally {
      guard.mockRestore()
    }
  })

  it('checks nested JSON before a support label turns it into prose', () => {
    const nested = JSON.stringify({ message: JSON.stringify({ token: 'fixtureValue' }) })
    const input = { signedIn: true, account: { userId: 7, username: nested }, version: nested, os: 'linux' as const, systemDetail: nested }
    const failure = { at: new Date(), message: nested, action: nested, reason: nested, detail: nested }
    for (const value of [buildSupportIdentityLine(input), buildSupportBundle(input, failure), buildLastFailureLine(failure)]) {
      expect(value.includes('fixtureValue')).toBe(false)
    }
  })

  it('renders the line with a copy button', () => {
    const markup = renderToStaticMarkup(<SupportIdentity line="未登录 · 星芒AI管理工具 0.2.10 · Windows" onCopy={() => undefined} />)
    expect(markup).toContain('联系客服时请一并提供：')
    expect(markup).toContain('data-testid="support-identity-line"')
    expect(markup).toContain('未登录 · 星芒AI管理工具 0.2.10 · Windows')
    expect(markup).toContain('复制')
  })

  it('blocks the help copy button if either part fails the final check', () => {
    const markup = (line: string, lastFailure?: string) => renderToStaticMarkup(
      <SupportIdentity line={line} lastFailure={lastFailure} onCopy={() => undefined} />,
    )
    expect(markup('账号 test', 'EBUSY')).not.toContain('disabled')
    for (const rejected of ['[REDACTED]', 'token=fixtureValue', 'sample-person@example.invalid']) {
      expect(markup(rejected, 'EBUSY').includes('disabled')).toBe(true)
      expect(markup('账号 test', rejected).includes('disabled')).toBe(true)
    }
  })

  it('bundles who, which version, when, what and why into one copy', () => {
    const at = new Date(2026, 8, 29, 14, 37)
    const text = buildSupportBundle({ signedIn: true, account: { userId: 7, username: 'peaker' }, version: '0.2.11', os: 'win' },
      { at, action: '打开 Codex 桌面端', message: '打开 Codex 桌面端没有完成', reason: '工具正在运行', detail: 'EBUSY: resource busy' })
    expect(text.split('\n')).toEqual([
      '星芒AI管理工具 · 给客服的信息',
      '账号 peaker（ID 7）',
      '版本 0.2.11 · Windows',
      '时间 2026-09-29 14:37',
      '做什么：打开 Codex 桌面端',
      '原因：工具正在运行',
      '原话：EBUSY: resource busy',
    ])
  })

  it('keeps a backend sentence as the outcome and says when the cause was not recognised', () => {
    const at = new Date(2026, 0, 2, 3, 4)
    const text = buildSupportBundle({ signedIn: false, account: null, version: undefined, os: 'mac' },
      { at, action: '保存', message: '配置文件写入失败：磁盘只读' })
    expect(text).toContain('未登录\n版本 未知 · macOS\n时间 2026-01-02 03:04')
    expect(text).toContain('结果：配置文件写入失败：磁盘只读')
    expect(text).not.toContain('原因：')
    expect(buildSupportBundle({ signedIn: false, account: null, version: '1', os: 'win' }, { at, message: '操作未完成', detail: 'spawn ENOSYS' }))
      .toContain('原因：未能识别问题类型，原始信息如下\n原话：spawn ENOSYS')
  })

  it('masks keys that slipped into the original', () => {
    const text = buildSupportBundle({ signedIn: false, account: null, version: '1', os: 'win' },
      { at: new Date(), message: '操作未完成', detail: 'failed api_key=abc123 Bearer sk-abcdefghijk' })
    expect(text).not.toMatch(/abc123|sk-abcdefghijk/)
    expect(text).toContain('[REDACTED]')
  })

  it('names the day when the last failure was not today', () => {
    // D60：软件常年开着，昨天那次只写钟点看着像今天。
    const at = new Date(2026, 8, 29, 14, 37)
    const failure = { at, action: '打开 Codex 桌面端', message: '打开 Codex 桌面端没有完成', reason: '工具正在运行' }
    expect(buildLastFailureLine(failure, new Date(2026, 8, 30, 9, 0).getTime())).toBe('最近一次出错：昨天 14:37 打开 Codex 桌面端：工具正在运行')
    expect(buildLastFailureLine(failure, new Date(2026, 9, 3, 9, 0).getTime())).toBe('最近一次出错：9月29日 14:37 打开 Codex 桌面端：工具正在运行')
  })

  it('writes the last failure line for the help dialog and renders it under the identity', () => {
    const at = new Date(2026, 8, 29, 14, 37)
    const sameDay = new Date(2026, 8, 29, 18, 0).getTime()
    expect(buildLastFailureLine({ at, action: '打开 Codex 桌面端', message: '打开 Codex 桌面端没有完成', reason: '工具正在运行' }, sameDay))
      .toBe('最近一次出错：14:37 打开 Codex 桌面端：工具正在运行')
    expect(buildLastFailureLine({ at, action: '保存', message: '保存没有完成', detail: 'spawn ENOSYS' }, sameDay))
      .toBe('最近一次出错：14:37 保存：spawn ENOSYS')
    expect(buildLastFailureLine({ at, message: '操作未完成' }, sameDay)).toBe('最近一次出错：14:37 操作未完成')
    const markup = renderToStaticMarkup(<SupportIdentity line="未登录" lastFailure="最近一次出错：14:37 保存" onCopy={() => undefined} />)
    expect(markup).toContain('support-last-failure')
    expect(renderToStaticMarkup(<SupportIdentity line="未登录" onCopy={() => undefined} />)).not.toContain('support-last-failure')
  })
})
