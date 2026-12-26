import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ExternalClientStatus } from './ipc-contract'
import { createRuntimeRestartState } from './runtime-restart-state'
import type { SystemSnapshot } from './system-service'
import { buildToolUpdateEventKey, createToolUpdateReminder, createToolUpdateReminderStore, resolveToolUpdates } from './tool-update-reminder'

function cli(overrides: object = {}) {
  return { installed: true, updateAvailable: true, latestVersion: '2.0.0', installSource: 'npm', uninstall: { available: true }, ...overrides }
}

function snapshot(clis: object, codex: object = { installed: false }): SystemSnapshot {
  return { clis: { claude: { installed: false }, codex: { installed: false }, gemini: cli(), grok: { installed: false }, ...clis }, desktopApps: { codex } } as unknown as SystemSnapshot
}

describe('tool update reminder', () => {
  it('counts only what the app can update itself', () => {
    expect(resolveToolUpdates(snapshot({
      claude: cli({ installSource: 'native' }), codex: cli({ installSource: 'path' }), grok: cli({ updateAvailable: false }),
    }), [])).toEqual([{ id: 'claude', version: '2.0.0' }])
    expect(resolveToolUpdates(snapshot({}, {
      installed: true, updateState: 'available', mirrorUpdateAvailable: true, mirrorVersion: '26.1',
    }), [{ tool: 'claudeDesktop', installed: true, updateAvailable: true, latestVersion: 'v1.2' } as unknown as ExternalClientStatus]))
      .toEqual([{ id: 'codexDesktop', version: '26.1' }, { id: 'claudeDesktop', version: '1.2' }])
  })

  it('records the first check silently, then says each version once', async () => {
    const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-tool-updates-')))
    const notify = vi.fn()
    const create = () => createToolUpdateReminder({ store: createToolUpdateReminderStore(directory), notify })
    expect(await create().observe([{ id: 'codex', version: '1.0.0' }])).toBe(false)
    expect(await create().observe([{ id: 'codex', version: '1.0.0' }])).toBe(false)
    const reminder = create()
    expect(await reminder.observe([{ id: 'codex', version: '1.1.0' }])).toBe(true)
    expect(await reminder.observe([{ id: 'codex', version: '1.1.0' }])).toBe(false)
    expect(await reminder.observe([])).toBe(false)
    expect(notify).toHaveBeenCalledExactlyOnceWith('cli-update:codex.1.1.0')
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it('does not remind when the record cannot be saved', async () => {
    const notify = vi.fn()
    const reminder = createToolUpdateReminder({ notify, store: { read: async () => ({}), write: async () => { throw new Error('disk full') } } })
    await expect(reminder.observe([{ id: 'grok', version: '1' }])).rejects.toThrow('disk full')
    expect(notify).not.toHaveBeenCalled()
  })

  it('keeps the event key within what the notification layer accepts', () => {
    expect(buildToolUpdateEventKey([{ id: 'grok', version: '1.0.0+构建' }])).toMatch(/^[A-Za-z0-9:._-]{1,160}$/)
  })
})

describe('runtime restart state', () => {
  it('tells listeners once and survives a broken one', () => {
    const state = createRuntimeRestartState()
    const listener = vi.fn()
    state.subscribe(() => { throw new Error('broken') })
    const stop = state.subscribe(listener)
    state.mark()
    state.mark()
    stop()
    expect(state.pending()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
