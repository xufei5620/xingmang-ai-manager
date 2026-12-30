import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  antigravityConfigFilePath,
  buildAntigravityConfigBlocks,
  clearAntigravityConfigFile,
  restoreAntigravityConfigBlocks,
  writeAntigravityConfigFile,
} from './antigravity-config-file'
import { buildAntigravityGatewayEnvironment, type AntigravityEnvironmentValues } from './antigravity-gateway'

// Antigravity saving its own settings while ours are on the way (#2375, 0.2.27 pre-release review A4): the fixture
// gets a turn right after our new content is planned and before it is written, the way the desktop app could save
// in between. Every other call goes to the real safe-local-data.
const saveDuringWrite = vi.hoisted(() => ({ turns: [] as Array<(filePath: string) => void>, writes: 0 }))

vi.mock('./safe-local-data', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./safe-local-data')>()
  return {
    ...actual,
    async writeAtomicSafeUtf8File(...args: Parameters<typeof actual.writeAtomicSafeUtf8File>) {
      saveDuringWrite.writes += 1
      saveDuringWrite.turns.shift()?.(args[0])
      return actual.writeAtomicSafeUtf8File(...args)
    },
  }
})

const environment = buildAntigravityGatewayEnvironment({
  baseUrl: 'https://xm-direct.solov.cc',
  apiKey: 'sk-0123456789abcdefABCDEF',
  models: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
})

function managed(values: AntigravityEnvironmentValues): boolean {
  return (values.AGY_LLM_GATEWAY_URL ?? '').endsWith('.solov.cc')
}

const temporaryDirectories: string[] = []

function homeDirectory(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-concurrent-')))
  temporaryDirectories.push(directory)
  return directory
}

function configPath(home: string): string {
  return antigravityConfigFilePath(home, process.platform)
}

function writeConfig(home: string, config: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(configPath(home)), { recursive: true })
  fs.writeFileSync(configPath(home), `${JSON.stringify(config, null, 2)}\n`)
}

function readConfig(home: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(configPath(home), 'utf8'))
}

/** Antigravity saving the file in between: what it had, plus one setting of its own. */
function antigravitySaves(setting: string): (filePath: string) => void {
  return function save(filePath) {
    const config = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    fs.writeFileSync(filePath, `${JSON.stringify({ ...config, userSettings: { ...config.userSettings, [setting]: true } }, null, 2)}\n`)
  }
}

