import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import {
  antigravityConfigBlocks,
  antigravityConfigFilePath,
  antigravityConfigMalformedMessage,
  antigravityConfigGatewayValues,
  antigravityConfigLinkedMessage,
  buildAntigravityConfigBlocks,
  clearAntigravityConfigFile,
  isExternalAntigravityConfig,
  parseAntigravityConfig,
  parseAntigravityGatewayBackup,
  planAntigravityConfigClear,
  planAntigravityConfigRestore,
  planAntigravityConfigWrite,
  readAntigravityConfigBlocks,
  readAntigravityConfigFile,
  readAntigravityGatewayBackup,
  removeAntigravityGatewayBackup,
  restoreAntigravityConfigBlocks,
  sameJsonValue,
  serializeAntigravityGatewayBackup,
  writeAntigravityConfigFile,
  writeAntigravityGatewayBackup,
} from './antigravity-config-file'
import { buildAntigravityGatewayEnvironment, type AntigravityEnvironmentValues } from './antigravity-gateway'

const key = 'sk-0123456789abcdefABCDEF'
const environment = buildAntigravityGatewayEnvironment({
  baseUrl: 'https://xm-direct.solov.cc',
  apiKey: key,
  models: ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
})

// What the desktop app itself leaves in the file once it has run (12-06, Mac, 2.38.0): its own keys, sorted.
const desktopOwn = {
  plugins: { enabled: ['usage'] },
  sidecars: { language_server: { port: 0 } },
  userSettings: { remoteControlHostname: 'yoyo-mac', theme: 'dark' },
}

function managed(values: AntigravityEnvironmentValues): boolean {
  return (values.AGY_LLM_GATEWAY_URL ?? '').endsWith('.solov.cc')
}

const temporaryDirectories: string[] = []

function homeDirectory(): string {
  // macOS puts the temp directory behind /var -> /private/var, which the reparse-point guard would (rightly) refuse.
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-agy-config-')))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('antigravityConfigFilePath', () => {
  it('is .gemini/config/config.json under the user folder, joined the way each system does', () => {
    expect(antigravityConfigFilePath('C:\\Users\\yoyo', 'win32')).toBe('C:\\Users\\yoyo\\.gemini\\config\\config.json')
    expect(antigravityConfigFilePath('/Users/yoyo', 'darwin')).toBe('/Users/yoyo/.gemini/config/config.json')
  })
})

