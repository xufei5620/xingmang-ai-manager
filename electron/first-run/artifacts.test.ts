import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFirstRunArtifacts, isRunnableFileName } from './artifacts'
import type { UiAccountLease } from '../ui-bridge/core/common'

const lease: UiAccountLease = { siteId: 'xm', userId: 1, sessionRevision: 1 }
let base: string
let root: string

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-artifacts-')))
  root = path.join(base, '周报')
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
})
afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

function setup(relativePath = 'docs/报告.md') {
  const shell = { openPath: vi.fn(async () => undefined), showItemInFolder: vi.fn() }
  const artifacts = createFirstRunArtifacts(shell)
  const ref = artifacts.register(lease, { conversationId: 'chat-1', kind: 'workspace-file', changeType: 'created', rootDirectory: root, relativePath })
  const filePath = path.join(root, ...relativePath.split('/'))
  function open(action: 'open-file' | 'reveal-in-folder' = 'open-file', owner = lease, isCurrent = () => true) {
    return artifacts.open(owner, { conversationId: 'chat-1', fileRefId: ref.fileRefId, action }, isCurrent)
  }
  return { shell, artifacts, ref, filePath, open }
}

describe('first run artifacts', () => {
  it('opens a plain file without exposing where it lives', async () => {
    const { shell, ref, filePath, open } = setup()
    fs.writeFileSync(filePath, 'x', { mode: 0o644 })
    expect(ref.relativeLocationLabel).toBe('周报 / docs')
    expect(JSON.stringify(ref)).not.toContain(base)
    expect(await open()).toMatchObject({ ok: true, data: { executedAction: 'open-file' } })
    expect(shell.openPath).toHaveBeenCalledWith(filePath)
  })

  it('only selects files that would run', async () => {
    const { shell, filePath, open } = setup('整理.bat')
    fs.writeFileSync(filePath, 'x')
    expect(await open()).toMatchObject({ ok: true, data: { executedAction: 'reveal-in-folder', downgradedToReveal: true } })
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(['a.EXE', 'a.bat.', 'a.ps1 ', 'a.command', 'a.docm', 'a.lnk'].every(isRunnableFileName)).toBe(true)
    expect(['a.md', 'a.docx', 'a.png', 'exe'].some(isRunnableFileName)).toBe(false)
  })

  it.runIf(process.platform !== 'win32')('only selects extensionless files with the executable bit', async () => {
    const { shell, filePath, open } = setup('run')
    fs.writeFileSync(filePath, 'x', { mode: 0o755 })
    expect(await open()).toMatchObject({ data: { downgradedToReveal: true } })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it.runIf(process.platform !== 'win32')('refuses links planted after the file was recorded', async () => {
    const { shell, filePath, open } = setup()
    const outside = path.join(base, 'outside.md')
    fs.writeFileSync(outside, 'secret')
    fs.symlinkSync(outside, filePath)
    expect(await open()).toMatchObject({ ok: false, error: { code: 'ARTIFACT_UNSAFE_LINK' } })
    fs.rmSync(filePath)
    fs.linkSync(outside, filePath)
    expect(await open('reveal-in-folder')).toMatchObject({ ok: false, error: { code: 'ARTIFACT_UNSAFE_LINK' } })
    expect(shell.openPath).not.toHaveBeenCalled()
    expect(shell.showItemInFolder).not.toHaveBeenCalled()
  })

  it('says so when the file is gone and can still show its folder', async () => {
    const { shell, filePath, open } = setup()
    expect(await open()).toMatchObject({ ok: false, error: { code: 'ARTIFACT_NOT_FOUND' } })
    expect((await open('reveal-in-folder')).ok).toBe(true)
    expect(shell.showItemInFolder).toHaveBeenCalledWith(path.dirname(filePath))
  })

  it('belongs to one account and stops when it changes', async () => {
    const { shell, artifacts, filePath, open } = setup()
    fs.writeFileSync(filePath, 'x', { mode: 0o644 })
    expect(await open('open-file', { ...lease, userId: 2 })).toMatchObject({ error: { code: 'ARTIFACT_NOT_FOUND' } })
    expect(artifacts.list({ ...lease, siteId: 'api' })).toEqual([])
    expect(await open('open-file', lease, () => false)).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(shell.openPath).not.toHaveBeenCalled()
  })

  it.each(['../outside.md', 'docs/../../x', '/etc/passwd', 'C:\\x.txt', 'a.txt:stream', 'docs//x', ''])('refuses to record %s', (relativePath) => {
    expect(() => setup(relativePath)).toThrow('成果文件位置无效')
  })
})
