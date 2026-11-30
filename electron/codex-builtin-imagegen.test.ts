import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it } from 'vitest'
import { providerBaseUrls } from './catalog'
import { relaySiteProviderBaseUrlVariants, relaySites } from './relay-sites'
import {
  applyCodexImagegenOff,
  CODEX_IMAGEGEN_STATE_FILE,
  codexImagegenSkillPath,
  readCodexImagegenOffRecordSync,
  removeCodexImagegenOff,
  syncCodexImagegenForAccount,
} from './codex-builtin-imagegen'
import { codexConfigSnapshotPaths, saveProviderConfig, switchProviderToOfficialAccount } from './config-files'
import { resolveXingmangAiCodexSkillPath, syncXingmangAiSkillCodexAvailability } from './xingmang-ai-skill'

const temporaryRoots: string[] = []

async function temporaryCodexHome(): Promise<{ userHome: string, codexHome: string }> {
  const userHome = await mkdtemp(path.join(os.tmpdir(), 'xingmang-imagegen-'))
  temporaryRoots.push(userHome)
  const codexHome = path.join(userHome, '.codex')
  await mkdir(codexHome, { recursive: true })
  return { userHome, codexHome }
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface SkillEntry {
  path?: string
  name?: string
  enabled?: boolean
}

function skillEntries(text: string): SkillEntry[] {
  const parsed = TOML.parse(text) as { skills?: { config?: SkillEntry[] } }
  return parsed.skills?.config ?? []
}

function imagegenOff(text: string, codexHome: string): boolean {
  const skillPath = codexImagegenSkillPath(codexHome)
  return skillEntries(text).some((entry) => path.resolve(entry.path ?? '') === skillPath && entry.enabled === false)
}

// A config.toml on a Xingmang relay line, the only kind the sync turns imagegen off in.
function relayConfig(baseUrl: string = providerBaseUrls.codex) {
  return {
    model: 'gpt-5.5',
    model_provider: 'xingmang',
    model_providers: { xingmang: { name: 'xingmang', base_url: baseUrl, wire_api: 'responses' } },
  }
}

function relayConfigText(head = ''): string {
  return `${head}${TOML.stringify(relayConfig())}`
}

describe('codex-builtin-imagegen config edits', () => {
  const codexHome = path.resolve(os.tmpdir(), 'codex-home-for-edits')
  const skillPath = codexImagegenSkillPath(codexHome)

  it('points at the system skill Codex installs under CODEX_HOME', () => {
    expect(skillPath).toBe(path.join(codexHome, 'skills', '.system', 'imagegen', 'SKILL.md'))
  })

  it('turns imagegen off by path when the config says nothing about it', () => {
    const config: Record<string, unknown> = { model: 'gpt-5.5', skills: { config: [{ path: '/other/SKILL.md', enabled: false }] } }
    expect(applyCodexImagegenOff(config, codexHome)).toBe(true)
    expect(config.skills).toEqual({
      config: [{ path: '/other/SKILL.md', enabled: false }, { path: skillPath, enabled: false }],
    })
    expect(applyCodexImagegenOff(config, codexHome)).toBe(false)
  })

  it('creates the skills table when there is none', () => {
    const config: Record<string, unknown> = { model: 'gpt-5.5' }
    expect(applyCodexImagegenOff(config, codexHome)).toBe(true)
    expect(config).toEqual({ model: 'gpt-5.5', skills: { config: [{ path: skillPath, enabled: false }] } })
  })

  it('leaves any entry the customer already wrote for imagegen alone', () => {
    for (const entry of [
      { path: skillPath, enabled: true },
      { path: skillPath, enabled: false, note: 'mine' },
      { name: 'imagegen', enabled: true },
      { name: ' imagegen ', enabled: false },
    ]) {
      const config: Record<string, unknown> = { skills: { config: [{ ...entry }] } }
      expect(applyCodexImagegenOff(config, codexHome)).toBe(false)
      expect(config).toEqual({ skills: { config: [entry] } })
    }
  })

  it('does not touch a skills section Codex itself could not read', () => {
    for (const skills of ['oops', { config: 'oops' }, { config: { path: skillPath } }]) {
      const config: Record<string, unknown> = { skills }
      expect(applyCodexImagegenOff(config, codexHome)).toBe(false)
      expect(removeCodexImagegenOff(config, codexHome)).toBe(false)
      expect(config).toEqual({ skills })
    }
  })

  it('removes only its own off entry and drops the section it emptied', () => {
    const config: Record<string, unknown> = { skills: { config: [{ path: skillPath, enabled: false }] } }
    expect(removeCodexImagegenOff(config, codexHome)).toBe(true)
    expect(config).toEqual({})

    const kept: Record<string, unknown> = {
      skills: {
        bundled: { enabled: true },
        config: [
          { path: '/other/SKILL.md', enabled: false },
          { path: skillPath, enabled: false },
          { name: 'imagegen', enabled: false },
        ],
      },
    }
    expect(removeCodexImagegenOff(kept, codexHome)).toBe(true)
    expect(kept).toEqual({
      skills: {
        bundled: { enabled: true },
        config: [{ path: '/other/SKILL.md', enabled: false }, { name: 'imagegen', enabled: false }],
      },
    })
  })

  it('never removes an imagegen entry that is switched on or carries other keys', () => {
    const config: Record<string, unknown> = {
      skills: { config: [{ path: skillPath, enabled: true }, { path: skillPath, enabled: false, note: 'mine' }] },
    }
    const before = structuredClone(config)
    expect(removeCodexImagegenOff(config, codexHome)).toBe(false)
    expect(config).toEqual(before)
  })

  it.runIf(process.platform === 'win32')('matches the skill path without regard to letter case on Windows', () => {
    const config: Record<string, unknown> = { skills: { config: [{ path: skillPath.toUpperCase(), enabled: false }] } }
    expect(applyCodexImagegenOff(config, codexHome)).toBe(false)
    expect(removeCodexImagegenOff(config, codexHome)).toBe(true)
  })
})

describe('codex-builtin-imagegen config edits with random inputs', () => {
  const codexHome = path.resolve(os.tmpdir(), 'codex-home-for-random-edits')
  const skillPath = codexImagegenSkillPath(codexHome)
  const otherPath = fc.stringMatching(/^[a-z]{1,8}$/).map((name) => path.resolve(os.tmpdir(), name, 'SKILL.md'))
  const entry = fc.oneof(
    fc.record({ path: otherPath, enabled: fc.boolean() }),
    fc.record({ name: fc.stringMatching(/^[a-z-]{1,10}$/), enabled: fc.boolean() }),
    fc.record({ path: fc.constant(skillPath), enabled: fc.boolean() }),
    fc.record({ path: fc.constant(skillPath), enabled: fc.constant(false), note: fc.string({ maxLength: 4 }) }),
    fc.record({ name: fc.constant('imagegen'), enabled: fc.boolean() }),
  )
  const isOwnShape = (value: Record<string, unknown>) => (
    value.path === skillPath && value.enabled === false && Object.keys(value).length === 2
  )
  const mentionsImagegen = (value: Record<string, unknown>) => value.path === skillPath || value.name === 'imagegen'

  it('adds an off entry only when nothing mentions imagegen, and keeps every other entry as it was', () => {
    fc.assert(fc.property(fc.array(entry, { maxLength: 6 }), (entries) => {
      const config: Record<string, unknown> = { skills: { config: structuredClone(entries) } }
      const changed = applyCodexImagegenOff(config, codexHome)
      const after = (config.skills as { config: Array<Record<string, unknown>> }).config
      expect(changed).toBe(!entries.some(mentionsImagegen))
      expect(after.slice(0, entries.length)).toEqual(entries)
      expect(after.length).toBe(entries.length + (changed ? 1 : 0))
    }))
  })

  it('removes only entries of its own shape and keeps the rest in order', () => {
    fc.assert(fc.property(fc.array(entry, { maxLength: 6 }), (entries) => {
      const config: Record<string, unknown> = { skills: { config: structuredClone(entries) } }
      const changed = removeCodexImagegenOff(config, codexHome)
      const expected = entries.filter((value) => !isOwnShape(value))
      expect(changed).toBe(expected.length !== entries.length)
      const after = (config.skills as { config?: unknown[] } | undefined)?.config ?? []
      expect(after).toEqual(expected)
    }))
  })
})

describe('syncCodexImagegenForAccount', () => {
  it('turns imagegen off for the account and records that it did', async () => {
    const { codexHome } = await temporaryCodexHome()
    const configPath = path.join(codexHome, 'config.toml')
    await writeFile(configPath, relayConfigText('# mine\n'), 'utf8')

    await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: true })
    const text = await readFile(configPath, 'utf8')
    expect(imagegenOff(text, codexHome)).toBe(true)
    expect(text).toContain('# mine')
    expect(readCodexImagegenOffRecordSync(codexHome)).toBe(true)

    await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: false })
  })

  it('does nothing for the official account', async () => {
    const { codexHome } = await temporaryCodexHome()
    const configPath = path.join(codexHome, 'config.toml')
    await writeFile(configPath, 'model = "gpt-5.5"\n', 'utf8')

    await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: true })).resolves.toEqual({ changed: false })
    expect(await readFile(configPath, 'utf8')).toBe('model = "gpt-5.5"\n')
    expect(fs.existsSync(path.join(codexHome, CODEX_IMAGEGEN_STATE_FILE))).toBe(false)
  })

  it('leaves a missing, empty or unreadable config.toml alone', async () => {
    const { codexHome } = await temporaryCodexHome()
    const configPath = path.join(codexHome, 'config.toml')
    await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: false })
    expect(fs.existsSync(configPath)).toBe(false)

    for (const content of ['', 'model = "gpt-5.5\n', 'skills = "oops"\n']) {
      await writeFile(configPath, content, 'utf8')
      await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: false })
      expect(await readFile(configPath, 'utf8')).toBe(content)
    }
    expect(readCodexImagegenOffRecordSync(codexHome)).toBe(false)
  })

  it('recognises every line of every Xingmang site', async () => {
    for (const site of relaySites) {
      for (const variant of relaySiteProviderBaseUrlVariants(site.id, 'codex')) {
        const { codexHome } = await temporaryCodexHome()
        const configPath = path.join(codexHome, 'config.toml')
        await writeFile(configPath, TOML.stringify(relayConfig(variant.baseUrl)), 'utf8')
        await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: true })
        expect(imagegenOff(await readFile(configPath, 'utf8'), codexHome)).toBe(true)
      }
    }
  })

  it('leaves a Codex config that is not on a Xingmang relay untouched', async () => {
    const { codexHome } = await temporaryCodexHome()
    const configPath = path.join(codexHome, 'config.toml')
    for (const content of [
      // What the packaged smoke writes before the first launch: the customer's own config.
      'model = "smoke-custom"\n\n[profiles.smoke]\nmodel_context_window = 128000\n',
      'model = "gpt-5"\n',
      TOML.stringify(relayConfig('https://api.example.com/v1')),
      TOML.stringify({ ...relayConfig(), model_provider: 'missing' }),
      TOML.stringify({ model: 'gpt-5.5', model_providers: relayConfig().model_providers }),
    ]) {
      await writeFile(configPath, content, 'utf8')
      await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: false })
      expect(await readFile(configPath, 'utf8')).toBe(content)
    }
    expect(fs.existsSync(path.join(codexHome, CODEX_IMAGEGEN_STATE_FILE))).toBe(false)
  })

  it('keeps the customer\'s own imagegen entry and never claims it', async () => {
    const { codexHome } = await temporaryCodexHome()
    const configPath = path.join(codexHome, 'config.toml')
    const skillPath = codexImagegenSkillPath(codexHome)
    for (const content of [
      TOML.stringify({ ...relayConfig(), skills: { config: [{ path: skillPath, enabled: false }] } }),
      TOML.stringify({ ...relayConfig(), skills: { config: [{ path: skillPath, enabled: true }] } }),
      TOML.stringify({ ...relayConfig(), skills: { config: [{ name: 'imagegen', enabled: true }] } }),
    ]) {
      await writeFile(configPath, content, 'utf8')
      await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: false })
      expect(await readFile(configPath, 'utf8')).toBe(content)
      expect(readCodexImagegenOffRecordSync(codexHome)).toBe(false)
    }
  })

  it('hands imagegen over to the customer once they switch it on explicitly', async () => {
    const { codexHome } = await temporaryCodexHome()
    const configPath = path.join(codexHome, 'config.toml')
    await writeFile(configPath, relayConfigText(), 'utf8')
    await syncCodexImagegenForAccount({ codexHome, officialCodex: false })

    // What the skills page in this app writes when the customer switches imagegen on.
    const switchedOn = TOML.stringify({ ...relayConfig(), skills: { config: [{ path: codexImagegenSkillPath(codexHome), enabled: true }] } })
    await writeFile(configPath, switchedOn, 'utf8')

    await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: false })
    expect(await readFile(configPath, 'utf8')).toBe(switchedOn)
    expect(readCodexImagegenOffRecordSync(codexHome)).toBe(false)
  })

  it('turns imagegen off again after its entry disappeared, because it cannot work on the account', async () => {
    const { codexHome } = await temporaryCodexHome()
    const configPath = path.join(codexHome, 'config.toml')
    await writeFile(configPath, relayConfigText(), 'utf8')
    await syncCodexImagegenForAccount({ codexHome, officialCodex: false })
    // Codex's own skills page switches a skill on by deleting its entry; a reset rebuilds the file.
    await writeFile(configPath, relayConfigText(), 'utf8')

    await expect(syncCodexImagegenForAccount({ codexHome, officialCodex: false })).resolves.toEqual({ changed: true })
    expect(imagegenOff(await readFile(configPath, 'utf8'), codexHome)).toBe(true)
  })

  it('treats an unreadable record as not its own', async () => {
    const { codexHome } = await temporaryCodexHome()
    for (const content of ['', 'nope', '{"version":2,"offByXingmang":true}', '{"version":1,"offByXingmang":"yes"}']) {
      await writeFile(path.join(codexHome, CODEX_IMAGEGEN_STATE_FILE), content, 'utf8')
      expect(readCodexImagegenOffRecordSync(codexHome)).toBe(false)
    }
  })
})