describe('buildAntigravityConfigBlocks', () => {
  it('gives the gateway with the address, key and protocol, and the menu in order with the first as default', () => {
    expect(environment.AGY_LLM_GATEWAY_MODELS).toBe('gemini-4-neon,gemini-4-carbon,gemini-4-hydrogen,gemini-pro-orchestrator')
    expect(buildAntigravityConfigBlocks(environment)).toEqual({
      gateway: { enabled: true, url: 'https://xm-direct.solov.cc', apiKey: key, wireProtocol: 'genai' },
      models: {
        defaultModelId: 'gemini-4-neon',
        list: [{ modelId: 'gemini-4-neon' }, { modelId: 'gemini-4-carbon' }, { modelId: 'gemini-4-hydrogen' }, { modelId: 'gemini-pro-orchestrator' }],
      },
    })
  })

  it('refuses half a set of settings', () => {
    expect(() => buildAntigravityConfigBlocks({ ...environment, AGY_LLM_GATEWAY_API_KEY: '' })).toThrow('Antigravity 的连接设置不完整，未作任何修改')
    expect(() => buildAntigravityConfigBlocks({ ...environment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc\nx' })).toThrow('Antigravity 的连接设置不完整')
  })
})

describe('parseAntigravityConfig and antigravityConfigGatewayValues', () => {
  it('reads no file as nothing, a byte order mark as nothing special, and refuses what is not one JSON object', () => {
    expect(parseAntigravityConfig(null)).toBeNull()
    expect(parseAntigravityConfig('\uFEFF{"a":1}')).toEqual({ a: 1 })
    for (const content of ['not json', '[]', 'null', '"text"', '{"a":']) {
      expect(() => parseAntigravityConfig(content)).toThrow(/^Antigravity 的设置文件格式有误，星芒未做改动。请在 Antigravity 中重新保存一次设置后重试。$/)
    }
  })

  it('reads an empty file, or one with only blanks or a byte order mark, as no file', () => {
    for (const content of ['', '   ', '\r\n\t\n', '\uFEFF', '\uFEFF \n']) {
      expect(parseAntigravityConfig(content)).toBeNull()
    }
  })

  it('reads back what it writes as the same four values', () => {
    expect(antigravityConfigGatewayValues(buildAntigravityConfigBlocks(environment))).toEqual(environment)
  })

  it('puts the default model first, and takes only text model names', () => {
    const values = antigravityConfigGatewayValues({
      gateway: { url: 'https://xm.solov.cc', apiKey: key, wireProtocol: 'genai' },
      models: { defaultModelId: 'gemini-4-hydrogen', list: [{ modelId: 'gemini-4-neon' }, { modelId: 3 }, 'x', { modelId: 'gemini-4-hydrogen' }, { modelId: '' }] },
    })
    expect(values).toEqual({
      AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc',
      AGY_LLM_GATEWAY_API_KEY: key,
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'genai',
      AGY_LLM_GATEWAY_MODELS: 'gemini-4-hydrogen,gemini-4-neon',
    })
    // A default that is not in the list does not join the menu.
    expect(antigravityConfigGatewayValues({ gateway: { url: 'u' }, models: { defaultModelId: 'other', list: [{ modelId: 'a' }] } }).AGY_LLM_GATEWAY_MODELS).toBe('a')
  })

  it('counts a gateway turned off, or none at all, as no settings', () => {
    expect(antigravityConfigGatewayValues(null)).toEqual({})
    expect(antigravityConfigGatewayValues({ ...desktopOwn })).toEqual({})
    expect(antigravityConfigGatewayValues({ ...buildAntigravityConfigBlocks(environment), gateway: { ...buildAntigravityConfigBlocks(environment).gateway, enabled: false } })).toEqual({})
    expect(antigravityConfigGatewayValues({ gateway: 'https://xm.solov.cc' })).toEqual({})
    // Antigravity uses a gateway that does not say enabled at all (12-06): so does the app.
    expect(antigravityConfigGatewayValues({ gateway: { url: 'https://xm.solov.cc', apiKey: key, wireProtocol: 'genai' } }).AGY_LLM_GATEWAY_API_KEY).toBe(key)
  })
})

describe('sameJsonValue', () => {
  it('ignores the order of keys and nothing else', () => {
    expect(sameJsonValue({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 })).toBe(true)
    expect(sameJsonValue([1, 2], [2, 1])).toBe(false)
    expect(sameJsonValue({ a: 1 }, { a: 1, b: undefined })).toBe(false)
    expect(sameJsonValue({ a: '1' }, { a: 1 })).toBe(false)
    expect(sameJsonValue(null, {})).toBe(false)
    expect(sameJsonValue([], {})).toBe(false)
  })
})

describe('planAntigravityConfigWrite', () => {
  it('does not discard customer model details to install a different account menu', () => {
    const current = buildAntigravityConfigBlocks({ ...environment, AGY_LLM_GATEWAY_MODELS: 'old-model' })
    const previous = { ...current, models: { ...current.models, list: [{ modelId: 'old-model', displayName: 'custom' }] } }
    expect(() => planAntigravityConfigWrite(JSON.stringify(previous), environment, undefined, {
      action: 'switch-account', previous,
    })).toThrow('设置已变化')
  })

  it('still replaces a plain model menu when changing accounts', () => {
    const previous = buildAntigravityConfigBlocks({ ...environment, AGY_LLM_GATEWAY_MODELS: 'old-model' })
    const next = planAntigravityConfigWrite(JSON.stringify(previous), environment, undefined, { action: 'switch-account', previous })
    expect(JSON.parse(next ?? '')).toEqual(buildAntigravityConfigBlocks(environment))
  })

  it('starts a file that is not there with just the two blocks', () => {
    const content = planAntigravityConfigWrite(null, environment)
    expect(content?.endsWith('\n')).toBe(true)
    expect(JSON.parse(content ?? '')).toEqual(buildAntigravityConfigBlocks(environment))
  })

  it('swaps only the two blocks, keeping every other key and where each stood', () => {
    const current = JSON.stringify({ gateway: { url: 'https://old.example', customHeaders: { 'X-Other': 'secret' } }, ...desktopOwn, models: { list: [] } })
    const next = JSON.parse(planAntigravityConfigWrite(current, environment) ?? '')
    expect(Object.keys(next)).toEqual(['gateway', 'plugins', 'sidecars', 'userSettings', 'models'])
    expect(next).toEqual({ ...desktopOwn, ...buildAntigravityConfigBlocks(environment) })
    // The whole gateway block is ours: headers another tool left there would go to the relay with someone else's key.
    expect(JSON.stringify(next.gateway)).not.toContain('secret')
  })

  it('adds the two blocks after what the desktop app wrote', () => {
    const next = JSON.parse(planAntigravityConfigWrite(JSON.stringify(desktopOwn), environment) ?? '')
    expect(Object.keys(next)).toEqual(['plugins', 'sidecars', 'userSettings', 'gateway', 'models'])
  })

  it('writes nothing when both blocks already say the same, however the desktop app sorted the keys', () => {
    const blocks = buildAntigravityConfigBlocks(environment)
    const sorted = JSON.stringify({
      gateway: { apiKey: key, enabled: true, url: environment.AGY_LLM_GATEWAY_URL, wireProtocol: 'genai' },
      models: { defaultModelId: blocks.models.defaultModelId, list: blocks.models.list },
      ...desktopOwn,
    })
    expect(planAntigravityConfigWrite(sorted, environment)).toBeNull()
    expect(planAntigravityConfigWrite(sorted, { ...environment, AGY_LLM_GATEWAY_MODELS: 'gemini-4-carbon,gemini-4-neon' })).not.toBeNull()
    expect(planAntigravityConfigWrite(sorted, { ...environment, AGY_LLM_GATEWAY_API_KEY: 'sk-another-account-0123' })).not.toBeNull()
  })

  it('refuses a file it cannot read instead of writing over it', () => {
    expect(() => planAntigravityConfigWrite('{ "plugins": ', environment)).toThrow(antigravityConfigMalformedMessage)
  })

  it('writes into an empty file as into no file', () => {
    expect(JSON.parse(planAntigravityConfigWrite('\n', environment) ?? '')).toEqual(buildAntigravityConfigBlocks(environment))
    expect(planAntigravityConfigClear(' ', managed)).toBeNull()
  })
})

describe('planAntigravityConfigClear', () => {
  it('takes out only the two blocks of the app\'s own gateway and keeps the rest', () => {
    const current = JSON.stringify({ ...desktopOwn, ...buildAntigravityConfigBlocks(environment) })
    expect(JSON.parse(planAntigravityConfigClear(current, managed) ?? '')).toEqual(desktopOwn)
  })

  it('leaves a gateway the user set up themselves, no gateway and no file alone', () => {
    const own = JSON.stringify({ ...desktopOwn, gateway: { url: 'https://gateway.example.com', apiKey: 'mine', wireProtocol: 'genai' }, models: { list: [{ modelId: 'm' }] } })
    expect(planAntigravityConfigClear(own, managed)).toBeNull()
    expect(planAntigravityConfigClear(JSON.stringify(desktopOwn), managed)).toBeNull()
    expect(planAntigravityConfigClear(null, managed)).toBeNull()
  })
})

// The file sits under a POSIX home folder here; the Windows half of I8 is safe-local-data's own tests.
describe('the rest of the file kept as it was written', () => {
  // #2375, 0.2.27 pre-release review A5: reading the whole file and writing it back changed numbers in keys
  // that are none of ours (past 2^53, 1e400, 1.0).
  const tricky = '{\n  "userSettings": {\n    "seed": 12345678901234567890,\n    "limit": 1e400,\n    "scale": 1.0\n  },\n  "sidecars": { "port": 0 }\n}\n'
  const userSettingsText = '"userSettings": {\n    "seed": 12345678901234567890,\n    "limit": 1e400,\n    "scale": 1.0\n  }'

  it('preserves the whole model block verbatim on a route change, even if the rebuilt menu differs', () => {
    const { gateway } = buildAntigravityConfigBlocks({ ...environment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' })
    const models = '"models": {"defaultModelId":"local", "list":[{"modelId":"local","seed":9007199254740993}], "scale":1.0}'
    const current = '{"gateway":' + JSON.stringify(gateway) + ',' + models + ',' + userSettingsText + '}'
    const previous = antigravityConfigBlocks(parseAntigravityConfig(current))
    const next = planAntigravityConfigWrite(current, environment, undefined, { action: 'move-route', previous })
    expect(next).toContain(models)
    expect(next).toContain(userSettingsText)
    expect(parseAntigravityConfig(next)).toMatchObject({ gateway: buildAntigravityConfigBlocks(environment).gateway })
  })

  it('leaves every other key as it was written when it adds the gateway, and gets back the very same text when it takes it away', () => {
    const written = planAntigravityConfigWrite(tricky, environment) ?? ''
    expect(written).toContain(userSettingsText)
    expect(written).toContain('"sidecars": { "port": 0 }')
    expect(antigravityConfigGatewayValues(parseAntigravityConfig(written))).toEqual(environment)
    expect(written).toBe(`${tricky.slice(0, -3)},\n  "gateway": ${JSON.stringify(buildAntigravityConfigBlocks(environment).gateway, null, 2).split('\n').join('\n  ')},\n  "models": ${JSON.stringify(buildAntigravityConfigBlocks(environment).models, null, 2).split('\n').join('\n  ')}\n}\n`)
    expect(planAntigravityConfigClear(written, managed)).toBe(tricky)
  })

  it('replaces the gateway where it was and leaves the keys around it as they were written', () => {
    const before = '{\n    "big": 9007199254740993,\n    "gateway": { "enabled": true, "url": "https://xm.solov.cc", "apiKey": "sk-old", "wireProtocol": "genai" },\n    "after": 1.50\n}'
    const written = planAntigravityConfigWrite(before, environment) ?? ''
    expect(written.startsWith('{\n    "big": 9007199254740993,\n    "gateway": {\n      "enabled": true,')).toBe(true)
    expect(written).toContain('\n    },\n    "after": 1.50,\n    "models": {\n')
    expect(written.endsWith('\n    }\n}')).toBe(true)
    expect(parseAntigravityConfig(written)).toMatchObject(buildAntigravityConfigBlocks(environment))
  })

  it('puts the customer\'s own gateway back without touching the rest', () => {
    const own = { gateway: { enabled: true, url: 'https://gateway.example.test', apiKey: 'own-key', wireProtocol: 'genai' } }
    const restored = planAntigravityConfigRestore(tricky, own) ?? ''
    expect(restored).toContain(userSettingsText)
    expect(parseAntigravityConfig(restored)).toMatchObject(own)
  })

  it('takes the gateway away from a one-line file and from a file that holds nothing else', () => {
    expect(planAntigravityConfigClear(`{"seed":12345678901234567890,"gateway":${JSON.stringify(buildAntigravityConfigBlocks(environment).gateway)}}`, managed)).toBe('{"seed":12345678901234567890}')
    expect(planAntigravityConfigClear(JSON.stringify(buildAntigravityConfigBlocks(environment), null, 2), managed)).toBe('{}')
    expect(planAntigravityConfigWrite('{}', environment)).toBe(`${JSON.stringify(buildAntigravityConfigBlocks(environment), null, 2)}`)
  })

  it('writes the whole file over as before when the same key appears twice, and drops a leading BOM either way', () => {
    const twice = '{"theme": "dark", "theme": "light"}'
    expect(JSON.parse(planAntigravityConfigWrite(twice, environment) ?? '')).toEqual({ theme: 'light', ...buildAntigravityConfigBlocks(environment) })
    const withBom = planAntigravityConfigWrite('\uFEFF{\n  "seed": 12345678901234567890\n}\n', environment) ?? ''
    expect(withBom.startsWith('{\n  "seed": 12345678901234567890,\n  "gateway": {')).toBe(true)
  })
})

describe.runIf(process.platform !== 'win32')('the Antigravity config file on disk', () => {
  function configPath(home: string): string {
    return antigravityConfigFilePath(home, process.platform)
  }

  it('creates both folders and the file for the user alone, and reads it back', async () => {
    const home = homeDirectory()
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual({})
    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).resolves.toBe('written')
    expect(fs.statSync(configPath(home)).mode & 0o777).toBe(0o600)
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual(environment)
    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).resolves.toBe('unchanged')
  })

  it('keeps what the desktop app and the user wrote, and clears only its own two blocks', async () => {
    const home = homeDirectory()
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true })
    fs.writeFileSync(configPath(home), JSON.stringify(desktopOwn, null, 2))
    await writeAntigravityConfigFile(environment, { homeDirectory: home })
    expect(JSON.parse(fs.readFileSync(configPath(home), 'utf8'))).toEqual({ ...desktopOwn, ...buildAntigravityConfigBlocks(environment) })

    await expect(clearAntigravityConfigFile({ homeDirectory: home }, managed)).resolves.toBe('removed')
    expect(JSON.parse(fs.readFileSync(configPath(home), 'utf8'))).toEqual(desktopOwn)
    await expect(clearAntigravityConfigFile({ homeDirectory: home }, managed)).resolves.toBe('unchanged')
  })

  it('creates nothing when it clears a file that is not there', async () => {
    const home = homeDirectory()
    await expect(clearAntigravityConfigFile({ homeDirectory: home }, managed)).resolves.toBe('unchanged')
    expect(fs.readdirSync(home)).toEqual([])
  })

  it('leaves a file it cannot read exactly as it was', async () => {
    const home = homeDirectory()
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true })
    fs.writeFileSync(configPath(home), '{ "plugins": ')
    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).rejects.toThrow(antigravityConfigMalformedMessage)
    await expect(clearAntigravityConfigFile({ homeDirectory: home }, managed)).rejects.toThrow(antigravityConfigMalformedMessage)
    expect(fs.readFileSync(configPath(home), 'utf8')).toBe('{ "plugins": ')
  })

  it('writes the settings into an empty file, and clears nothing from it', async () => {
    const home = homeDirectory()
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true })
    fs.writeFileSync(configPath(home), '')
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual({})
    await expect(clearAntigravityConfigFile({ homeDirectory: home }, managed)).resolves.toBe('unchanged')
    expect(fs.readFileSync(configPath(home), 'utf8')).toBe('')
    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).resolves.toBe('written')
    await expect(readAntigravityConfigFile({ homeDirectory: home })).resolves.toEqual(environment)
  })

  it('refuses a config file that is a link, and a folder on the way that is one, instead of writing where they point', async () => {
    const home = homeDirectory()
    const elsewhere = path.join(home, 'elsewhere.json')
    fs.writeFileSync(elsewhere, '{}')
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true })
    fs.symlinkSync(elsewhere, configPath(home))
    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).rejects.toThrow(/^Antigravity 的设置文件夹指向了其他位置，为安全起见未写入。请联系客服处理。$/)
    expect(fs.readFileSync(elsewhere, 'utf8')).toBe('{}')

    const linkedHome = homeDirectory()
    const target = path.join(linkedHome, 'dotfiles-gemini')
    fs.mkdirSync(target)
    fs.symlinkSync(target, path.join(linkedHome, '.gemini'))
    await expect(writeAntigravityConfigFile(environment, { homeDirectory: linkedHome })).rejects.toThrow(/^Antigravity 的设置文件夹指向了其他位置，为安全起见未写入。请联系客服处理。$/)
    expect(fs.readdirSync(target)).toEqual([])
  })

  it('says the folder points elsewhere when reading, clearing or putting the customer\'s gateway back through a link, and keeps the original reason for the log', async () => {
    const linkedHome = homeDirectory()
    const target = path.join(linkedHome, 'dotfiles-gemini')
    fs.mkdirSync(path.join(target, 'config'), { recursive: true })
    const content = JSON.stringify(buildAntigravityConfigBlocks(environment))
    fs.writeFileSync(path.join(target, 'config', 'config.json'), content)
    fs.symlinkSync(target, path.join(linkedHome, '.gemini'))
    for (const attempt of [
      () => readAntigravityConfigFile({ homeDirectory: linkedHome }),
      () => clearAntigravityConfigFile({ homeDirectory: linkedHome }, managed),
      () => readAntigravityConfigBlocks({ homeDirectory: linkedHome }),
      () => restoreAntigravityConfigBlocks({ homeDirectory: linkedHome }, { gateway: { url: 'https://gateway.example.test' } }),
    ]) {
      const rejection = attempt()
      await expect(rejection).rejects.toThrow(antigravityConfigLinkedMessage)
      await expect(rejection).rejects.toHaveProperty('cause.message', 'Antigravity 的设置不能经过符号链接或目录联接')
    }
    expect(fs.readFileSync(path.join(target, 'config', 'config.json'), 'utf8')).toBe(content)
  })

  it('keeps the original reason when nothing on the way is a link', async () => {
    const home = homeDirectory()
    fs.mkdirSync(path.dirname(configPath(home)), { recursive: true })
    fs.writeFileSync(configPath(home), '{}')
    fs.linkSync(configPath(home), path.join(home, 'second-name.json'))
    await expect(writeAntigravityConfigFile(environment, { homeDirectory: home })).rejects.toThrow('Antigravity 的设置必须是单链接普通文件')
  })

  it('refuses half a set of settings and writes nothing', async () => {
    const home = homeDirectory()
    await expect(writeAntigravityConfigFile({ ...environment, AGY_LLM_GATEWAY_MODELS: '' }, { homeDirectory: home }))
      .rejects.toThrow('Antigravity 的连接设置不完整，未作任何修改')
    expect(fs.readdirSync(home)).toEqual([])
  })
})