afterEach(() => {
  saveDuringWrite.turns.splice(0)
  saveDuringWrite.writes = 0
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('Antigravity saving its settings file while ours are written', () => {
  it('keeps what Antigravity saved in between and still writes the gateway', async () => {
    const home = homeDirectory()
    writeConfig(home, { userSettings: { theme: 'dark' } })
    saveDuringWrite.turns.push(antigravitySaves('compactMode'))

    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).resolves.toBe('written')

    expect(readConfig(home)).toEqual({ userSettings: { theme: 'dark', compactMode: true }, ...buildAntigravityConfigBlocks(environment) })
    expect(saveDuringWrite.writes).toBe(2)
  })

  it('keeps what Antigravity saved in between when taking the gateway away', async () => {
    const home = homeDirectory()
    writeConfig(home, { userSettings: { theme: 'dark' }, ...buildAntigravityConfigBlocks(environment) })
    saveDuringWrite.turns.push(antigravitySaves('compactMode'))

    await expect(clearAntigravityConfigFile({ homeDirectory: home }, managed)).resolves.toBe('removed')

    expect(readConfig(home)).toEqual({ userSettings: { theme: 'dark', compactMode: true } })
  })

  it('keeps what Antigravity saved in between when putting the customer\'s own gateway back', async () => {
    const home = homeDirectory()
    writeConfig(home, { userSettings: { theme: 'dark' } })
    const own = { gateway: { enabled: true, url: 'https://gateway.example.test', apiKey: 'own-key', wireProtocol: 'genai' } }
    saveDuringWrite.turns.push(antigravitySaves('compactMode'))

    await expect(restoreAntigravityConfigBlocks({ homeDirectory: home }, own)).resolves.toBe('restored')

    expect(readConfig(home)).toEqual({ userSettings: { theme: 'dark', compactMode: true }, ...own })
  })

  it('writes on the third try without looking again when Antigravity keeps saving, and keeps what it saved before that', async () => {
    const home = homeDirectory()
    writeConfig(home, { userSettings: { theme: 'dark' } })
    saveDuringWrite.turns.push(antigravitySaves('first'), antigravitySaves('second'), antigravitySaves('third'))

    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).resolves.toBe('written')

    expect(saveDuringWrite.writes).toBe(3)
    // The third save lands between the last read and the replace, as it would have on every try before this change.
    expect(readConfig(home)).toEqual({ userSettings: { theme: 'dark', first: true, second: true }, ...buildAntigravityConfigBlocks(environment) })
  })

  it('does not write at all when what Antigravity saved in between already has the same gateway', async () => {
    const home = homeDirectory()
    writeConfig(home, { userSettings: { theme: 'dark' } })
    saveDuringWrite.turns.push(function antigravityTakesTheSameGateway(filePath) {
      fs.writeFileSync(filePath, `${JSON.stringify({ userSettings: { theme: 'light' }, ...buildAntigravityConfigBlocks(environment) }, null, 2)}\n`)
    })

    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).resolves.toBe('unchanged')

    expect(readConfig(home)).toEqual({ userSettings: { theme: 'light' }, ...buildAntigravityConfigBlocks(environment) })
    expect(saveDuringWrite.writes).toBe(1)
  })

  it('rechecks the gateway on each attempt when migrating old settings', async () => {
    const home = homeDirectory()
    const disabled = { gateway: { enabled: false }, userSettings: { theme: 'dark' } }
    writeConfig(home, { userSettings: disabled.userSettings })
    saveDuringWrite.turns.push(() => writeConfig(home, disabled))

    await expect(writeAntigravityConfigFile(environment, {
      homeDirectory: home, canReplace: (blocks) => !('gateway' in blocks),
    })).rejects.toThrow('设置已变化')
    expect(readConfig(home)).toEqual(disabled)
    expect(saveDuringWrite.writes).toBe(1)
  })

  it('rechecks both complete blocks after a preference save races a background route change', async () => {
    const home = homeDirectory()
    const previous = buildAntigravityConfigBlocks({ ...environment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' })
    const latest = { ...previous, models: { ...previous.models, labels: ['local'] }, userSettings: { compactMode: true } }
    writeConfig(home, previous)
    saveDuringWrite.turns.push(antigravitySaves('compactMode'), () => writeConfig(home, latest))

    await expect(writeAntigravityConfigFile(environment, {
      homeDirectory: home, follow: { action: 'move-route', previous },
    })).rejects.toThrow('设置已变化')
    expect(readConfig(home)).toEqual(latest)
    expect(saveDuringWrite.writes).toBe(2)
  })

  it.each(['write', 'clear', 'restore'])('keeps another gateway saved during the final %s attempt', async (operation) => {
    const home = homeDirectory()
    const own = buildAntigravityConfigBlocks(environment)
    const other = { ...own, gateway: { ...own.gateway, url: 'https://api.solov.cc' } }
    writeConfig(home, operation === 'clear' ? own : {})
    saveDuringWrite.turns.push(antigravitySaves('first'), antigravitySaves('second'), () => writeConfig(home, other))

    const options = { homeDirectory: home }
    const attempt = operation === 'clear' ? clearAntigravityConfigFile(options, (values) => values.AGY_LLM_GATEWAY_URL === own.gateway.url)
      : operation === 'restore' ? restoreAntigravityConfigBlocks(options, own)
      : writeAntigravityConfigFile(environment, { ...options, canReplace: (blocks) => !('gateway' in blocks) })
    await expect(attempt).rejects.toThrow('设置已变化')
    expect(readConfig(home)).toEqual(other)
    expect(saveDuringWrite.writes).toBe(3)
  })
})