// These drive the real account switches in config-files.ts, which swap whole Codex configs and keep
// the other side in xingmang-config-relay.toml / xingmang-config-chatgpt.toml, then sync the way
// official-credential-service does right after each switch.
describe('codex-builtin-imagegen across Codex account switches', () => {
  async function codexAccounts() {
    const { userHome, codexHome } = await temporaryCodexHome()
    const roots = { userHome, codexHome }
    const paths = codexConfigSnapshotPaths(roots)
    const imagesSkillPath = resolveXingmangAiCodexSkillPath(userHome)
    async function sync(officialCodex: boolean): Promise<void> {
      await syncXingmangAiSkillCodexAvailability({ userHome, officialCodex, configPath: paths.active })
      await syncCodexImagegenForAccount({ codexHome, officialCodex })
    }
    return {
      codexHome,
      paths,
      async imagegenOff(file = paths.active): Promise<boolean> {
        return imagegenOff(await readFile(file, 'utf8'), codexHome)
      },
      async imagesOff(file = paths.active): Promise<boolean> {
        return skillEntries(await readFile(file, 'utf8')).some((entry) => (
          path.resolve(entry.path ?? '') === imagesSkillPath && entry.enabled === false
        ))
      },
      async useChatGptBeforeXingmang(content = 'model = "gpt-5"\n') {
        await writeFile(paths.active, content, 'utf8')
      },
      async toXingmang(mode: 'merge' | 'reset' = 'merge') {
        saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', mode, roots, {}, providerBaseUrls)
        await sync(false)
      },
      async toChatGpt(mode: 'merge' | 'reset' = 'merge') {
        switchProviderToOfficialAccount('codex', roots, {}, providerBaseUrls, mode)
        await sync(true)
      },
      async customerTurnsImagegenOff() {
        const parsed = TOML.parse(await readFile(paths.active, 'utf8'))
        applyCodexImagegenOff(parsed, codexHome)
        await writeFile(paths.active, TOML.stringify(parsed), 'utf8')
      },
    }
  }

  it('switches imagegen and the images skill over on every round trip', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.toXingmang()

    for (let round = 0; round < 2; round += 1) {
      expect(await accounts.imagegenOff()).toBe(true)
      expect(await accounts.imagesOff()).toBe(false)

      await accounts.toChatGpt()
      expect(await accounts.imagegenOff()).toBe(false)
      expect(await accounts.imagesOff()).toBe(true)

      await accounts.toXingmang()
    }
  })

  it('does not carry its off into the first ChatGPT config made from the account config', async () => {
    const accounts = await codexAccounts()
    await accounts.toXingmang('reset')
    expect(await accounts.imagegenOff()).toBe(true)

    await accounts.toChatGpt()
    expect(await accounts.imagegenOff()).toBe(false)
    expect(fs.existsSync(accounts.paths.chatgpt) && await accounts.imagegenOff(accounts.paths.chatgpt)).toBe(false)

    await accounts.toXingmang()
    expect(await accounts.imagegenOff()).toBe(true)
  })

  it('keeps its off out of the ChatGPT copy saved by a later save on the account', async () => {
    const accounts = await codexAccounts()
    await accounts.toXingmang('reset')
    // A second save with no ChatGPT copy yet stores the current account config as that copy.
    await accounts.toXingmang()
    expect(fs.existsSync(accounts.paths.chatgpt)).toBe(true)
    expect(await accounts.imagegenOff(accounts.paths.chatgpt)).toBe(false)
  })

  it('turns imagegen off again after an account reset', async () => {
    const accounts = await codexAccounts()
    await accounts.toXingmang()
    await accounts.toXingmang('reset')
    expect(await accounts.imagegenOff()).toBe(true)
  })

  it('keeps the off a customer set on ChatGPT through round trips', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.toXingmang()
    await accounts.toChatGpt()
    await accounts.customerTurnsImagegenOff()

    for (let round = 0; round < 2; round += 1) {
      await accounts.toXingmang()
      expect(await accounts.imagegenOff()).toBe(true)
      await accounts.toChatGpt()
      expect(await accounts.imagegenOff()).toBe(true)
    }
  })

  it('keeps an off the customer had before Xingmang turned anything off when making the first ChatGPT config', async () => {
    const accounts = await codexAccounts()
    await accounts.toXingmang('reset')
    // Written before this version ever ran: no record says it is Xingmang's.
    await rm(path.join(accounts.codexHome, CODEX_IMAGEGEN_STATE_FILE))

    await accounts.toChatGpt()
    expect(await accounts.imagegenOff()).toBe(true)
  })
})