describe('a gateway the customer set up themselves', () => {
  const theirs = { gateway: { url: 'https://gateway.example.com', apiKey: 'mine', wireProtocol: 'genai', customHeaders: { a: 'b' } }, models: { list: [{ modelId: 'm' }] } }

  it('takes the two blocks as they are, and only those that are there', () => {
    expect(antigravityConfigBlocks({ ...desktopOwn, ...theirs })).toEqual(theirs)
    expect(antigravityConfigBlocks({ ...desktopOwn, models: theirs.models })).toEqual({ models: theirs.models })
    expect(antigravityConfigBlocks(desktopOwn)).toEqual({})
    expect(antigravityConfigBlocks(null)).toEqual({})
  })

  it('counts as someone else\'s anything in the two blocks that is not the app\'s own gateway', () => {
    expect(isExternalAntigravityConfig(theirs, managed)).toBe(true)
    expect(isExternalAntigravityConfig({ models: theirs.models }, managed)).toBe(true)
    expect(isExternalAntigravityConfig({ gateway: { ...buildAntigravityConfigBlocks(environment).gateway, enabled: false } }, managed)).toBe(true)
    expect(isExternalAntigravityConfig(buildAntigravityConfigBlocks(environment), managed)).toBe(false)
    expect(isExternalAntigravityConfig({}, managed)).toBe(false)
  })

  it('puts the blocks back only into a file that has neither of them now, keeping everything else', () => {
    expect(JSON.parse(planAntigravityConfigRestore(JSON.stringify(desktopOwn), theirs) ?? '')).toEqual({ ...desktopOwn, ...theirs })
    expect(JSON.parse(planAntigravityConfigRestore(null, { models: theirs.models }) ?? '')).toEqual({ models: theirs.models })
    expect(planAntigravityConfigRestore(JSON.stringify({ ...desktopOwn, models: { list: [] } }), theirs)).toBeNull()
    expect(planAntigravityConfigRestore(JSON.stringify(buildAntigravityConfigBlocks(environment)), theirs)).toBeNull()
  })

  it('reads back only a backup it wrote, and nothing it does not recognise', () => {
    expect(parseAntigravityGatewayBackup(serializeAntigravityGatewayBackup(theirs))).toEqual(theirs)
    expect(parseAntigravityGatewayBackup(null)).toBeNull()
    for (const content of ['', 'not json', '{}', JSON.stringify(theirs), JSON.stringify({ version: 2, kind: 'xingmang-antigravity-external-gateway', blocks: theirs }), JSON.stringify({ version: 1, kind: 'xingmang-antigravity-external-gateway', blocks: {} })]) {
      expect(parseAntigravityGatewayBackup(content)).toBeNull()
    }
    // The file itself does not look like Antigravity's settings.
    expect(Object.keys(JSON.parse(serializeAntigravityGatewayBackup(theirs)))).not.toContain('gateway')
  })
})

