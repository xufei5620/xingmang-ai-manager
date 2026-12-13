import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { ModuleKind, ScriptTarget, transpileModule } from 'typescript'
import { describe, expect, it } from 'vitest'

const compiled = transpileModule(fs.readFileSync(path.join(__dirname, 'desktop-entry.ts'), 'utf8'), {
  compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022, esModuleInterop: true },
}).outputText

function runDesktopEntry(ownsLock: boolean, packaged = true, v2 = true) {
  const events: string[] = []
  const app = {
    isPackaged: packaged,
    requestSingleInstanceLock: () => { events.push('lock'); return ownsLock },
    quit: () => events.push('quit'),
  }
  vm.runInNewContext(compiled, {
    __dirname, exports: {}, process: { env: { XINGMANG_DISABLE_SINGLE_INSTANCE: '1' } },
    require(name: string) {
      if (name === 'node:path') return path
      if (name === 'node:fs') return { existsSync: () => v2 }
      if (name === 'electron') return { app }
      events.push(name)
      if (name === './renderer-v2') return { installRendererV2Platform: () => events.push('chrome') }
      if (name === './install-system-api') return { installPlatformSystemApi: () => events.push('ipc') }
      if (name === './runtime-log-bridge') return { platformAuditLogger: () => undefined }
      if (name === '../main') return {}
      throw new Error('Unexpected module: ' + name)
    },
  })
  return events
}

describe('packaged desktop entry', () => {
  it('exits a second launch before loading platform services or the desktop even with a development override', () => {
    expect(runDesktopEntry(false)).toEqual(['lock', 'quit'])
  })

  it('obtains one lock before wiring the first desktop and registering its IPC', () => {
    const events = runDesktopEntry(true)
    expect(events[0]).toBe('lock')
    expect(events.filter(name => ['lock', 'chrome', 'ipc', '../main'].includes(name))).toEqual(['lock', 'chrome', 'ipc', '../main'])
  })

  it('leaves the development override and the rollback entry to the existing main guard', () => {
    expect(runDesktopEntry(false, false)).toContain('../main')
    expect(runDesktopEntry(false, true, false)).not.toContain('ipc')
    expect(runDesktopEntry(false, true, false)).toContain('../main')
  })
})