describe.runIf(process.platform !== 'win32')('the gateway backup on disk', () => {
  const theirs = { gateway: { url: 'https://gateway.example.com', apiKey: 'mine', wireProtocol: 'genai' } }

  it('writes the backup for the user alone, reads it back and removes it', async () => {
    const backupPath = path.join(homeDirectory(), 'data', 'antigravity-external-gateway.json')
    await expect(readAntigravityGatewayBackup(backupPath)).resolves.toBeNull()
    await writeAntigravityGatewayBackup(backupPath, theirs)
    expect(fs.statSync(backupPath).mode & 0o777).toBe(0o600)
    await expect(readAntigravityGatewayBackup(backupPath)).resolves.toEqual(theirs)
    await removeAntigravityGatewayBackup(backupPath)
    expect(fs.existsSync(backupPath)).toBe(false)
    await expect(removeAntigravityGatewayBackup(backupPath)).resolves.toBeUndefined()
  })

  it('puts the blocks back into the config file and reads them as they are', async () => {
    const home = homeDirectory()
    const configPath = antigravityConfigFilePath(home, process.platform)
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify(desktopOwn))
    await expect(restoreAntigravityConfigBlocks({ homeDirectory: home }, theirs)).resolves.toBe('restored')
    await expect(readAntigravityConfigBlocks({ homeDirectory: home })).resolves.toEqual(theirs)
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ ...desktopOwn, ...theirs })
    await expect(restoreAntigravityConfigBlocks({ homeDirectory: home }, theirs)).resolves.toBe('skipped')
  })
})

describe('antigravity-config-file with random inputs', () => {
  const jsonValue = fc.jsonValue({ maxDepth: 3 })
  const otherKeys = fc.dictionary(fc.string({ maxLength: 12 }).filter((name) => name !== 'gateway' && name !== 'models' && name !== '__proto__'), jsonValue, { maxKeys: 6 })

  it('refuses any extra field saved in either block after the background read', () => {
    const previous = buildAntigravityConfigBlocks({ ...environment, AGY_LLM_GATEWAY_URL: 'https://xm.solov.cc' })
    fc.assert(fc.property(fc.constantFrom('gateway', 'models'), jsonValue, (name, extra) => {
      const current = JSON.stringify({ ...previous, [name]: { ...previous[name], extra } })
      expect(() => planAntigravityConfigWrite(current, environment, undefined, { action: 'move-route', previous })).toThrow('设置已变化')
    }))
  })

  it('never changes a key other than gateway and models, nor the order of the keys it keeps', () => {
    fc.assert(fc.property(otherKeys, fc.option(jsonValue), fc.option(jsonValue), (others, gateway, models) => {
      const current: Record<string, unknown> = { ...others }
      if (gateway !== null) current.gateway = gateway
      if (models !== null) current.models = models
      // What the file holds is text: compare with the values as read back from it.
      // jsonValue can hand out -0, which JSON writes as 0 before this module ever sees it.
      const file = JSON.stringify(current)
      const before: Record<string, unknown> = JSON.parse(file)
      const content = planAntigravityConfigWrite(file, environment)
      const next = content === null ? before : JSON.parse(content)
      for (const name of Object.keys(others)) expect(next[name]).toEqual(before[name])
      expect(Object.keys(next).filter((name) => name !== 'gateway' && name !== 'models')).toEqual(Object.keys(before).filter((name) => name !== 'gateway' && name !== 'models'))
      expect(antigravityConfigGatewayValues(next)).toEqual(environment)

      const cleared = planAntigravityConfigClear(JSON.stringify(next), managed)
      expect(cleared).not.toBeNull()
      expect(JSON.parse(cleared ?? '')).toEqual(JSON.parse(JSON.stringify(others)))
    }))
  })

  it('writes a file laid out the way it writes one exactly as the whole rewrite did before', () => {
    fc.assert(fc.property(otherKeys, fc.option(jsonValue), fc.option(jsonValue), (others, gateway, models) => {
      const current: Record<string, unknown> = { ...others }
      if (gateway !== null) current.gateway = gateway
      if (models !== null) current.models = models
      const file = `${JSON.stringify(current, null, 2)}\n`
      const whole: Record<string, unknown> = JSON.parse(file)
      const blocks = buildAntigravityConfigBlocks(environment)
      const same = sameJsonValue(whole.gateway, blocks.gateway) && sameJsonValue(whole.models, blocks.models)
      whole.gateway = blocks.gateway
      whole.models = blocks.models
      expect(planAntigravityConfigWrite(file, environment)).toBe(same ? null : `${JSON.stringify(whole, null, 2)}\n`)
    }))
  })

  it('gets back exactly what the customer had after taking it over, clearing its own and putting theirs back', () => {
    fc.assert(fc.property(otherKeys, fc.option(jsonValue), fc.option(jsonValue), (others, gateway, models) => {
      const current: Record<string, unknown> = { ...others }
      if (gateway !== null) current.gateway = gateway
      if (models !== null) current.models = models
      const file = JSON.stringify(current)
      const before: Record<string, unknown> = JSON.parse(file)
      const kept = antigravityConfigBlocks(before)
      const backup = parseAntigravityGatewayBackup(serializeAntigravityGatewayBackup(kept))
      const written = planAntigravityConfigWrite(file, environment) ?? file
      const cleared = planAntigravityConfigClear(written, managed) ?? written
      if (!isExternalAntigravityConfig(kept, managed)) return
      expect(backup).toEqual(kept)
      expect(JSON.parse(planAntigravityConfigRestore(cleared, backup ?? {}) ?? '')).toEqual(before)
    }))
  })
})
