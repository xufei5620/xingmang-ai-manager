import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import * as TOML from '@iarna/toml'
import { IMAGE_GROUP_MODEL_ORDER, IMAGE_SKILL_GROUP_NAMES } from './ai-chat-protocol'
import { managedCliKeyProfiles, providerBaseUrls } from './catalog'
import { codexImagegenSkillPath } from './codex-builtin-imagegen'
import { writeCodexDesktopLocale } from './codex-desktop-locale'
import { classifyCodexConfigProfile, codexConfigSnapshotPaths, saveProviderConfig, switchProviderToOfficialAccount } from './config-files'
import { managedKeyDigest, type ManagedSkillKeys, type StoredManagedCliKey } from './managed-cli-key-store'
import { NewApiSessionChangedError } from './new-api-client'
import { RealmAccountError } from './realm-account'
import type { RelayBackendClient } from './relay-backend'
import {
  BUNDLED_SKILL_NAME_LINE,
  GEMINI_IMAGE_MODEL_PATTERN,
  GROK_IMAGE_MODEL_PATTERN,
  OPENAI_IMAGE_MODEL_PATTERN,
  XINGMANG_AI_BUNDLED_FILES,
  XINGMANG_AI_CODEX_SKILL_STATE_FILE,
  XINGMANG_AI_CONFIG_FILE,
  XINGMANG_AI_MANAGED_MANIFEST_FILE,
  XINGMANG_AI_DEFAULT_BASE_URL,
  XINGMANG_AI_DEFAULT_IMAGE_MODEL,
  XINGMANG_AI_IMAGE_MODEL_FALLBACKS,
  XINGMANG_AI_IMAGE_MODEL_PREFERENCE,
  XINGMANG_AI_LAUNCHER_FILE,
  XINGMANG_AI_LEGACY_SKILL_DIRECTORY,
  XINGMANG_AI_NODE_PATH_FILE,
  XINGMANG_AI_SKILL_BACKUP_SUFFIX,
  XINGMANG_AI_SKILL_DIRECTORY,
  XINGMANG_AI_SKILL_KEY_NAME,
  XINGMANG_IMAGE_MCP_NO_NODE_WARNING,
  HISTORY_IMAGE_SKILL_GROUP_NAMES,
  adoptRestoredXingmangAiSkillOff,
  applyXingmangAiSkillEnabledFlag,
  assertBundledXingmangAiSkill,
  buildXingmangAiSkillConfig,
  buildXingmangAiSkillLauncher,
  clearXingmangAiSkillSecrets,
  followXingmangAiSkillRoute,
  type XingmangAiSkillRouteAccount,
  describeImageMcpWarnings,
  describeXingmangAiSkillStaleCopy,
  inspectXingmangAiSkillKeyIds,
  inspectXingmangAiSkillStaleCopies,
  readInstalledXingmangAiSkillKeyIds,
  parseXingmangAiSkillConfig,
  publicXingmangAiSkillConfig,
  installXingmangAiSkillFiles,
  isXingmangAiSkillInstalled,
  moveLegacyXingmangAiSkillCodexEntries,
  resolveXingmangAiBundledSkillRoot,
  resolveXingmangAiCodexSkillPath,
  resolveXingmangAiSkillDirectories,
  selectHistoryImageSkillGroup,
  selectImageSkillGroup,
  selectXingmangAiImageModel,
  selectXingmangAiImageModels,
  syncXingmangAiSkill,
  syncXingmangAiSkillCodexAvailability,
  updateStaleXingmangAiSkillCopies,
  xingmangAiSkillStaleFingerprint,
} from './xingmang-ai-skill'

const bundledRoot = resolveXingmangAiBundledSkillRoot(path.resolve(__dirname, '..'))
const temporaryRoots: string[] = []

async function temporaryHome(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xingmang-ai-skill-'))
  temporaryRoots.push(root)
  return root
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function loggedInAccount(options: {
  groups?: Array<{ name: string }>
  provision?: ReturnType<typeof vi.fn>
} = {}) {
  const provisionCliKey = options.provision ?? vi.fn(async (input: { name?: string; group?: string } = {}) => {
    const image = input.name === XINGMANG_AI_SKILL_KEY_NAME
      || input.group === IMAGE_SKILL_GROUP_NAMES[0]
      || input.group === '生图分组'
    return {
      id: image ? 42 : 7,
      name: input.name ?? 'generated',
      key: image ? 'sk-test-image-group-secret-12345678' : 'sk-test-codex-group-secret-12345678',
    }
  })
  return {
    accountService: {
      getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: 9 } })),
      listUsableGroups: vi.fn(async () => options.groups ?? [
        { name: 'GPT' },
        { name: IMAGE_SKILL_GROUP_NAMES[0] },
      ]),
      provisionCliKey,
    } as unknown as Pick<RelayBackendClient, 'getSessionState' | 'listUsableGroups' | 'provisionCliKey'>,
    provisionCliKey,
  }
}

// 历史账号（Sub2API）：分组带平台，一个接 Codex、一个出图。
function historicalAccount(options: { groups?: Array<{ name: string; platform?: string }> } = {}) {
  const account = loggedInAccount({
    groups: options.groups ?? [
      { name: 'Codex_pro', platform: 'openai' },
      { name: 'GPT-image2', platform: 'openai' },
    ],
  })
  Object.assign(account.accountService, { getActiveSiteId: () => 'solov-api' as const })
  return account
}

async function readInstalledConfig(userHome: string, rootIndex = 0): Promise<string> {
  const directory = resolveXingmangAiSkillDirectories(userHome)[rootIndex]
  return readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8')
}

// 我们装的文件夹带着清单；只有 config.json、没有清单的 images 是客户自己的技能。
async function seedOwnedSkillDirectory(userHome: string): Promise<string> {
  const directory = resolveXingmangAiSkillDirectories(userHome)[0]
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE), '{"version":1,"files":{}}\n', 'utf8')
  return directory
}

// 不用 fs.cpSync：Windows CI（Node 22）上往「星芒AI」这种非 ASCII 路径拷，拷完目标里没有文件，
// 跑这个文件的测试进程还中途退出了。改用 promise 版逐个文件拷。
async function copyDirectory(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name)
    const target = path.join(to, entry.name)
    if (entry.isDirectory()) await copyDirectory(source, target)
    else await copyFile(source, target)
  }
}

async function seedOptionalToolHomes(userHome: string): Promise<void> {
  await mkdir(path.join(userHome, '.claude'), { recursive: true })
  await mkdir(path.join(userHome, '.grok'), { recursive: true })
}

describe('xingmang-ai-skill', () => {
  it('prefers the current image group name over the legacy alias', () => {
    expect(selectImageSkillGroup([
      { name: '生图分组' },
      { name: '图片模型' },
    ])).toBe('图片模型')
  })

  it('falls back to the legacy image group when that is the only usable one', () => {
    expect(selectImageSkillGroup([{ name: '生图分组' }])).toBe('生图分组')
  })

  it('returns null when the account cannot use any image group', () => {
    expect(selectImageSkillGroup([{ name: 'GPT' }])).toBeNull()
  })

  it('accepts the openai alias used by older image groups', () => {
    expect(selectImageSkillGroup([{ name: 'openai' }])).toBe('openai')
  })

  it('matches a renamed 图片中转 group without treating video groups as image groups', () => {
    expect(selectImageSkillGroup([
      { name: '视频模型' },
      { name: '图片模型中转' },
    ])).toBe('图片模型中转')
  })

  it('picks the history image group by its known name, else the one OpenAI group that is plainly for images', () => {
    expect(HISTORY_IMAGE_SKILL_GROUP_NAMES).toEqual(['GPT-image2'])
    expect(selectHistoryImageSkillGroup([
      { name: 'Codex_pro', platform: 'openai' },
      { name: 'GPT-image2', platform: 'openai' },
      { name: '图片高速', platform: 'openai' },
    ])).toBe('GPT-image2')
    expect(selectHistoryImageSkillGroup([
      { name: 'Codex_pro', platform: 'openai' },
      { name: ' 图片模型 ', platform: 'OpenAI' },
    ])).toBe('图片模型')
  })

  it('does not guess a history image group from other platforms, video groups, duplicates or several candidates', () => {
    expect(selectHistoryImageSkillGroup([{ name: 'Codex_pro', platform: 'openai' }])).toBeNull()
    expect(selectHistoryImageSkillGroup([{ name: 'Gemini-image', platform: 'gemini' }])).toBeNull()
    expect(selectHistoryImageSkillGroup([{ name: '图片模型' }])).toBeNull()
    expect(selectHistoryImageSkillGroup([{ name: 'image-video', platform: 'openai' }])).toBeNull()
    expect(selectHistoryImageSkillGroup([
      { name: 'image-a', platform: 'openai' },
      { name: 'image-b', platform: 'openai' },
    ])).toBeNull()
    // Two groups both named GPT-image2 cannot be told apart, by name or by the fallback detection.
    expect(selectHistoryImageSkillGroup([
      { name: 'GPT-image2', platform: 'openai' },
      { name: 'GPT-image2', platform: 'openai' },
    ])).toBeNull()
  })

  it('reads the unsupported mark only from a config that carries no key', () => {
    const base = { baseUrl: 'https://api.solov.cc', group: 'GPT-image2' }
    expect(parseXingmangAiSkillConfig({ ...base, unsupported: true }).unsupported).toBe(true)
    expect(parseXingmangAiSkillConfig({ ...base, unsupported: 'true' }).unsupported).toBeUndefined()
    expect(parseXingmangAiSkillConfig({ ...base, unsupported: true, apiKey: 'sk-test-image-group-secret-12345678' }).unsupported)
      .toBeUndefined()
  })

  it('picks the newest OpenAI image model the account can use', () => {
    expect(selectXingmangAiImageModel(['gpt-5.5', 'gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.6-flare'])).toBe('gpt-image-2.6-flare')
    expect(selectXingmangAiImageModel(['gpt-5.5', 'gpt-image-2', 'gpt-image-2.5-flare'])).toBe('gpt-image-2.5-flare')
    expect(selectXingmangAiImageModel(['gpt-image-2', 'gemini-3.1-flash-image'])).toBe('gpt-image-2')
    // Sunburst is slower and meant for careful edits: never the default while GPT Image 2 is there.
    expect(selectXingmangAiImageModel(['gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst', 'gpt-image-2'])).toBe(XINGMANG_AI_DEFAULT_IMAGE_MODEL)
  })

  it('orders every listed default model so a failed default falls through to the next one the account has', () => {
    expect(selectXingmangAiImageModels([
      'gpt-image-2.5-sunburst', 'gpt-image-2', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.6-flare', 'gpt-5.5',
    ])).toEqual(['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'gpt-image-2', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst'])
    // Models the account does not list never enter the chain, so the script does not burn a request on them.
    expect(selectXingmangAiImageModels(['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'])).toEqual(['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst'])
  })

  it('falls back to another listed model the drawing script accepts instead of an absent gpt-image-2', () => {
    expect(selectXingmangAiImageModel(['gpt-image-1', 'gpt-image-2.5-sunburst'])).toBe('gpt-image-2.5-sunburst')
    expect(selectXingmangAiImageModel(['gpt-image-1', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst'])).toBe('gpt-image-2.6-sunburst')
    // Names outside the default chain, such as the retired gpt-image-1 and 1.5 an account might still
    // list, never become the automatic pick.
    expect(selectXingmangAiImageModel([' gpt-image-1 ', 'gpt-image-1.5'])).toBeNull()
    expect(selectXingmangAiImageModel(['gpt-image-1.5', 'gpt-image-3', 'gemini-3.1-flash-image'])).toBeNull()
    expect(selectXingmangAiImageModel([])).toBeNull()
  })

  it('keeps the AI chat image order in step with the drawing default chain', () => {
    expect(IMAGE_GROUP_MODEL_ORDER.slice(0, XINGMANG_AI_IMAGE_MODEL_PREFERENCE.length + XINGMANG_AI_IMAGE_MODEL_FALLBACKS.length))
      .toEqual([...XINGMANG_AI_IMAGE_MODEL_PREFERENCE, ...XINGMANG_AI_IMAGE_MODEL_FALLBACKS])
    expect(IMAGE_GROUP_MODEL_ORDER).not.toContain('gpt-image-1')
  })

  it('recognizes image models with the same rules as both bundled drawing scripts', async () => {
    // A narrower script rule silently swapped models the desktop app wrote back to gpt-image-2 (#1059).
    for (const file of ['mcp-server.mjs', 'generate.mjs']) {
      const script = await readFile(path.join(bundledRoot, 'scripts', file), 'utf8')
      for (const pattern of [OPENAI_IMAGE_MODEL_PATTERN, GEMINI_IMAGE_MODEL_PATTERN, GROK_IMAGE_MODEL_PATTERN]) {
        expect(script, file).toContain(`/${pattern.source}/${pattern.flags}`)
      }
      expect(script, file).not.toContain('ALLOWED_MODELS')
    }
    for (const model of [...XINGMANG_AI_IMAGE_MODEL_PREFERENCE, ...XINGMANG_AI_IMAGE_MODEL_FALLBACKS, 'gpt-image-3']) {
      expect(OPENAI_IMAGE_MODEL_PATTERN.test(model), model).toBe(true)
    }
    for (const model of ['nano-banana-2', 'nano-banana-pro', 'gemini-3.1-flash-image', 'gemini-3-pro-image', 'gemini-3-pro-image-preview', 'nano-banana-3', 'nano-banana-2.1', 'gemini-nano-banana-3', 'gemini-nano-banana-2.1']) {
      expect(GEMINI_IMAGE_MODEL_PATTERN.test(model), model).toBe(true)
    }
    for (const model of ['gemini-3.1-pro', 'gemini-image', 'nano-banana-', 'nano-banana-2/../x', 'gemini-3.1-flash-image:generateContent', 'gemini-nano-banana-', 'gemini-nano-banana-3/../x']) {
      expect(GEMINI_IMAGE_MODEL_PATTERN.test(model), model).toBe(false)
    }
    for (const model of ['grok-imagine-image', 'grok-imagine-image-2.0', 'grok-imagine-image-quality']) {
      expect(GROK_IMAGE_MODEL_PATTERN.test(model), model).toBe(true)
    }
    expect(GROK_IMAGE_MODEL_PATTERN.test('grok-imagine-video')).toBe(false)
  })

  it('keeps an OpenAI image model in the config and drops anything else', () => {
    const base = { baseUrl: XINGMANG_AI_DEFAULT_BASE_URL, group: IMAGE_SKILL_GROUP_NAMES[0] }
    expect(parseXingmangAiSkillConfig({ ...base, model: ' gpt-image-2.5-flare ' }).model).toBe('gpt-image-2.5-flare')
    expect(parseXingmangAiSkillConfig({ ...base, model: 'jimeng_high_aes_general_v21_L' }).model).toBeUndefined()
    expect(parseXingmangAiSkillConfig({ ...base, model: 'nano-banana-2' }).model).toBeUndefined()
    expect(parseXingmangAiSkillConfig({ ...base, model: 42 }).model).toBeUndefined()
  })

  it('keeps an app version in the config and drops anything that is not one', () => {
    const base = { baseUrl: XINGMANG_AI_DEFAULT_BASE_URL, group: IMAGE_SKILL_GROUP_NAMES[0] }
    expect(parseXingmangAiSkillConfig({ ...base, clientVersion: '0.2.25' }).clientVersion).toBe('0.2.25')
    expect(parseXingmangAiSkillConfig({ ...base, clientVersion: '0.2.26-beta.1' }).clientVersion).toBe('0.2.26-beta.1')
    // The scripts put this value into a request header, so a line break or a space never gets through.
    for (const clientVersion of ['latest', ' 0.2.25', '0.2.25\r\nx-injected: yes', '0.2', 25, null]) {
      expect(parseXingmangAiSkillConfig({ ...base, clientVersion }).clientVersion).toBeUndefined()
    }
    expect(buildXingmangAiSkillConfig({ ...base, clientVersion: '0.2.25' })).toContain('"clientVersion": "0.2.25"')
    expect(buildXingmangAiSkillConfig(base)).not.toContain('clientVersion')
  })

  it('keeps the fallback chain as listed OpenAI models only and drops it without a default model', () => {
    const base = { baseUrl: XINGMANG_AI_DEFAULT_BASE_URL, group: IMAGE_SKILL_GROUP_NAMES[0] }
    expect(parseXingmangAiSkillConfig({
      ...base,
      model: 'gpt-image-2.6-flare',
      fallbackModels: [' gpt-image-2.5-flare ', 'gpt-image-2.6-flare', 'nano-banana-2', 7, 'gpt-image-2', 'gpt-image-2'],
    }).fallbackModels).toEqual(['gpt-image-2.5-flare', 'gpt-image-2'])
    // An empty list is a real answer: the account has nothing else, so the script must not try gpt-image-2.
    expect(parseXingmangAiSkillConfig({ ...base, model: 'gpt-image-2.6-flare', fallbackModels: [] }).fallbackModels).toEqual([])
    expect(parseXingmangAiSkillConfig({ ...base, model: 'gpt-image-2.6-flare' })).not.toHaveProperty('fallbackModels')
    expect(parseXingmangAiSkillConfig({ ...base, model: 'gpt-image-2.6-flare', fallbackModels: 'gpt-image-2' })).not.toHaveProperty('fallbackModels')
    expect(parseXingmangAiSkillConfig({ ...base, fallbackModels: ['gpt-image-2'] })).not.toHaveProperty('fallbackModels')
  })

  it('omits both API keys from the renderer-safe config view', () => {
    const config = parseXingmangAiSkillConfig({
      baseUrl: XINGMANG_AI_DEFAULT_BASE_URL,
      group: IMAGE_SKILL_GROUP_NAMES[0],
      keyId: 3,
      keyName: XINGMANG_AI_SKILL_KEY_NAME,
      apiKey: 'sk-test-image-group-secret-12345678',
      codexGroup: managedCliKeyProfiles.codex.group,
      codexApiKey: 'sk-test-codex-group-secret-12345678',
    })
    expect(publicXingmangAiSkillConfig(config)).toEqual({
      baseUrl: XINGMANG_AI_DEFAULT_BASE_URL,
      group: IMAGE_SKILL_GROUP_NAMES[0],
      keyId: 3,
      keyName: XINGMANG_AI_SKILL_KEY_NAME,
      codexGroup: managedCliKeyProfiles.codex.group,
    })
    expect(JSON.stringify(publicXingmangAiSkillConfig(config))).not.toContain('sk-')
  })

  it('rejects a config that embeds credentials in the base URL', () => {
    expect(() => parseXingmangAiSkillConfig({
      baseUrl: 'https://user:pass@xm.solov.cc',
      group: IMAGE_SKILL_GROUP_NAMES[0],
    })).toThrow('不能内嵌凭据')
  })

  it('ships a bundled template without secrets or environment-variable setup', () => {
    assertBundledXingmangAiSkill(bundledRoot)
    expect(buildXingmangAiSkillConfig({
      baseUrl: XINGMANG_AI_DEFAULT_BASE_URL,
      group: IMAGE_SKILL_GROUP_NAMES[0],
    })).not.toContain('sk-')
  })

  it('installs skill files on first launch without a login or config.json', async () => {
    const userHome = await temporaryHome()
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
      installed: 1,
      warnings: [],
    })
    expect(resolveXingmangAiSkillDirectories(userHome)).toEqual([
      path.join(userHome, '.agents', 'skills', XINGMANG_AI_SKILL_DIRECTORY),
    ])
    await expect(readFile(
      path.join(userHome, '.agents', 'skills', XINGMANG_AI_SKILL_DIRECTORY, 'SKILL.md'),
      'utf8',
    )).resolves.toContain('name: images')
    await expect(readFile(
      path.join(userHome, '.agents', 'skills', XINGMANG_AI_SKILL_DIRECTORY, XINGMANG_AI_CONFIG_FILE),
      'utf8',
    )).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(path.join(userHome, '.claude'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(path.join(userHome, '.grok'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('also copies the skill into Claude and Grok homes that already exist', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
      installed: 3,
      warnings: [],
    })
    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      expect(await readFile(path.join(directory, 'SKILL.md'), 'utf8')).toContain('name: images')
    }
  })

  it('switches the Codex skill only once the config write queue it is handed gets to it', async () => {
    const userHome = await temporaryHome()
    const configPath = path.join(userHome, '.codex', 'config.toml')
    await mkdir(path.dirname(configPath), { recursive: true })
    await writeFile(configPath, 'model = "gpt-5.4"\n', 'utf8')
    let release!: () => void
    const busy = new Promise<void>((resolve) => { release = resolve })
    let entered!: () => void
    const queuedUp = new Promise<void>((resolve) => { entered = resolve })
    let queued = 0
    async function serializeConfigWrite<T>(operation: () => Promise<T>): Promise<T> {
      queued += 1
      entered()
      await busy
      return operation()
    }

    const installing = installXingmangAiSkillFiles(bundledRoot, userHome, { officialCodex: true, serializeConfigWrite })
    // Wait for the switch to reach the queue, not for a fixed second: copying the
    // skill into every tool home first can take longer than that on a busy
    // Windows runner (#1162). An install that settles first fails here with its
    // own error instead of waiting on a queue it never reached.
    await Promise.race([queuedUp, installing.then(() => {
      throw new Error('the install finished without handing the switch to the config write queue')
    })])
    expect(queued).toBe(1)
    // A save holding the queue must still find config.toml as it left it (#1061 item 1).
    expect(await readFile(configPath, 'utf8')).toBe('model = "gpt-5.4"\n')
    release()

    await expect(installing).resolves.toMatchObject({ warnings: [] })
    expect(TOML.parse(await readFile(configPath, 'utf8'))).toMatchObject({
      skills: { config: [{ path: resolveXingmangAiCodexSkillPath(userHome), enabled: false }] },
    })
  })

  it('skips directories whose bundled files already match the template', async () => {
    const userHome = await temporaryHome()
    await installXingmangAiSkillFiles(bundledRoot, userHome)
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
      installed: 0,
      warnings: [],
    })
  })

  it('updates a managed image server to the current site at startup but preserves edits', async () => {
    const userHome = await temporaryHome()
    const priorBundle = await temporaryHome()
    await copyDirectory(bundledRoot, priorBundle)
    const relative = path.join('scripts', 'mcp-server.mjs')
    const previous = await readFile(path.join(priorBundle, relative), 'utf8')
    const shared = previous.replace(/const ALLOWED_RELAY_ORIGINS = new Set\(\[[\s\S]*?\]\)/, [
      'const ALLOWED_RELAY_ORIGINS = new Set([',
      "  'https://xm.solov.cc',", "  'https://api.solov.cc',",
      "  'https://xm-direct.solov.cc',", "  'https://api-direct.solov.cc',",
      '])',
    ].join('\n'))
    await writeFile(path.join(priorBundle, relative), shared)
    await mkdir(path.join(userHome, '.claude'))
    await installXingmangAiSkillFiles(priorBundle, userHome)
    const [managed, customized] = resolveXingmangAiSkillDirectories(userHome)
    const edited = shared + '\n// customer edit\n'
    await writeFile(path.join(customized, relative), edited)

    const result = await installXingmangAiSkillFiles(bundledRoot, userHome)
    expect(result.warnings).toEqual([])
    const current = await readFile(path.join(managed, relative), 'utf8')
    expect(current).not.toMatch(/https:\/\/api(?:-direct)?\.solov\.cc/)
    expect(current).toBe(await readFile(path.join(bundledRoot, relative), 'utf8'))
    expect(await readFile(path.join(customized, relative), 'utf8')).toBe(edited)
    expect(result.staleCopies).toEqual([{ directory: customized, kind: 'modified', files: ['scripts/mcp-server.mjs'] }])
    expect((await installXingmangAiSkillFiles(bundledRoot, userHome)).installed).toBe(0)
  })

  it('keeps a user-edited skill file and still writes missing official files', async () => {
    const userHome = await temporaryHome()
    await installXingmangAiSkillFiles(bundledRoot, userHome)
    const directory = resolveXingmangAiSkillDirectories(userHome)[0]
    const customized = `${await readFile(path.join(directory, 'SKILL.md'), 'utf8')}\n用户自定义说明\n`
    await writeFile(path.join(directory, 'SKILL.md'), customized, 'utf8')
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
      installed: 0,
      warnings: [],
      // Left as the user wrote it, and reported so the home page can offer the update.
      staleCopies: [{ directory, kind: 'modified', files: ['SKILL.md'] }],
    })
    expect(await readFile(path.join(directory, 'SKILL.md'), 'utf8')).toBe(customized)
  })

  it('refreshes an official skill file that still matches the last managed copy', async () => {
    const userHome = await temporaryHome()
    await installXingmangAiSkillFiles(bundledRoot, userHome)
    const directory = resolveXingmangAiSkillDirectories(userHome)[0]
    const stale = '// previous-official\n'
    await writeFile(path.join(directory, 'scripts', 'generate.mjs'), stale, 'utf8')
    const manifest = JSON.parse(await readFile(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE), 'utf8')) as {
      version: 1
      files: Record<string, string>
    }
    manifest.files['scripts/generate.mjs'] = createHash('sha256').update(stale, 'utf8').digest('hex')
    await writeFile(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
      installed: 1,
      warnings: [],
    })
    expect(await readFile(path.join(directory, 'scripts', 'generate.mjs'), 'utf8')).toContain('codexApiKey')
  })

  it('adds the helper scripts to a skill an earlier version installed without them', async () => {
    // 0.2.24 shipped no image-preview.mjs, and nothing before 0.2.25 shipped the files that fetch a
    // picture by its link and that check and shrink reference pictures before the upload (the JPEG
    // decoder among them is third-party and comes with its licence). The scripts load them when they
    // need them, so an upgrade has to bring them along and leave everything else alone.
    const helpers = [
      'image-download.mjs',
      'image-preview.mjs',
      'jpeg-js-LICENSE.txt',
      'jpeg-js-decoder.cjs',
      'reference-images.mjs',
      'reference-shrink.mjs',
    ]
    const userHome = await temporaryHome()
    await installXingmangAiSkillFiles(bundledRoot, userHome)
    const directory = resolveXingmangAiSkillDirectories(userHome)[0]
    const manifestPath = path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { version: 1; files: Record<string, string> }
    for (const name of helpers) {
      expect(manifest.files[`scripts/${name}`]).toMatch(/^[a-f0-9]{64}$/)
      await rm(path.join(directory, 'scripts', name))
      delete manifest.files[`scripts/${name}`]
    }
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    expect(isXingmangAiSkillInstalled(directory)).toBe(false)

    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({ installed: 1, warnings: [] })

    for (const name of helpers) {
      expect(await readFile(path.join(directory, 'scripts', name), 'utf8'))
        .toBe(await readFile(path.join(bundledRoot, 'scripts', name), 'utf8'))
    }
    expect(isXingmangAiSkillInstalled(directory)).toBe(true)
  })

  it('only fills missing files when a previous install is incomplete', async () => {
    const userHome = await temporaryHome()
    const directory = await seedOwnedSkillDirectory(userHome)
    await mkdir(path.join(directory, 'scripts'), { recursive: true })
    await writeFile(path.join(directory, 'SKILL.md'), '---\nname: partial\n---\n', 'utf8')
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
      installed: 1,
      warnings: [],
      staleCopies: [{ directory, kind: 'modified', files: ['SKILL.md'] }],
    })
    expect(await readFile(path.join(directory, 'SKILL.md'), 'utf8')).toContain('name: partial')
    expect(await readFile(path.join(directory, 'references.md'), 'utf8')).toContain('生图接口说明')
  })

  it('prefers packaged extraResources and falls back to the app path', async () => {
    const root = await temporaryHome()
    const resourcesSkill = path.join(root, 'resources', 'bundled-skills', 'xingmang-ai')
    const asarSkill = path.join(root, 'asar', 'bundled-skills', 'xingmang-ai')
    await mkdir(resourcesSkill, { recursive: true })
    await writeFile(path.join(resourcesSkill, 'SKILL.md'), 'resources', 'utf8')
    expect(resolveXingmangAiBundledSkillRoot(path.join(root, 'asar'), {
      packaged: true,
      resourcesPath: path.join(root, 'resources'),
    })).toBe(resourcesSkill)

    await mkdir(asarSkill, { recursive: true })
    await writeFile(path.join(asarSkill, 'SKILL.md'), 'asar', 'utf8')
    expect(resolveXingmangAiBundledSkillRoot(path.join(root, 'asar'), {
      packaged: true,
      resourcesPath: path.join(root, 'missing-resources'),
    })).toBe(asarSkill)
  })

  it('provisions a missing image-group key and writes it into every user skill config', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const { accountService, provisionCliKey } = loggedInAccount()

    const result = await syncXingmangAiSkill({
      accountService,
      bundledRoot,
      userHome,
    })

    expect(result).toEqual({
      ready: true,
      group: '图片模型',
      installed: 3,
      configured: 3,
    })
    expect(provisionCliKey).toHaveBeenCalledWith({
      name: managedCliKeyProfiles.codex.keyName,
      group: managedCliKeyProfiles.codex.group,
    })
    expect(provisionCliKey).toHaveBeenCalledWith({
      name: XINGMANG_AI_SKILL_KEY_NAME,
      group: '图片模型',
    })

    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      const parsed = parseXingmangAiSkillConfig(JSON.parse(await readFile(
        path.join(directory, XINGMANG_AI_CONFIG_FILE),
        'utf8',
      )))
      expect(parsed.apiKey).toBe('sk-test-image-group-secret-12345678')
      expect(parsed.codexApiKey).toBe('sk-test-codex-group-secret-12345678')
      expect(parsed.group).toBe('图片模型')
      expect(parsed.codexGroup).toBe(managedCliKeyProfiles.codex.group)
      expect(await readFile(path.join(directory, 'SKILL.md'), 'utf8')).toContain('name: images')
      expect(path.basename(directory)).toBe(XINGMANG_AI_SKILL_DIRECTORY)
    }
  })

  it('writes the app version it is handed into every skill config and leaves it out otherwise', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    await syncXingmangAiSkill({ accountService: loggedInAccount().accountService, bundledRoot, userHome, clientVersion: '0.2.25' })
    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      expect(JSON.parse(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8')).clientVersion).toBe('0.2.25')
    }
    // The next version rewrites it at its own login sync.
    await syncXingmangAiSkill({ accountService: loggedInAccount().accountService, bundledRoot, userHome, clientVersion: '0.2.26' })
    expect(JSON.parse(await readInstalledConfig(userHome)).clientVersion).toBe('0.2.26')

    const other = await temporaryHome()
    await syncXingmangAiSkill({ accountService: loggedInAccount().accountService, bundledRoot, userHome: other })
    expect(await readInstalledConfig(other)).not.toContain('clientVersion')
  })

  it('registers the image tool from a directory whose config was just written', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const syncImageMcp = vi.fn(async (_input: { skillDirectory: string; officialCodex: boolean }) => ['grok：配置读不懂'])

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, syncImageMcp, imageMcpRetryDelayMs: 0 })

    const shared = resolveXingmangAiSkillDirectories(userHome)[0]
    expect(syncImageMcp).toHaveBeenCalledWith({ skillDirectory: shared, officialCodex: false })
    expect(await readFile(path.join(shared, 'scripts', 'mcp-server.mjs'), 'utf8')).toContain('generate_image')
    expect(result.directoryWarnings).toEqual(['images 工具未登记：grok：配置读不懂'])
    expect(result.imageMcpWarnings).toEqual(['grok：配置读不懂'])
    expect(result.ready).toBe(true)
  })

  it('retries the image tool registration once before reporting it', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const syncImageMcp = vi.fn(async (_input: { skillDirectory: string; officialCodex: boolean }) => [] as string[])
    syncImageMcp.mockRejectedValueOnce(new Error('EBUSY: resource busy or locked'))

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, syncImageMcp, imageMcpRetryDelayMs: 0 })

    expect(syncImageMcp).toHaveBeenCalledTimes(2)
    expect(result.directoryWarnings).toBeUndefined()
    expect(result.imageMcpWarnings).toBeUndefined()
  })

  // 「星芒画图 skill 优化需求」A4：首页那句「画图工具已安装至…」要知道这一次才登记上的是哪几家。
  it('passes on the tools the image tool was registered in for the first time, across the retry too', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const syncImageMcp = vi.fn(async (_input: { skillDirectory: string; officialCodex: boolean }) => (
      { warnings: [] as string[], registered: ['grok'] as Array<'codex' | 'grok'> }
    ))
    // First attempt: Codex is registered, Grok's config is held by something else. The retry then finds Codex
    // already there and registers Grok; both are new to the customer.
    syncImageMcp.mockResolvedValueOnce({ warnings: ['grok：配置被占用'], registered: ['codex'] })

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, syncImageMcp, imageMcpRetryDelayMs: 0 })

    expect(syncImageMcp).toHaveBeenCalledTimes(2)
    expect(result.imageMcpWarnings).toBeUndefined()
    expect(result.imageMcpRegistered).toEqual(['codex', 'grok'])
  })

  it('reports no newly registered tool when the hook returns warnings only or registered nothing new', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()

    const legacy = await syncXingmangAiSkill({
      accountService, bundledRoot, userHome, imageMcpRetryDelayMs: 0,
      syncImageMcp: async () => [] as string[],
    })
    expect('imageMcpRegistered' in legacy).toBe(false)

    const settled = await syncXingmangAiSkill({
      accountService, bundledRoot, userHome, imageMcpRetryDelayMs: 0,
      syncImageMcp: async () => ({ warnings: [], registered: [] }),
    })
    expect('imageMcpRegistered' in settled).toBe(false)

    // A failed registration is still reported as a warning, and whatever did get registered is still named.
    const partial = await syncXingmangAiSkill({
      accountService, bundledRoot, userHome, imageMcpRetryDelayMs: 0,
      syncImageMcp: async () => ({ warnings: ['grok：配置读不懂'], registered: ['claude' as const] }),
    })
    expect(partial.imageMcpWarnings).toEqual(['grok：配置读不懂'])
    expect(partial.imageMcpRegistered).toEqual(['claude'])
  })

  it('does not retry the image tool registration when the runtime is missing', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const syncImageMcp = vi.fn(async (_input: { skillDirectory: string; officialCodex: boolean }) => [XINGMANG_IMAGE_MCP_NO_NODE_WARNING])

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, syncImageMcp, imageMcpRetryDelayMs: 0 })

    expect(syncImageMcp).toHaveBeenCalledTimes(1)
    expect(result.imageMcpWarnings).toEqual([XINGMANG_IMAGE_MCP_NO_NODE_WARNING])
  })

  it('still writes the Codex key when the account has no image group', async () => {
    const userHome = await temporaryHome()
    const { accountService, provisionCliKey } = loggedInAccount({
      groups: [{ name: managedCliKeyProfiles.codex.group }],
    })

    await expect(syncXingmangAiSkill({
      accountService,
      bundledRoot,
      userHome,
    })).resolves.toEqual({
      ready: true,
      group: managedCliKeyProfiles.codex.group,
      installed: 1,
      configured: 1,
    })
    expect(provisionCliKey).toHaveBeenCalledWith({
      name: managedCliKeyProfiles.codex.keyName,
      group: managedCliKeyProfiles.codex.group,
    })
    expect(provisionCliKey).not.toHaveBeenCalledWith({
      name: XINGMANG_AI_SKILL_KEY_NAME,
      group: expect.anything(),
    })
    const parsed = parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome)))
    expect(parsed.codexApiKey).toBe('sk-test-codex-group-secret-12345678')
    expect(parsed.apiKey).toBeUndefined()
  })

  // 这句原样上首页提示条，按界面叫法说「密钥」，不说 Key。
  it('reports a missing skill key in the home-notice wording when neither key can be issued', async () => {
    const provision = vi.fn(async () => { throw new Error('当前账号不可使用分组「GPT」') })
    const noImageGroup = loggedInAccount({ groups: [{ name: 'default' }], provision })
    await expect(syncXingmangAiSkill({
      accountService: noImageGroup.accountService,
      bundledRoot,
      userHome: await temporaryHome(),
    })).resolves.toMatchObject({ ready: false, reason: '当前账号没有可用的 Codex 或图片模型密钥' })

    const withImageGroup = loggedInAccount({ provision })
    await expect(syncXingmangAiSkill({
      accountService: withImageGroup.accountService,
      bundledRoot,
      userHome: await temporaryHome(),
    })).resolves.toMatchObject({ ready: false, reason: '星芒AI 生图密钥未完成初始化' })
  })

  it('clears leftover secrets across .agents, .claude and .grok when switching to an account without usable Codex or image keys', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const previous = loggedInAccount()
    await expect(syncXingmangAiSkill({ accountService: previous.accountService, bundledRoot, userHome }))
      .resolves.toMatchObject({ ready: true, configured: 3 })
    const directories = resolveXingmangAiSkillDirectories(userHome)
    expect(directories).toHaveLength(3)
    for (const directory of directories) {
      const config = parseXingmangAiSkillConfig(JSON.parse(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8')))
      expect(config.apiKey).toBe('sk-test-image-group-secret-12345678')
      expect(config.codexApiKey).toBe('sk-test-codex-group-secret-12345678')
    }

    const provision = vi.fn(async () => { throw new Error('当前账号不可使用分组「GPT」') })
    const next = loggedInAccount({ groups: [{ name: 'default' }], provision })
    next.accountService.getSessionState = vi.fn(() => ({ authenticated: true, account: { userId: 22 } })) as never

    await expect(syncXingmangAiSkill({ accountService: next.accountService, bundledRoot, userHome }))
      .resolves.toMatchObject({ ready: false, reason: '当前账号没有可用的 Codex 或图片模型密钥' })

    for (const directory of directories) {
      const raw = await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8')
      expect(raw).not.toContain('sk-')
      const config = parseXingmangAiSkillConfig(JSON.parse(raw))
      expect(config.apiKey).toBeUndefined()
      expect(config.codexApiKey).toBeUndefined()
    }
  })

  it('writes only the history image-group key toward the history line for a historical account', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const { accountService, provisionCliKey } = historicalAccount()
    const fetchAvailableModels = vi.fn(async () => ['gpt-5.5', 'gpt-image-2'])

    await expect(syncXingmangAiSkill({ accountService, bundledRoot, userHome, baseUrl: 'https://api-direct.solov.cc', fetchAvailableModels }))
      .resolves.toEqual({ ready: true, group: 'GPT-image2', installed: 3, configured: 3 })
    // No Codex key: its group does not draw on this backend, and every picture would be refused once first.
    expect(provisionCliKey.mock.calls).toEqual([[{ name: XINGMANG_AI_SKILL_KEY_NAME, group: 'GPT-image2' }]])
    expect(fetchAvailableModels.mock.calls).toEqual([['sk-test-image-group-secret-12345678']])
    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      const written = JSON.parse(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8'))
      expect(written).toMatchObject({ baseUrl: 'https://api-direct.solov.cc', group: 'GPT-image2', apiKey: 'sk-test-image-group-secret-12345678', model: 'gpt-image-2' })
      expect(written).not.toHaveProperty('codexApiKey')
      expect(written).not.toHaveProperty('unsupported')
    }
  })

  it('replaces the previous account\'s keys with the unsupported mark when the historical account has no image group', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    await syncXingmangAiSkill({ accountService: loggedInAccount().accountService, bundledRoot, userHome })
    const { accountService, provisionCliKey } = historicalAccount({ groups: [{ name: 'Codex_pro', platform: 'openai' }] })
    accountService.getSessionState = vi.fn(() => ({ authenticated: true, account: { userId: 22 } })) as never

    await expect(syncXingmangAiSkill({ accountService, bundledRoot, userHome, baseUrl: 'https://api.solov.cc', clientVersion: '0.2.27' }))
      .resolves.toEqual({ ready: false, installed: 0, unsupported: true })
    expect(provisionCliKey).not.toHaveBeenCalled()
    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      const raw = await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8')
      expect(raw).not.toContain('sk-')
      expect(JSON.parse(raw)).toEqual({ baseUrl: 'https://api.solov.cc', group: 'GPT-image2', clientVersion: '0.2.27', unsupported: true })
    }
  })

  it('marks a historical account unsupported when its image group lists nothing the scripts can draw with', async () => {
    const userHome = await temporaryHome()
    const { accountService } = historicalAccount()
    const fetchAvailableModels = vi.fn(async () => ['gpt-5.5', 'claude-sonnet-5'])

    await expect(syncXingmangAiSkill({ accountService, bundledRoot, userHome, baseUrl: 'https://api.solov.cc', fetchAvailableModels }))
      .resolves.toMatchObject({ ready: false, unsupported: true })
    const raw = await readInstalledConfig(userHome)
    expect(raw).not.toContain('sk-')
    expect(parseXingmangAiSkillConfig(JSON.parse(raw)).unsupported).toBe(true)
  })

  it('still writes the history image key when its model list cannot be read', async () => {
    const userHome = await temporaryHome()
    const { accountService } = historicalAccount()
    const fetchAvailableModels = vi.fn(async () => { throw new Error('network down') })

    await expect(syncXingmangAiSkill({ accountService, bundledRoot, userHome, baseUrl: 'https://api.solov.cc', fetchAvailableModels }))
      .resolves.toMatchObject({ ready: true, group: 'GPT-image2' })
    expect(parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome))).apiKey).toBe('sk-test-image-group-secret-12345678')
  })

  it('never issues or writes a historical key toward an address that is not a history line', async () => {
    for (const baseUrl of [undefined, 'https://xm.solov.cc', 'https://xm-direct.solov.cc']) {
      const userHome = await temporaryHome()
      const { accountService, provisionCliKey } = historicalAccount()

      await expect(syncXingmangAiSkill({ accountService, bundledRoot, userHome, ...(baseUrl ? { baseUrl } : {}) }))
        .resolves.toMatchObject({ ready: false, reason: '星芒AI 生图密钥未完成初始化' })
      expect(provisionCliKey).not.toHaveBeenCalled()
      for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
        expect(fs.existsSync(path.join(directory, XINGMANG_AI_CONFIG_FILE)), String(baseUrl)).toBe(false)
      }
    }
  })

  it('rethrows NewApiSessionChangedError and RealmAccountError STALE from provisionCliKey instead of swallowing them', async () => {
    const userHome = await temporaryHome()
    const changed = loggedInAccount({
      provision: vi.fn(async () => { throw new NewApiSessionChangedError() }),
    })
    await expect(syncXingmangAiSkill({ accountService: changed.accountService, bundledRoot, userHome }))
      .rejects.toThrow(NewApiSessionChangedError)

    const stale = loggedInAccount({
      provision: vi.fn(async () => { throw new RealmAccountError('STALE') }),
    })
    await expect(syncXingmangAiSkill({ accountService: stale.accountService, bundledRoot, userHome }))
      .rejects.toThrow(RealmAccountError)
  })

  it('aborts before writing config.json or registering MCP when the session changes during async model detection', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    let sessionState = { authenticated: true, account: { userId: 9 } }
    let revision = 1
    const account = loggedInAccount()
    const accountService = Object.assign(account.accountService, {
      getSessionState: vi.fn(() => sessionState) as never,
      getSessionRevision: vi.fn(() => revision),
      getActiveSiteId: () => 'solov' as const,
    })
    const syncImageMcp = vi.fn(async () => [])

    await expect(syncXingmangAiSkill({
      accountService,
      bundledRoot,
      userHome,
      syncImageMcp,
      fetchAvailableModels: async () => {
        sessionState = { authenticated: true, account: { userId: 18 } }
        revision = 2
        return ['gpt-image-2.6-flare']
      },
    })).rejects.toThrow(NewApiSessionChangedError)

    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      expect(fs.existsSync(path.join(directory, XINGMANG_AI_CONFIG_FILE))).toBe(false)
    }
    expect(syncImageMcp).not.toHaveBeenCalled()
  })

  it('skips queued secret clearing when shouldClear reports that a new Xingmang session is already active', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const { accountService } = loggedInAccount()
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(await clearXingmangAiSkillSecrets(userHome, { shouldClear: () => false })).toBe(0)
    expect(parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome))).apiKey)
      .toBe('sk-test-image-group-secret-12345678')

    expect(await clearXingmangAiSkillSecrets(userHome, { shouldClear: () => true })).toBe(3)
    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      expect(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8')).not.toContain('sk-')
    }
  })

  it('follows the published group map once the image and Codex groups are renamed on the site', async () => {
    const userHome = await temporaryHome()
    const { accountService, provisionCliKey } = loggedInAccount({
      groups: [{ name: 'default' }, { name: 'GPT 主力' }, { name: 'GPT-官方API直连' }, { name: '画图专线' }],
    })

    await expect(syncXingmangAiSkill({
      accountService,
      bundledRoot,
      userHome,
      loadAccountGroupHints: async () => ({ codex: ['GPT 主力', 'GPT'], image: ['画图专线', '图片模型'] }),
    })).resolves.toMatchObject({ ready: true, group: '画图专线' })
    expect(provisionCliKey).toHaveBeenCalledWith({ name: managedCliKeyProfiles.codex.keyName, group: 'GPT 主力' })
    expect(provisionCliKey).toHaveBeenCalledWith({ name: XINGMANG_AI_SKILL_KEY_NAME, group: '画图专线' })
    const parsed = parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome)))
    expect(parsed.group).toBe('画图专线')
    expect(parsed.codexGroup).toBe('GPT 主力')
  })

  it('keeps the shipped group names when the group map cannot be read', async () => {
    const userHome = await temporaryHome()
    const { accountService, provisionCliKey } = loggedInAccount()

    await expect(syncXingmangAiSkill({
      accountService,
      bundledRoot,
      userHome,
      loadAccountGroupHints: async () => { throw new Error('状态文件读不到') },
    })).resolves.toMatchObject({ ready: true, group: IMAGE_SKILL_GROUP_NAMES[0] })
    expect(provisionCliKey).toHaveBeenCalledWith({ name: managedCliKeyProfiles.codex.keyName, group: managedCliKeyProfiles.codex.group })
  })

  it('writes the newest OpenAI image model either key can use into every skill config', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const { accountService } = loggedInAccount()
    const fetchAvailableModels = vi.fn(async (apiKey: string) => (
      apiKey === 'sk-test-image-group-secret-12345678' ? ['gpt-image-2', 'gpt-image-2.5-flare'] : ['gpt-5.5']
    ))

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, fetchAvailableModels })

    expect(result.directoryWarnings).toBeUndefined()
    expect(fetchAvailableModels.mock.calls.map(([apiKey]) => apiKey).sort()).toEqual([
      'sk-test-codex-group-secret-12345678',
      'sk-test-image-group-secret-12345678',
    ])
    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      const parsed = parseXingmangAiSkillConfig(JSON.parse(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8')))
      expect(parsed.model).toBe('gpt-image-2.5-flare')
      expect(parsed.fallbackModels).toEqual(['gpt-image-2'])
    }
  })

  it('writes the whole default chain from both keys so the script falls through models the account has', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const fetchAvailableModels = vi.fn(async (apiKey: string) => (
      apiKey === 'sk-test-image-group-secret-12345678'
        ? ['gpt-image-2.6-sunburst', 'gpt-image-2', 'nano-banana-2']
        : ['gpt-5.5', 'gpt-image-2.6-flare', 'gpt-image-2.5-sunburst', 'gpt-image-1']
    ))

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome, fetchAvailableModels })

    const written = JSON.parse(await readInstalledConfig(userHome))
    expect(written.model).toBe('gpt-image-2.6-flare')
    expect(written.fallbackModels).toEqual(['gpt-image-2', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-sunburst'])
  })

  it('records gpt-image-2 when the account only has the older OpenAI image model', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const fetchAvailableModels = vi.fn(async (apiKey: string) => {
      if (apiKey === 'sk-test-codex-group-secret-12345678') throw new Error('模型查询 HTTP 503')
      return ['gpt-image-2', 'jimeng_high_aes_general_v21_L']
    })

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome, fetchAvailableModels })

    const parsed = parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome)))
    expect(parsed.model).toBe('gpt-image-2')
    expect(parsed.fallbackModels).toEqual([])
  })

  it('records a listed fallback model when the account has neither preferred one', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const fetchAvailableModels = vi.fn(async (apiKey: string) => (
      apiKey === 'sk-test-image-group-secret-12345678' ? ['gpt-image-2.5-sunburst', 'jimeng_high_aes_general_v21_L'] : ['gpt-5.5']
    ))

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, fetchAvailableModels })

    expect(result.directoryWarnings).toBeUndefined()
    expect(parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome))).model).toBe('gpt-image-2.5-sunburst')
  })

  it('leaves the model out and logs it when the listed models offer nothing the script can draw with', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const fetchAvailableModels = vi.fn(async () => ['gpt-5.5', 'gemini-3.1-flash-image', 'gpt-image-1.5'])

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, fetchAvailableModels })

    expect(result.ready).toBe(true)
    expect(result.directoryWarnings).toEqual([`没查到当前账号能用的图片模型，画图先用 ${XINGMANG_AI_DEFAULT_IMAGE_MODEL}`])
    expect(JSON.parse(await readInstalledConfig(userHome))).not.toHaveProperty('model')
    expect(JSON.parse(await readInstalledConfig(userHome))).not.toHaveProperty('fallbackModels')
  })

  it('leaves the model out and only logs it when no key could list its models', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const fetchAvailableModels = vi.fn(async () => {
      throw new Error('network down')
    })

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, fetchAvailableModels })

    expect(result.ready).toBe(true)
    expect(result.directoryWarnings).toEqual([`没查到当前账号能用的图片模型，画图先用 ${XINGMANG_AI_DEFAULT_IMAGE_MODEL}`])
    expect(JSON.parse(await readInstalledConfig(userHome))).not.toHaveProperty('model')
  })

  it('reuses provisionCliKey so an existing usable group key is not created twice', async () => {
    const userHome = await temporaryHome()
    const { accountService, provisionCliKey } = loggedInAccount({
      groups: [{ name: '生图分组' }],
    })

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    expect(provisionCliKey).toHaveBeenCalledWith({
      name: XINGMANG_AI_SKILL_KEY_NAME,
      group: '生图分组',
    })
  })

  it('skips Claude and Grok skill homes that were never created', async () => {
    const userHome = await temporaryHome()
    const { accountService, provisionCliKey } = loggedInAccount()

    const result = await syncXingmangAiSkill({
      accountService,
      bundledRoot,
      userHome,
    })

    expect(result).toEqual({
      ready: true,
      group: '图片模型',
      installed: 1,
      configured: 1,
    })
    expect(provisionCliKey).toHaveBeenCalled()
    expect(parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome))).apiKey)
      .toBe('sk-test-image-group-secret-12345678')
    await expect(readFile(path.join(userHome, '.claude'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(path.join(userHome, '.grok'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('still writes the agents config when a leftover Claude path is not a directory', async () => {
    const userHome = await temporaryHome()
    await writeFile(path.join(userHome, '.claude'), 'not-a-directory', 'utf8')
    const { accountService, provisionCliKey } = loggedInAccount()

    const result = await syncXingmangAiSkill({
      accountService,
      bundledRoot,
      userHome,
    })

    expect(result.ready).toBe(true)
    expect(result.configured).toBe(1)
    expect(result.directoryWarnings ?? []).toEqual([])
    expect(provisionCliKey).toHaveBeenCalledWith({
      name: XINGMANG_AI_SKILL_KEY_NAME,
      group: '图片模型',
    })
    const agentsConfig = parseXingmangAiSkillConfig(JSON.parse(await readFile(
      path.join(userHome, '.agents', 'skills', XINGMANG_AI_SKILL_DIRECTORY, XINGMANG_AI_CONFIG_FILE),
      'utf8',
    )))
    expect(agentsConfig.apiKey).toBe('sk-test-image-group-secret-12345678')
  })

  it('strips the written key on logout without removing the skill files', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(await clearXingmangAiSkillSecrets(userHome)).toBe(1)
    const parsed = parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome)))
    expect(parsed.apiKey).toBeUndefined()
    expect(parsed.codexApiKey).toBeUndefined()
    expect(parsed.group).toBe('图片模型')
    expect(parsed.codexGroup).toBe(managedCliKeyProfiles.codex.group)
    expect(JSON.stringify(parsed)).not.toContain('sk-test-image-group-secret-12345678')
    expect(JSON.stringify(parsed)).not.toContain('sk-test-codex-group-secret-12345678')
    expect(await readFile(
      path.join(resolveXingmangAiSkillDirectories(userHome)[0], 'SKILL.md'),
      'utf8',
    )).toContain('name: images')
  })

  it('refreshes a previously cleared config on the next login sync', async () => {
    const userHome = await temporaryHome()
    const first = loggedInAccount()
    await syncXingmangAiSkill({ accountService: first.accountService, bundledRoot, userHome })
    await clearXingmangAiSkillSecrets(userHome)

    const second = loggedInAccount({
      provision: vi.fn(async () => ({
        id: 99,
        name: 'xingmang-ai-replaced',
        key: 'sk-replacement-image-key-abcdefghi',
      })),
    })
    await syncXingmangAiSkill({ accountService: second.accountService, bundledRoot, userHome })
    expect(JSON.parse(await readInstalledConfig(userHome))).toMatchObject({
      keyId: 99,
      apiKey: 'sk-replacement-image-key-abcdefghi',
    })
  })

  it('does not keep a leftover secret when rewriting a damaged config during logout', async () => {
    const userHome = await temporaryHome()
    const directory = await seedOwnedSkillDirectory(userHome)
    await writeFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), '{not-json', 'utf8')
    await clearXingmangAiSkillSecrets(userHome)
    expect(JSON.parse(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8'))).toEqual({
      baseUrl: XINGMANG_AI_DEFAULT_BASE_URL,
      group: IMAGE_SKILL_GROUP_NAMES[0],
    })
  })

  it('disables the Codex skill for a ChatGPT account and turns it back on for Xingmang', async () => {
    const userHome = await temporaryHome()
    const skillPath = resolveXingmangAiCodexSkillPath(userHome)
    const configPath = path.join(userHome, '.codex', 'config.toml')
    await mkdir(path.dirname(configPath), { recursive: true })
    await writeFile(configPath, 'model = "gpt-5.4"\n[features]\ngoals = true\n', 'utf8')

    await expect(syncXingmangAiSkillCodexAvailability({
      userHome,
      officialCodex: true,
      configPath,
    })).resolves.toEqual({ changed: true, enabled: false })
    expect(TOML.parse(await readFile(configPath, 'utf8'))).toMatchObject({
      model: 'gpt-5.4',
      features: { goals: true },
      skills: { config: [{ path: skillPath, enabled: false }] },
    })

    await expect(syncXingmangAiSkillCodexAvailability({
      userHome,
      officialCodex: false,
      configPath,
    })).resolves.toEqual({ changed: true, enabled: true })
    expect(TOML.parse(await readFile(configPath, 'utf8'))).toMatchObject({
      skills: { config: [{ path: skillPath, enabled: true }] },
    })

    await expect(syncXingmangAiSkillCodexAvailability({
      userHome,
      officialCodex: false,
      configPath,
    })).resolves.toEqual({ changed: false, enabled: true })
  })

  it('keeps what another writer saved to config.toml while it was reading its own record', async () => {
    const userHome = await temporaryHome()
    const codexHome = path.join(userHome, '.codex')
    const configPath = path.join(codexHome, 'config.toml')
    const statePath = path.join(codexHome, XINGMANG_AI_CODEX_SKILL_STATE_FILE)
    await mkdir(codexHome, { recursive: true })
    await writeFile(configPath, '# 客户自己写的说明\nmodel = "gpt-5.4"\n', 'utf8')
    await writeFile(statePath, '{"version":1,"offByXingmang":false}\n', 'utf8')
    const originalOpen = fs.promises.open.bind(fs.promises)
    let interleaved = false
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      // config.toml has been read for the decision; Codex Desktop's language is
      // switched in exactly the gap before the skill is written (#1068).
      if (!interleaved && path.resolve(String(file)) === statePath) {
        interleaved = true
        await writeCodexDesktopLocale({ codexHome }, 'zh-CN')
      }
      return originalOpen(file, flags, mode)
    })
    try {
      await expect(syncXingmangAiSkillCodexAvailability({ userHome, officialCodex: true, configPath }))
        .resolves.toEqual({ changed: true, enabled: false })
    } finally {
      open.mockRestore()
    }

    expect(interleaved).toBe(true)
    const content = await readFile(configPath, 'utf8')
    expect(TOML.parse(content)).toEqual({
      model: 'gpt-5.4',
      desktop: { localeOverride: 'zh-CN' },
      skills: { config: [{ path: resolveXingmangAiCodexSkillPath(userHome), enabled: false }] },
    })
    expect(content.startsWith('# 客户自己写的说明\nmodel = "gpt-5.4"\n')).toBe(true)
    expect(fs.readdirSync(codexHome).filter((name) => name.startsWith('config.toml.bak.'))).toHaveLength(2)
  })

  it('does not invent a Codex config.toml just to keep the skill enabled', async () => {
    const userHome = await temporaryHome()
    await expect(syncXingmangAiSkillCodexAvailability({
      userHome,
      officialCodex: false,
    })).resolves.toEqual({ changed: false, enabled: true })
    await expect(readFile(path.join(userHome, '.codex', 'config.toml'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(readFile(path.join(userHome, '.codex', XINGMANG_AI_CODEX_SKILL_STATE_FILE), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('leaves a Codex skill the user turned off alone every time Xingmang starts', async () => {
    const userHome = await temporaryHome()
    const configPath = path.join(userHome, '.codex', 'config.toml')
    const userOff = [
      'model = "gpt-5.4"',
      '',
      '[[skills.config]]',
      `path = ${JSON.stringify(resolveXingmangAiCodexSkillPath(userHome))}`,
      'enabled = false',
      '',
    ].join('\n')
    await mkdir(path.dirname(configPath), { recursive: true })
    await writeFile(configPath, userOff, 'utf8')

    for (let launch = 0; launch < 2; launch += 1) {
      await expect(installXingmangAiSkillFiles(bundledRoot, userHome, {
        officialCodex: false,
        codexHome: path.dirname(configPath),
      })).resolves.toMatchObject({ warnings: [] })
      expect(await readFile(configPath, 'utf8')).toBe(userOff)
    }
    expect(JSON.parse(await readFile(path.join(userHome, '.codex', XINGMANG_AI_CODEX_SKILL_STATE_FILE), 'utf8')))
      .toEqual({ version: 1, offByXingmang: false })
  })

  it('turns Codex\'s own imagegen off at startup only when Codex is on a Xingmang relay', async () => {
    const userHome = await temporaryHome()
    const codexHome = path.join(userHome, '.codex')
    const configPath = path.join(codexHome, 'config.toml')
    await mkdir(codexHome, { recursive: true })
    const custom = 'model = "smoke-custom"\n\n[profiles.smoke]\nmodel_context_window = 128000\n'
    await writeFile(configPath, custom, 'utf8')

    await installXingmangAiSkillFiles(bundledRoot, userHome, { officialCodex: false, codexHome })
    expect(await readFile(configPath, 'utf8')).toBe(custom)

    saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', 'reset', { userHome, codexHome }, {}, providerBaseUrls)
    await installXingmangAiSkillFiles(bundledRoot, userHome, { officialCodex: false, codexHome })
    expect(TOML.parse(await readFile(configPath, 'utf8'))).toMatchObject({
      skills: { config: [{ path: codexImagegenSkillPath(codexHome), enabled: false }] },
    })
  })

  it('treats an off left on the ChatGPT account by an older version as its own', async () => {
    const userHome = await temporaryHome()
    const skillPath = resolveXingmangAiCodexSkillPath(userHome)
    const configPath = path.join(userHome, '.codex', 'config.toml')
    await mkdir(path.dirname(configPath), { recursive: true })
    await writeFile(configPath, `[[skills.config]]\npath = ${JSON.stringify(skillPath)}\nenabled = false\n`, 'utf8')
    const sync = (officialCodex: boolean) => syncXingmangAiSkillCodexAvailability({ userHome, officialCodex, configPath })

    await expect(sync(true)).resolves.toEqual({ changed: false, enabled: false })
    await expect(sync(false)).resolves.toEqual({ changed: true, enabled: true })
    expect(TOML.parse(await readFile(configPath, 'utf8'))).toEqual({
      skills: { config: [{ path: skillPath, enabled: true }] },
    })
  })

  it('creates a Codex skills.config entry when ChatGPT is already selected at install', async () => {
    const userHome = await temporaryHome()
    const configPath = path.join(userHome, '.codex', 'config.toml')
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome, {
      officialCodex: true,
      codexHome: path.dirname(configPath),
    })).resolves.toEqual({
      installed: 1,
      warnings: [],
    })
    expect(TOML.parse(await readFile(configPath, 'utf8'))).toMatchObject({
      skills: { config: [{ path: resolveXingmangAiCodexSkillPath(userHome), enabled: false }] },
    })
  })

  it('does not rewrite an unrelated skills.config entry', () => {
    const skillPath = path.resolve('agents', '星芒AI', 'SKILL.md')
    const otherPath = path.resolve('agents', 'other', 'SKILL.md')
    const config = {
      skills: {
        config: [{ path: otherPath, enabled: true }],
      },
    }
    expect(applyXingmangAiSkillEnabledFlag(config, skillPath, false)).toBe(true)
    expect(config.skills.config).toEqual([
      { path: otherPath, enabled: true },
      { path: skillPath, enabled: false },
    ])
  })

  it('switches every entry written for the skill together', () => {
    const skillPath = path.resolve('agents', '星芒AI', 'SKILL.md')
    const config = {
      skills: {
        config: [{ path: skillPath, enabled: true }, { path: skillPath, enabled: false }],
      },
    }
    expect(applyXingmangAiSkillEnabledFlag(config, skillPath, true)).toBe(true)
    expect(config.skills.config).toEqual([{ path: skillPath, enabled: true }, { path: skillPath, enabled: true }])
    expect(applyXingmangAiSkillEnabledFlag(config, skillPath, false)).toBe(true)
    expect(config.skills.config).toEqual([{ path: skillPath, enabled: false }, { path: skillPath, enabled: false }])
    expect(applyXingmangAiSkillEnabledFlag(config, skillPath, false)).toBe(false)
  })
})

// These drive the real account switches in config-files.ts, which swap whole Codex configs
// and keep the other side in xingmang-config-relay.toml / xingmang-config-chatgpt.toml, then
// sync the skill the way system-service does right after each switch.
describe('xingmang-ai-skill across Codex account switches', () => {
  async function codexAccounts() {
    const userHome = await temporaryHome()
    const roots = { userHome, codexHome: path.join(userHome, '.codex') }
    const paths = codexConfigSnapshotPaths(roots)
    const statePath = path.join(roots.codexHome, XINGMANG_AI_CODEX_SKILL_STATE_FILE)
    const skillPath = resolveXingmangAiCodexSkillPath(userHome)
    const sync = (officialCodex: boolean) => syncXingmangAiSkillCodexAvailability({
      userHome,
      officialCodex,
      configPath: paths.active,
    })
    async function skillOff(file = paths.active): Promise<boolean> {
      const parsed = TOML.parse(await readFile(file, 'utf8')) as { skills?: { config?: Array<{ path?: string, enabled?: boolean }> } }
      return (parsed.skills?.config ?? []).some((entry) => (
        path.resolve(entry.path ?? '') === skillPath && entry.enabled === false
      ))
    }
    return {
      roots,
      paths,
      statePath,
      sync,
      skillOff,
      async useChatGptBeforeXingmang() {
        await mkdir(roots.codexHome, { recursive: true })
        await writeFile(paths.active, 'model = "gpt-5"\n', 'utf8')
      },
      async toXingmang(mode: 'merge' | 'reset' = 'merge') {
        saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', mode, roots, {}, providerBaseUrls)
        return sync(false)
      },
      async toChatGpt(mode: 'merge' | 'reset' = 'merge') {
        switchProviderToOfficialAccount('codex', roots, {}, providerBaseUrls, mode)
        return sync(true)
      },
      async userTurnsSkillOff() {
        const parsed = TOML.parse(await readFile(paths.active, 'utf8'))
        applyXingmangAiSkillEnabledFlag(parsed, skillPath, false)
        await writeFile(paths.active, TOML.stringify(parsed), 'utf8')
      },
      async userTurnsSkillOn() {
        const parsed = TOML.parse(await readFile(paths.active, 'utf8'))
        applyXingmangAiSkillEnabledFlag(parsed, skillPath, true)
        await writeFile(paths.active, TOML.stringify(parsed), 'utf8')
      },
      // The backups page puts back config.toml (and auth.json) only, then
      // system-service lines the skill record up with it.
      async restoreOnBackupsPage(content: string, officialCodex: boolean) {
        await writeFile(paths.active, content, 'utf8')
        return adoptRestoredXingmangAiSkillOff({
          userHome,
          officialCodex,
          configPath: paths.active,
          isXingmangConfig: (config) => classifyCodexConfigProfile(config, providerBaseUrls.codex) === 'relay',
        })
      },
    }
  }

  it('keeps the user\'s off through a switch to a stored ChatGPT config that never had it', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.toXingmang()
    await accounts.userTurnsSkillOff()

    for (let round = 0; round < 2; round += 1) {
      await expect(accounts.toChatGpt()).resolves.toMatchObject({ enabled: false })
      await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: false })
      expect(await accounts.skillOff()).toBe(true)
    }
  })

  it('keeps the user\'s off after the ChatGPT config is reset', async () => {
    const accounts = await codexAccounts()
    await accounts.toXingmang('reset')
    await accounts.userTurnsSkillOff()

    await expect(accounts.toChatGpt('reset')).resolves.toEqual({ changed: true, enabled: false })
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: false })
    expect(await accounts.skillOff()).toBe(true)
  })

  it('keeps the user\'s off when their Xingmang config becomes the first ChatGPT config', async () => {
    const accounts = await codexAccounts()
    await accounts.toXingmang('reset')
    await accounts.userTurnsSkillOff()

    await expect(accounts.toChatGpt()).resolves.toEqual({ changed: false, enabled: false })
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: false })
    expect(await accounts.skillOff()).toBe(true)
  })

  it('turns its own off back on in both copies when the ChatGPT config becomes the first Xingmang config', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await expect(accounts.sync(true)).resolves.toEqual({ changed: true, enabled: false })

    await expect(accounts.toXingmang()).resolves.toEqual({ changed: true, enabled: true })
    expect(await accounts.skillOff()).toBe(false)
    expect(await accounts.skillOff(accounts.paths.relay)).toBe(false)
    expect(await accounts.skillOff(accounts.paths.chatgpt)).toBe(true)

    // Whatever the user turns off from here on is theirs.
    await accounts.userTurnsSkillOff()
    await expect(accounts.toChatGpt()).resolves.toEqual({ changed: false, enabled: false })
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: false })
  })

  it('turns its own off back on after the first switch to Xingmang is rolled back', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.sync(true)
    const chatGptConfig = await readFile(accounts.paths.active, 'utf8')

    await accounts.toXingmang()
    // The connection check fails: the backup puts back config.toml only, then the
    // account preference is restored and synced again.
    await writeFile(accounts.paths.active, chatGptConfig, 'utf8')
    await expect(accounts.sync(true)).resolves.toEqual({ changed: false, enabled: false })

    await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: true })
    expect(await accounts.skillOff()).toBe(false)
  })

  it('still turns its own off back on when the sync after the first switch never ran', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.sync(true)
    const chatGptConfig = await readFile(accounts.paths.active, 'utf8')

    saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', 'merge', accounts.roots, {}, providerBaseUrls)
    await writeFile(accounts.paths.active, chatGptConfig, 'utf8')
    await expect(accounts.sync(true)).resolves.toEqual({ changed: false, enabled: false })

    await expect(accounts.toXingmang()).resolves.toEqual({ changed: true, enabled: true })
    expect(await accounts.skillOff()).toBe(false)
    expect(await accounts.skillOff(accounts.paths.relay)).toBe(false)
  })

  async function failToTurnOnConfigToml(accounts: Awaited<ReturnType<typeof codexAccounts>>) {
    await accounts.useChatGptBeforeXingmang()
    await accounts.sync(true)
    saveProviderConfig('codex', 'sk-relay', 'gpt-5.5', 'merge', accounts.roots, {}, providerBaseUrls)
    const originalRename = fs.renameSync.bind(fs)
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'config.toml') {
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
      }
      originalRename(from, to)
    })
    await expect(accounts.sync(false)).rejects.toThrow()
    rename.mockRestore()
    expect(await accounts.skillOff()).toBe(true)
    expect(await accounts.skillOff(accounts.paths.relay)).toBe(false)
  }

  it('turns its own off back on at the next sync after config.toml could not be written', async () => {
    const accounts = await codexAccounts()
    await failToTurnOnConfigToml(accounts)

    await expect(accounts.sync(false)).resolves.toEqual({ changed: true, enabled: true })
    expect(await accounts.skillOff()).toBe(false)
  })

  it('still turns its own off back on after config.toml could not be written and the ChatGPT config was reset', async () => {
    const accounts = await codexAccounts()
    await failToTurnOnConfigToml(accounts)

    // Leaving Xingmang stores the config with that off still in it.
    await expect(accounts.toChatGpt('reset')).resolves.toEqual({ changed: true, enabled: false })
    expect(await accounts.skillOff(accounts.paths.relay)).toBe(true)
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: true, enabled: true })
    expect(await accounts.skillOff()).toBe(false)
  })

  it('keeps the user\'s off in a Xingmang config restored on the backups page while on the ChatGPT account', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.toXingmang()
    await accounts.userTurnsSkillOff()
    const userOffBackup = await readFile(accounts.paths.active, 'utf8')
    await accounts.userTurnsSkillOn()
    await expect(accounts.toChatGpt()).resolves.toEqual({ changed: true, enabled: false })
    expect(JSON.parse(await readFile(accounts.statePath, 'utf8'))).toEqual({ version: 1, offByXingmang: true })

    await expect(accounts.restoreOnBackupsPage(userOffBackup, true)).resolves.toBe(true)
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: false })
    expect(await accounts.skillOff()).toBe(true)
    expect(await accounts.skillOff(accounts.paths.relay)).toBe(true)
  })

  it('keeps the user\'s off in a backup made before the folder was renamed', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.toXingmang()
    await accounts.userTurnsSkillOff()
    // The same backup as above, written while the skill still lived under its old folder name.
    const skillPath = resolveXingmangAiCodexSkillPath(accounts.roots.userHome)
    const legacyPath = path.join(path.dirname(path.dirname(skillPath)), XINGMANG_AI_LEGACY_SKILL_DIRECTORY, 'SKILL.md')
    const userOffBackup = (await readFile(accounts.paths.active, 'utf8')).replace(JSON.stringify(skillPath), JSON.stringify(legacyPath))
    expect(userOffBackup).toContain(JSON.stringify(legacyPath))
    await accounts.userTurnsSkillOn()
    await expect(accounts.toChatGpt()).resolves.toEqual({ changed: true, enabled: false })

    await expect(accounts.restoreOnBackupsPage(userOffBackup, true)).resolves.toBe(true)
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: false })
    expect(await accounts.skillOff()).toBe(true)
  })

  it('still turns its own off back on when a Xingmang config holding it is restored before it could be', async () => {
    const accounts = await codexAccounts()
    await failToTurnOnConfigToml(accounts)
    const pendingBackup = await readFile(accounts.paths.active, 'utf8')

    await expect(accounts.restoreOnBackupsPage(pendingBackup, false)).resolves.toBe(false)
    await expect(accounts.sync(false)).resolves.toEqual({ changed: true, enabled: true })
    expect(await accounts.skillOff()).toBe(false)
  })

  it('keeps its own off for the next switch when a ChatGPT config is restored on the backups page', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await accounts.sync(true)
    const chatGptBackup = await readFile(accounts.paths.active, 'utf8')

    await expect(accounts.restoreOnBackupsPage(chatGptBackup, true)).resolves.toBe(false)
    expect(JSON.parse(await readFile(accounts.statePath, 'utf8'))).toEqual({ version: 1, offByXingmang: true })
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: true, enabled: true })
  })

  it('treats an unreadable stored Xingmang config as holding the user\'s off', async () => {
    const accounts = await codexAccounts()
    await accounts.useChatGptBeforeXingmang()
    await writeFile(accounts.paths.relay, '[[skills.config]\nbroken', 'utf8')

    await expect(accounts.sync(true)).resolves.toEqual({ changed: true, enabled: false })
    expect(JSON.parse(await readFile(accounts.statePath, 'utf8'))).toEqual({ version: 1, offByXingmang: false })
  })

  it('keeps the user\'s off when an older version left no record on the ChatGPT account', async () => {
    const accounts = await codexAccounts()
    await accounts.toXingmang('reset')
    await accounts.userTurnsSkillOff()
    switchProviderToOfficialAccount('codex', accounts.roots, {}, providerBaseUrls)
    await rm(accounts.statePath, { force: true })

    await expect(accounts.sync(true)).resolves.toEqual({ changed: false, enabled: false })
    await expect(accounts.toXingmang()).resolves.toEqual({ changed: false, enabled: false })
    expect(await accounts.skillOff()).toBe(true)
  })
})

describe('xingmang-ai-skill folder rename to images', () => {
  const sharedRoot = ['.agents', 'skills'] as const

  function legacyDirectory(userHome: string, root: readonly string[] = sharedRoot): string {
    return path.join(userHome, ...root, XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
  }

  function currentDirectory(userHome: string, root: readonly string[] = sharedRoot): string {
    return path.join(userHome, ...root, XINGMANG_AI_SKILL_DIRECTORY)
  }

  // What 0.2.20 and older left behind: the same files under the old folder name, with their
  // manifest and a config.json from an earlier login.
  async function seedLegacyInstall(userHome: string, roots: ReadonlyArray<readonly string[]> = [sharedRoot]): Promise<void> {
    for (const root of roots) await mkdir(legacyDirectory(userHome, root), { recursive: true })
    await installXingmangAiSkillFiles(bundledRoot, userHome)
    for (const root of roots) {
      await writeFile(path.join(legacyDirectory(userHome, root), XINGMANG_AI_CONFIG_FILE), `${JSON.stringify({
        baseUrl: XINGMANG_AI_DEFAULT_BASE_URL,
        group: IMAGE_SKILL_GROUP_NAMES[0],
        apiKey: 'sk-test-old-login-secret-1234567890',
      })}\n`, 'utf8')
    }
  }

  async function exists(target: string): Promise<boolean> {
    try {
      await readFile(target)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EISDIR') return true
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }

  it('names the bundled skill after its folder so Claude Code and Codex call it the same', async () => {
    const skill = await readFile(path.join(bundledRoot, 'SKILL.md'), 'utf8')
    const frontmatter = skill.split(/^---$/m)[1]
    expect(frontmatter.match(new RegExp(BUNDLED_SKILL_NAME_LINE.source, 'gm'))).toHaveLength(1)
    // Grok only takes lowercase letters, digits and hyphens; it shows the old name as "ai".
    expect(XINGMANG_AI_SKILL_DIRECTORY).toMatch(/^[a-z0-9-]{1,64}$/)
  })

  it('keeps using an old folder at startup, where nothing would move the image tool along with it', async () => {
    const userHome = await temporaryHome()
    await seedLegacyInstall(userHome)

    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({ installed: 0, warnings: [] })
    expect(resolveXingmangAiSkillDirectories(userHome)).toEqual([legacyDirectory(userHome)])
    expect(resolveXingmangAiCodexSkillPath(userHome)).toBe(path.join(legacyDirectory(userHome), 'SKILL.md'))
    expect(await readFile(path.join(legacyDirectory(userHome), 'SKILL.md'), 'utf8')).toContain(`name: ${XINGMANG_AI_LEGACY_SKILL_DIRECTORY}\n`)
    expect(await exists(currentDirectory(userHome))).toBe(false)
  })

  it('renames the old folder at the login sync and takes the user\'s own edits along', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const roots = [sharedRoot, ['.claude', 'skills'], ['.grok', 'skills']] as const
    await seedLegacyInstall(userHome, roots)
    const customized = '# 我自己的参考\n'
    await writeFile(path.join(legacyDirectory(userHome), 'references.md'), customized, 'utf8')
    await writeFile(path.join(legacyDirectory(userHome), 'notes.txt'), '自己记的', 'utf8')
    const { accountService } = loggedInAccount()
    const syncImageMcp = vi.fn(async (_input: { skillDirectory: string; officialCodex: boolean }) => [] as string[])

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, syncImageMcp })

    expect(result).toMatchObject({ ready: true, configured: 3 })
    expect(result.directoryWarnings).toBeUndefined()
    expect(resolveXingmangAiSkillDirectories(userHome)).toEqual(roots.map((root) => currentDirectory(userHome, root)))
    for (const root of roots) {
      expect(await exists(legacyDirectory(userHome, root))).toBe(false)
      const directory = currentDirectory(userHome, root)
      expect(await readFile(path.join(directory, 'SKILL.md'), 'utf8')).toContain('name: images\n')
      expect(parseXingmangAiSkillConfig(JSON.parse(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8'))).apiKey)
        .toBe('sk-test-image-group-secret-12345678')
    }
    expect(await readFile(path.join(currentDirectory(userHome), 'references.md'), 'utf8')).toBe(customized)
    expect(await readFile(path.join(currentDirectory(userHome), 'notes.txt'), 'utf8')).toBe('自己记的')
    // The image tool is registered from the renamed folder in the same sync.
    expect(syncImageMcp).toHaveBeenCalledWith({ skillDirectory: currentDirectory(userHome), officialCodex: false })

    // Later startups install into images and leave the old name alone. The references the user rewrote
    // stay theirs, and are reported so the home page can offer the update.
    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
      installed: 0,
      warnings: [],
      staleCopies: [{ directory: currentDirectory(userHome), kind: 'modified', files: ['references.md'] }],
    })
    expect(await exists(legacyDirectory(userHome))).toBe(false)
  })

  it('also renames an old folder from before the manifest existed', async () => {
    const userHome = await temporaryHome()
    await seedLegacyInstall(userHome)
    await rm(path.join(legacyDirectory(userHome), XINGMANG_AI_MANAGED_MANIFEST_FILE))
    const { accountService } = loggedInAccount()

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(await exists(legacyDirectory(userHome))).toBe(false)
    expect(resolveXingmangAiSkillDirectories(userHome)).toEqual([currentDirectory(userHome)])
  })

  it('leaves an images skill the user made alone and keeps its own skill under the old name', async () => {
    const userHome = await temporaryHome()
    const theirs = currentDirectory(userHome)
    await mkdir(theirs, { recursive: true })
    const theirSkill = '---\nname: images\ndescription: 我自己的图片技能\n---\n'
    const theirConfig = '{"apiKey":"sk-their-own-skill-secret-1234567890"}\n'
    await writeFile(path.join(theirs, 'SKILL.md'), theirSkill, 'utf8')
    await writeFile(path.join(theirs, XINGMANG_AI_CONFIG_FILE), theirConfig, 'utf8')
    const { accountService } = loggedInAccount()
    const syncImageMcp = vi.fn(async (_input: { skillDirectory: string; officialCodex: boolean }) => [] as string[])

    await expect(syncXingmangAiSkill({ accountService, bundledRoot, userHome, syncImageMcp })).resolves.toMatchObject({ ready: true, configured: 1 })
    await clearXingmangAiSkillSecrets(userHome)

    expect(await readFile(path.join(theirs, 'SKILL.md'), 'utf8')).toBe(theirSkill)
    expect(await readFile(path.join(theirs, XINGMANG_AI_CONFIG_FILE), 'utf8')).toBe(theirConfig)
    expect(await exists(path.join(theirs, XINGMANG_AI_MANAGED_MANIFEST_FILE))).toBe(false)
    expect(resolveXingmangAiSkillDirectories(userHome)).toEqual([legacyDirectory(userHome)])
    expect(resolveXingmangAiCodexSkillPath(userHome)).toBe(path.join(legacyDirectory(userHome), 'SKILL.md'))
    // Two skills called images would be indistinguishable in Codex, so ours keeps the old name too.
    expect(await readFile(path.join(legacyDirectory(userHome), 'SKILL.md'), 'utf8')).toContain(`name: ${XINGMANG_AI_LEGACY_SKILL_DIRECTORY}\n`)
    expect(syncImageMcp).toHaveBeenCalledWith({ skillDirectory: legacyDirectory(userHome), officialCodex: false })
  })

  it('clears an untouched old copy an older version installed again beside images', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    // The launcher written at the sync is ours as well: it does not make the old copy look edited.
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome, resolveScriptNode: async () => process.execPath })
    // Going back to an older version puts the old folder back next to images.
    await copyDirectory(currentDirectory(userHome), legacyDirectory(userHome))
    const skillPath = path.join(legacyDirectory(userHome), 'SKILL.md')
    await writeFile(skillPath, (await readFile(skillPath, 'utf8')).replace(BUNDLED_SKILL_NAME_LINE, `name: ${XINGMANG_AI_LEGACY_SKILL_DIRECTORY}`), 'utf8')

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(await exists(legacyDirectory(userHome))).toBe(false)
    expect(await exists(path.join(currentDirectory(userHome), 'SKILL.md'))).toBe(true)
  })

  it('keeps an old copy the user changed and still refreshes its key', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    await copyDirectory(currentDirectory(userHome), legacyDirectory(userHome))
    await writeFile(path.join(legacyDirectory(userHome), 'scripts', 'generate.mjs'), '// 我改过\n', 'utf8')
    await writeFile(path.join(legacyDirectory(userHome), XINGMANG_AI_CONFIG_FILE), '{"baseUrl":"https://xm.solov.cc","group":"图片模型"}\n', 'utf8')

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(await readFile(path.join(legacyDirectory(userHome), 'scripts', 'generate.mjs'), 'utf8')).toBe('// 我改过\n')
    expect(parseXingmangAiSkillConfig(JSON.parse(await readFile(path.join(legacyDirectory(userHome), XINGMANG_AI_CONFIG_FILE), 'utf8'))).apiKey)
      .toBe('sk-test-image-group-secret-12345678')
    await clearXingmangAiSkillSecrets(userHome)
    expect(await readFile(path.join(legacyDirectory(userHome), XINGMANG_AI_CONFIG_FILE), 'utf8')).not.toContain('sk-')
  })

  it('clears the untouched copy an early version left in the Codex skills folder', async () => {
    const userHome = await temporaryHome()
    const early = legacyDirectory(userHome, ['.codex', 'skills'])
    await mkdir(early, { recursive: true })
    await seedLegacyInstall(userHome)
    await copyDirectory(legacyDirectory(userHome), early)
    const { accountService } = loggedInAccount()

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(await exists(early)).toBe(false)
    expect(await exists(path.join(currentDirectory(userHome), 'SKILL.md'))).toBe(true)
  })

  it('never brings the old folder back when other skill work overlaps the login sync', async () => {
    const userHome = await temporaryHome()
    await seedLegacyInstall(userHome)
    const { accountService } = loggedInAccount()

    // Logging out or the startup install while the sync renames: whoever still holds the old path
    // must not create that folder again just to write into it.
    await Promise.all([
      syncXingmangAiSkill({ accountService, bundledRoot, userHome }),
      clearXingmangAiSkillSecrets(userHome),
      installXingmangAiSkillFiles(bundledRoot, userHome),
    ])

    expect(await exists(legacyDirectory(userHome))).toBe(false)
    expect(resolveXingmangAiSkillDirectories(userHome)).toEqual([currentDirectory(userHome)])
  })

  it('moves the Codex on/off entries written before the rename in config.toml and both stored configs', async () => {
    const userHome = await temporaryHome()
    await seedLegacyInstall(userHome)
    const roots = { userHome, codexHome: path.join(userHome, '.codex') }
    const paths = codexConfigSnapshotPaths(roots)
    await mkdir(roots.codexHome, { recursive: true })
    const legacyEntry = `[[skills.config]]\npath = ${JSON.stringify(path.join(legacyDirectory(userHome), 'SKILL.md'))}\nenabled = false\n`
    const otherEntry = `[[skills.config]]\npath = ${JSON.stringify(path.join(userHome, '.agents', 'skills', 'other', 'SKILL.md'))}\nenabled = false\n`
    for (const file of [paths.active, paths.relay, paths.chatgpt]) {
      await writeFile(file, `# 我的注释\nmodel = "gpt-5.4"\n\n${legacyEntry}\n${otherEntry}`, 'utf8')
    }
    // The user turned it off themselves while on Xingmang.
    await writeFile(path.join(roots.codexHome, XINGMANG_AI_CODEX_SKILL_STATE_FILE), '{"version":1,"offByXingmang":false}\n', 'utf8')

    await installXingmangAiSkillFiles(bundledRoot, userHome, { officialCodex: false, renameLegacyDirectory: true })

    const skillPath = path.join(currentDirectory(userHome), 'SKILL.md')
    expect(resolveXingmangAiCodexSkillPath(userHome)).toBe(skillPath)
    for (const file of [paths.active, paths.relay, paths.chatgpt]) {
      const text = await readFile(file, 'utf8')
      expect(text, file).toContain('# 我的注释')
      expect(TOML.parse(text), file).toMatchObject({
        skills: { config: [
          { path: skillPath, enabled: false },
          { path: path.join(userHome, '.agents', 'skills', 'other', 'SKILL.md'), enabled: false },
        ] },
      })
    }
    await expect(syncXingmangAiSkillCodexAvailability({ userHome, officialCodex: false, configPath: paths.active }))
      .resolves.toEqual({ changed: false, enabled: false })
  })

  it('drops an entry written before the rename when the new folder already has one', () => {
    const userHome = path.resolve(os.tmpdir(), 'home')
    const skillPath = path.join(userHome, '.agents', 'skills', XINGMANG_AI_SKILL_DIRECTORY, 'SKILL.md')
    const legacyPath = path.join(userHome, '.agents', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY, 'SKILL.md')
    const config: Record<string, unknown> = {
      skills: { config: [{ path: legacyPath, enabled: true }, { path: skillPath, enabled: false }] },
    }
    expect(moveLegacyXingmangAiSkillCodexEntries(config, skillPath)).toBe(true)
    expect(config).toEqual({ skills: { config: [{ path: skillPath, enabled: false }] } })
    // Still on the old name, images belongs to the user: its entry is theirs.
    const theirs: Record<string, unknown> = { skills: { config: [{ path: skillPath, enabled: false }] } }
    expect(moveLegacyXingmangAiSkillCodexEntries(theirs, legacyPath)).toBe(false)
    expect(theirs).toEqual({ skills: { config: [{ path: skillPath, enabled: false }] } })
  })

  it('leaves the on/off entry of an images skill the user made alone', async () => {
    const userHome = await temporaryHome()
    await mkdir(currentDirectory(userHome), { recursive: true })
    await writeFile(path.join(currentDirectory(userHome), 'SKILL.md'), '---\nname: images\ndescription: mine\n---\n', 'utf8')
    const configPath = path.join(userHome, '.codex', 'config.toml')
    await mkdir(path.dirname(configPath), { recursive: true })
    const theirs = `[[skills.config]]\npath = ${JSON.stringify(path.join(currentDirectory(userHome), 'SKILL.md'))}\nenabled = false\n`
    await writeFile(configPath, theirs, 'utf8')

    await installXingmangAiSkillFiles(bundledRoot, userHome, { officialCodex: false, renameLegacyDirectory: true })

    expect(await readFile(configPath, 'utf8')).toBe(theirs)
  })
})

// 0.2.24 深查 R1：取明文跟登录共用按出口 IP 的严格限流，以前每次开机都给两把各取一次。现在把这台电脑已经
// 知道明文的几把交给签发那一步认，自己写进技能配置的两把也记下来，下次开机认得出就不再取。
// 「星芒画图 skill 优化需求」A3. Folders without a manifest were only recognized when they held the
// 0.1.28 files; every other version looked edited and was kept as it was, old group names included.
describe('xingmang-ai-skill versions shipped before this one', () => {
  const historyRoot = path.join(__dirname, 'test-fixtures', 'xingmang-ai-skill-history')
  const sharedRoot = ['.agents', 'skills'] as const

  function legacyDirectory(userHome: string, root: readonly string[] = sharedRoot): string {
    return path.join(userHome, ...root, XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
  }

  function currentDirectory(userHome: string, root: readonly string[] = sharedRoot): string {
    return path.join(userHome, ...root, XINGMANG_AI_SKILL_DIRECTORY)
  }

  // The files exactly as that version shipped them, under the old folder name and with no manifest:
  // what 0.1.28 and 0.1.29 wrote, and what a folder copied from elsewhere looks like.
  async function seedShippedVersion(directory: string, version: string, transform: (content: string) => string = (content) => content): Promise<void> {
    await copyDirectory(path.join(historyRoot, version), directory)
    for (const relative of ['SKILL.md', 'references.md', path.join('scripts', 'generate.mjs'), path.join('scripts', 'mcp-server.mjs')]) {
      const filePath = path.join(directory, relative)
      if (fs.existsSync(filePath)) await writeFile(filePath, transform(await readFile(filePath, 'utf8')), 'utf8')
    }
  }

  async function expectCurrentVersion(directory: string): Promise<void> {
    for (const relative of ['SKILL.md', 'references.md', path.join('scripts', 'generate.mjs'), path.join('scripts', 'mcp-server.mjs')]) {
      expect(await readFile(path.join(directory, relative), 'utf8'), relative).toBe(await readFile(path.join(bundledRoot, relative), 'utf8'))
    }
    expect(isXingmangAiSkillInstalled(directory)).toBe(true)
  }

  it.each(['2026-09-02', '2026-09-03', '2026-09-30'])('brings a folder from %s without a manifest up to this version under the new name', async (version) => {
    const userHome = await temporaryHome()
    await seedShippedVersion(legacyDirectory(userHome), version)
    const { accountService } = loggedInAccount()

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(result).toMatchObject({ ready: true, configured: 1 })
    expect(result.staleCopies).toBeUndefined()
    expect(fs.existsSync(legacyDirectory(userHome))).toBe(false)
    await expectCurrentVersion(currentDirectory(userHome))
    expect(inspectXingmangAiSkillStaleCopies(bundledRoot, userHome)).toEqual([])
  })

  it('also upgrades such a folder at startup, before any login renames it', async () => {
    const userHome = await temporaryHome()
    await seedShippedVersion(legacyDirectory(userHome), '2026-09-03')

    await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({ installed: 1, warnings: [] })

    expect(await readFile(path.join(legacyDirectory(userHome), 'references.md'), 'utf8'))
      .toBe(await readFile(path.join(bundledRoot, 'references.md'), 'utf8'))
    expect(await readFile(path.join(legacyDirectory(userHome), 'SKILL.md'), 'utf8')).not.toContain('GPT-中转/订阅')
  })

  it('counts a shipped file whose line endings became CRLF as untouched', async () => {
    const userHome = await temporaryHome()
    await seedShippedVersion(legacyDirectory(userHome), '2026-09-03', (content) => content.replace(/\n/g, '\r\n'))
    const { accountService } = loggedInAccount()

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(result.staleCopies).toBeUndefined()
    await expectCurrentVersion(currentDirectory(userHome))
  })

  it('clears an untouched copy of any shipped version left in the Codex skills folder', async () => {
    const userHome = await temporaryHome()
    const early = legacyDirectory(userHome, ['.codex', 'skills'])
    await seedShippedVersion(early, '2026-09-03')
    await seedShippedVersion(legacyDirectory(userHome), '2026-09-30')
    const { accountService } = loggedInAccount()

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    // One picture skill is left for Codex to list.
    expect(result.staleCopies).toBeUndefined()
    expect(fs.existsSync(early)).toBe(false)
    expect(fs.existsSync(legacyDirectory(userHome))).toBe(false)
    await expectCurrentVersion(currentDirectory(userHome))
  })

  it('keeps an old folder changed by one character, reports it, and replaces it only when asked', async () => {
    const userHome = await temporaryHome()
    await seedShippedVersion(legacyDirectory(userHome), '2026-09-03')
    const skillPath = path.join(legacyDirectory(userHome), 'SKILL.md')
    const customized = (await readFile(skillPath, 'utf8')).replace('# 星芒AI', '# 星芒AI！')
    expect(customized).toContain('# 星芒AI！')
    await writeFile(skillPath, customized, 'utf8')
    const { accountService } = loggedInAccount()

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    const directory = currentDirectory(userHome)
    expect(result).toMatchObject({ ready: true, staleCopies: [{ directory, kind: 'modified', files: ['SKILL.md'] }] })
    // Not a failure: nothing here goes where the reasons a sync did not finish go.
    expect(result.directoryWarnings).toBeUndefined()
    expect(await readFile(path.join(directory, 'SKILL.md'), 'utf8')).toBe(customized)
    // The files the user never touched are current all the same.
    expect(await readFile(path.join(directory, 'scripts', 'generate.mjs'), 'utf8'))
      .toBe(await readFile(path.join(bundledRoot, 'scripts', 'generate.mjs'), 'utf8'))

    await expect(updateStaleXingmangAiSkillCopies(bundledRoot, userHome)).resolves.toEqual({ updated: 1, warnings: [], remaining: [] })

    await expectCurrentVersion(directory)
    expect(await readFile(path.join(directory, `SKILL.md${XINGMANG_AI_SKILL_BACKUP_SUFFIX}`), 'utf8')).toBe(customized)
    // The copy kept aside is not counted as an edit, and the key written at the sync is still there.
    expect((await syncXingmangAiSkill({ accountService, bundledRoot, userHome })).staleCopies).toBeUndefined()
    expect(parseXingmangAiSkillConfig(JSON.parse(await readFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), 'utf8'))).apiKey)
      .toBe('sk-test-image-group-secret-12345678')
  })

  it('takes a changed old folder beside images out of use only when asked, and keeps what the user wrote', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    const legacy = legacyDirectory(userHome)
    await seedShippedVersion(legacy, '2026-09-03')
    const customized = '// 我改过\n'
    await writeFile(path.join(legacy, 'scripts', 'generate.mjs'), customized, 'utf8')
    const oldSkill = await readFile(path.join(legacy, 'SKILL.md'), 'utf8')

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(result.staleCopies).toEqual([{ directory: legacy, kind: 'duplicate', files: [] }])
    expect(await readFile(path.join(legacy, 'SKILL.md'), 'utf8')).toBe(oldSkill)
    expect(fs.existsSync(path.join(legacy, XINGMANG_AI_CONFIG_FILE))).toBe(true)

    await expect(updateStaleXingmangAiSkillCopies(bundledRoot, userHome)).resolves.toEqual({ updated: 1, warnings: [], remaining: [] })

    // Without a SKILL.md no tool lists it, and it no longer holds a key.
    expect(fs.existsSync(path.join(legacy, 'SKILL.md'))).toBe(false)
    expect(fs.existsSync(path.join(legacy, XINGMANG_AI_CONFIG_FILE))).toBe(false)
    expect(await readFile(path.join(legacy, `SKILL.md${XINGMANG_AI_SKILL_BACKUP_SUFFIX}`), 'utf8')).toBe(oldSkill)
    expect(await readFile(path.join(legacy, 'scripts', 'generate.mjs'), 'utf8')).toBe(customized)
    await expectCurrentVersion(currentDirectory(userHome))

    // Later syncs neither bring it back nor write a key into it again.
    const later = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    expect(later).toMatchObject({ ready: true, configured: 1 })
    expect(later.staleCopies).toBeUndefined()
    expect(fs.existsSync(path.join(legacy, 'SKILL.md'))).toBe(false)
    expect(fs.existsSync(path.join(legacy, XINGMANG_AI_CONFIG_FILE))).toBe(false)
    expect(resolveXingmangAiSkillDirectories(userHome)).toEqual([currentDirectory(userHome)])
  })

  it('does the same for a changed copy in the Codex skills folder', async () => {
    const userHome = await temporaryHome()
    const early = legacyDirectory(userHome, ['.codex', 'skills'])
    await seedShippedVersion(early, '2026-09-03')
    await writeFile(path.join(early, 'references.md'), '# 我自己的参考\n', 'utf8')
    const { accountService } = loggedInAccount()

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(result.staleCopies).toEqual([{ directory: early, kind: 'duplicate', files: [] }])
    await updateStaleXingmangAiSkillCopies(bundledRoot, userHome)
    expect(fs.existsSync(path.join(early, 'SKILL.md'))).toBe(false)
    expect(await readFile(path.join(early, 'references.md'), 'utf8')).toBe('# 我自己的参考\n')
    expect(inspectXingmangAiSkillStaleCopies(bundledRoot, userHome)).toEqual([])
  })

  it('leaves an images skill the user made out of all this', async () => {
    const userHome = await temporaryHome()
    const theirs = currentDirectory(userHome)
    await mkdir(path.join(theirs, 'scripts'), { recursive: true })
    await writeFile(path.join(theirs, 'SKILL.md'), '---\nname: images\ndescription: 我自己的图片技能\n---\n', 'utf8')
    await writeFile(path.join(theirs, 'scripts', 'generate.mjs'), '// 我自己的脚本\n', 'utf8')
    const { accountService } = loggedInAccount()

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome })

    expect(result.staleCopies).toBeUndefined()
    await expect(updateStaleXingmangAiSkillCopies(bundledRoot, userHome)).resolves.toEqual({ updated: 0, warnings: [], remaining: [] })
    expect(await readFile(path.join(theirs, 'scripts', 'generate.mjs'), 'utf8')).toBe('// 我自己的脚本\n')
    expect(fs.existsSync(path.join(theirs, `SKILL.md${XINGMANG_AI_SKILL_BACKUP_SUFFIX}`))).toBe(false)
  })

  it('stops before replacing a changed file it cannot keep a copy of', async () => {
    const userHome = await temporaryHome()
    await installXingmangAiSkillFiles(bundledRoot, userHome)
    const directory = currentDirectory(userHome)
    const huge = `# 我改过\n${'很长的一段'.repeat(400_000)}`
    await writeFile(path.join(directory, 'references.md'), huge, 'utf8')
    expect(inspectXingmangAiSkillStaleCopies(bundledRoot, userHome)).toEqual([{ directory, kind: 'modified', files: ['references.md'] }])

    const result = await updateStaleXingmangAiSkillCopies(bundledRoot, userHome)

    expect(result.updated).toBe(0)
    expect(result.warnings).toHaveLength(1)
    expect(result.remaining).toEqual([{ directory, kind: 'modified', files: ['references.md'] }])
    expect(await readFile(path.join(directory, 'references.md'), 'utf8')).toBe(huge)
  })

  it('describes what it found for the log without the home folder in it', async () => {
    const userHome = await temporaryHome()
    const modified = describeXingmangAiSkillStaleCopy({ directory: currentDirectory(userHome), kind: 'modified', files: ['SKILL.md', 'scripts/generate.mjs'] }, userHome)
    const duplicate = describeXingmangAiSkillStaleCopy({ directory: legacyDirectory(userHome, ['.codex', 'skills']), kind: 'duplicate', files: [] }, userHome)

    expect(modified).toBe('画图技能没有更新到这一版：~/.agents/skills/images 里有改过的文件（SKILL.md、scripts/generate.mjs），留着没动')
    expect(duplicate).toBe('画图技能有两份：~/.codex/skills/星芒AI 是改过的旧文件夹，和新的一份并排')
    expect(`${modified}${duplicate}`).not.toContain(userHome)
  })

  it('gives each state its own fingerprint, so a dismissed notice comes back only when something changed', async () => {
    const userHome = await temporaryHome()
    const directory = currentDirectory(userHome)
    const one = [{ directory, kind: 'modified' as const, files: ['SKILL.md'] }]
    const two = [{ directory, kind: 'modified' as const, files: ['SKILL.md', 'references.md'] }]

    const fingerprint = xingmangAiSkillStaleFingerprint(bundledRoot, one)
    expect(fingerprint).toMatch(/^[a-f0-9]{32}$/)
    expect(xingmangAiSkillStaleFingerprint(bundledRoot, [...one])).toBe(fingerprint)
    expect(xingmangAiSkillStaleFingerprint(bundledRoot, two)).not.toBe(fingerprint)

    // A release that ships different skill files asks once more.
    const nextRelease = path.join(userHome, 'next-release')
    await copyDirectory(bundledRoot, nextRelease)
    await writeFile(path.join(nextRelease, 'references.md'), `${await readFile(path.join(bundledRoot, 'references.md'), 'utf8')}\n下一版多了一行\n`, 'utf8')
    expect(xingmangAiSkillStaleFingerprint(nextRelease, one)).not.toBe(fingerprint)
  })

  describe('with random inputs', () => {
    // 客户的值不动：不管改了哪里、改成什么，只要不是发过的某一版的原样，装文件那一步就一个字不碰它。
    it('never replaces a shipped file once anything in it was edited', async () => {
      const shipped = await readFile(path.join(historyRoot, '2026-09-03', 'SKILL.md'), 'utf8')
      const edit = fc.record({
        at: fc.nat({ max: shipped.length }),
        remove: fc.nat({ max: 12 }),
        // A lone \r in front of a \n would only turn that line ending into CRLF, which counts as untouched.
        insert: fc.string({ maxLength: 12 }).map((text) => text.replace(/\r/g, '')),
      }).map(({ at, remove, insert }) => `${shipped.slice(0, at)}${insert}${shipped.slice(at + remove)}`)
        .filter((edited) => edited.replace(/\r\n/g, '\n') !== shipped)
      // 随机的只有 SKILL.md，所以 09-03 那个没有清单的旧文件夹只拷一次、装一次：没改过的 references.md、
      // generate.mjs 换成这一版、缺的脚本补上，在这里核一次。以前每一轮都新建一个家目录从头装，每轮把另外九个文件
      // 原子写一遍（每个都刷盘），轮轮一样；Windows runner 上一轮 0.5～0.75 秒，40 轮在慢的那台上过了 30 秒
      // （2026-12-06 #2298、#2299）。超时后没跑完的几轮还在后台建家目录，后面的用例收尾去删时报 ENOTEMPTY。
      const userHome = await temporaryHome()
      const directory = legacyDirectory(userHome)
      const skillPath = path.join(directory, 'SKILL.md')
      const manifestPath = path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE)
      await seedShippedVersion(directory, '2026-09-03')
      await writeFile(skillPath, `${shipped}\n我改过\n`, 'utf8')
      await expect(installXingmangAiSkillFiles(bundledRoot, userHome)).resolves.toEqual({
        installed: 1,
        warnings: [],
        staleCopies: [{ directory, kind: 'modified', files: ['SKILL.md'] }],
      })
      // 清单里没有 SKILL.md 这一项，跟没有清单时一样，SKILL.md 改没改过只能靠发过的那张表认。每一轮把清单放回
      // 这一份，不删掉重建：重建要多两次原子写，慢 runner 上一次就要一两百毫秒。
      const manifest = await readFile(manifestPath, 'utf8')
      expect(JSON.parse(manifest).files).not.toHaveProperty('SKILL.md')
      await fc.assert(fc.asyncProperty(edit, async (edited) => {
        await writeFile(manifestPath, manifest, 'utf8')
        await writeFile(skillPath, edited, 'utf8')

        const result = await installXingmangAiSkillFiles(bundledRoot, userHome)

        expect(await readFile(skillPath, 'utf8')).toBe(edited)
        expect(result.staleCopies).toEqual([{ directory, kind: 'modified', files: ['SKILL.md'] }])
      }), { numRuns: 40 })
    })
  })
})

describe('xingmang-ai-skill reusing plaintexts this machine already holds', () => {
  const codexTool: StoredManagedCliKey = {
    id: 7,
    provider: 'codex',
    group: managedCliKeyProfiles.codex.group,
    name: managedCliKeyProfiles.codex.keyName,
    key: 'sk-test-codex-group-secret-12345678',
  }
  const written: ManagedSkillKeys = {
    codex: { id: 7, group: managedCliKeyProfiles.codex.group, name: managedCliKeyProfiles.codex.keyName, key: 'sk-test-codex-group-secret-12345678' },
    image: { id: 42, group: '图片模型', name: XINGMANG_AI_SKILL_KEY_NAME, key: 'sk-test-image-group-secret-12345678' },
  }

  function keyStore(remembered?: ManagedSkillKeys, siteId = 'solov') {
    return {
      read: vi.fn(async (_userId: number): Promise<StoredManagedCliKey[]> => [codexTool]),
      getSiteId: () => siteId,
      readSkillKeys: vi.fn(async (_userId: number) => remembered),
      saveSkillKeys: vi.fn(async (_userId: number, _keys: ManagedSkillKeys) => undefined),
    }
  }

  function onSite(account: ReturnType<typeof loggedInAccount>, revisions: number[] = [3]) {
    let call = 0
    return Object.assign(account.accountService, {
      getActiveSiteId: () => 'solov' as const,
      getSessionRevision: () => revisions[Math.min(call++, revisions.length - 1)],
    })
  }

  it('offers the tool keys and the ones it wrote last time, then remembers what it wrote', async () => {
    const userHome = await temporaryHome()
    const account = loggedInAccount()
    const oldImage = { id: 41, group: '图片模型', name: XINGMANG_AI_SKILL_KEY_NAME, key: 'sk-old-image-group-secret-123456' }
    const store = keyStore({ image: oldImage })

    const result = await syncXingmangAiSkill({ accountService: onSite(account), bundledRoot, userHome, keyStore: store })

    expect(result.ready).toBe(true)
    const knownKeys = [{ id: 7, key: codexTool.key }, { id: 41, key: oldImage.key }]
    expect(account.provisionCliKey).toHaveBeenCalledWith({ name: managedCliKeyProfiles.codex.keyName, group: managedCliKeyProfiles.codex.group, knownKeys })
    expect(account.provisionCliKey).toHaveBeenCalledWith({ name: XINGMANG_AI_SKILL_KEY_NAME, group: '图片模型', knownKeys })
    expect(store.read).toHaveBeenCalledWith(9)
    expect(store.saveSkillKeys).toHaveBeenCalledTimes(1)
    expect(store.saveSkillKeys).toHaveBeenCalledWith(9, written)
  })

  it('does not write the cache again when it wrote the keys it remembered', async () => {
    const userHome = await temporaryHome()
    const account = loggedInAccount()
    const store = keyStore(written)

    await syncXingmangAiSkill({ accountService: onSite(account), bundledRoot, userHome, keyStore: store })

    expect(store.saveSkillKeys).not.toHaveBeenCalled()
  })

  it('keeps the one it could not get this time, and drops the image key once the account has no image group', async () => {
    const userHome = await temporaryHome()
    const failing = loggedInAccount({
      provision: vi.fn(async (input: { name?: string; group?: string } = {}) => {
        if (input.name === XINGMANG_AI_SKILL_KEY_NAME) throw new Error('服务暂时不可用')
        return { id: 8, name: input.name ?? 'generated', key: 'sk-test-new-codex-secret-12345678' }
      }),
    })
    const store = keyStore(written)
    await syncXingmangAiSkill({ accountService: onSite(failing), bundledRoot, userHome, keyStore: store })
    expect(store.saveSkillKeys).toHaveBeenCalledWith(9, {
      codex: { id: 8, group: managedCliKeyProfiles.codex.group, name: managedCliKeyProfiles.codex.keyName, key: 'sk-test-new-codex-secret-12345678' },
      image: written.image,
    })

    const noImageGroup = loggedInAccount({ groups: [{ name: 'GPT' }] })
    const later = keyStore(written)
    await syncXingmangAiSkill({ accountService: onSite(noImageGroup), bundledRoot, userHome, keyStore: later })
    expect(later.saveSkillKeys).toHaveBeenCalledWith(9, { codex: written.codex })
  })

  it('neither offers nor fills a cache that belongs to the other site', async () => {
    const userHome = await temporaryHome()
    const account = loggedInAccount()
    const store = keyStore(written, 'solov-api')

    await syncXingmangAiSkill({ accountService: onSite(account), bundledRoot, userHome, keyStore: store })

    expect(account.provisionCliKey).toHaveBeenCalledWith({ name: managedCliKeyProfiles.codex.keyName, group: managedCliKeyProfiles.codex.group })
    expect(account.provisionCliKey).toHaveBeenCalledWith({ name: XINGMANG_AI_SKILL_KEY_NAME, group: '图片模型' })
    expect(store.read).not.toHaveBeenCalled()
    expect(store.saveSkillKeys).not.toHaveBeenCalled()
  })

  it('does not remember or write keys when the login changed before it could save them', async () => {
    const userHome = await temporaryHome()
    let revision = 3
    const account = loggedInAccount({
      provision: vi.fn(async (input: { name?: string; group?: string } = {}) => {
        const image = input.name === XINGMANG_AI_SKILL_KEY_NAME
        if (image) revision = 4
        return {
          id: image ? 42 : 7,
          name: input.name ?? 'generated',
          key: image ? 'sk-test-image-group-secret-12345678' : 'sk-test-codex-group-secret-12345678',
        }
      }),
    })
    const store = keyStore()
    const accountService = Object.assign(account.accountService, {
      getActiveSiteId: () => 'solov' as const,
      getSessionRevision: () => revision,
    })

    await expect(syncXingmangAiSkill({ accountService, bundledRoot, userHome, keyStore: store }))
      .rejects.toThrow(NewApiSessionChangedError)

    expect(store.saveSkillKeys).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(resolveXingmangAiSkillDirectories(userHome)[0], XINGMANG_AI_CONFIG_FILE))).toBe(false)
  })

  it('goes on revealing as before when the cache cannot be read or saved', async () => {
    const userHome = await temporaryHome()
    const account = loggedInAccount()
    const store = {
      ...keyStore(),
      read: vi.fn(async (): Promise<StoredManagedCliKey[]> => { throw new Error('系统安全存储不可用') }),
      readSkillKeys: vi.fn(async (): Promise<ManagedSkillKeys | undefined> => { throw new Error('系统安全存储不可用') }),
      saveSkillKeys: vi.fn(async (): Promise<void> => { throw new Error('系统安全存储不可用') }),
    }

    const result = await syncXingmangAiSkill({ accountService: onSite(account), bundledRoot, userHome, keyStore: store })

    expect(result.ready).toBe(true)
    expect(account.provisionCliKey).toHaveBeenCalledWith({ name: managedCliKeyProfiles.codex.keyName, group: managedCliKeyProfiles.codex.group })
    expect(parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome))).apiKey).toBe('sk-test-image-group-secret-12345678')
  })

  it('leaves a skill config alone when this sync would write the same thing', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    const configPath = path.join(resolveXingmangAiSkillDirectories(userHome)[0], XINGMANG_AI_CONFIG_FILE)
    const past = new Date('2026-01-01T00:00:00.000Z')
    fs.utimesSync(configPath, past, past)

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    expect(fs.statSync(configPath).mtime.getTime()).toBe(past.getTime())

    const replaced = loggedInAccount({
      provision: vi.fn(async (input: { name?: string } = {}) => ({ id: 50, name: input.name ?? 'generated', key: 'sk-test-replaced-secret-12345678' })),
    })
    await syncXingmangAiSkill({ accountService: replaced.accountService, bundledRoot, userHome })
    expect(fs.statSync(configPath).mtime.getTime()).not.toBe(past.getTime())
    expect(parseXingmangAiSkillConfig(JSON.parse(await readInstalledConfig(userHome))).apiKey).toBe('sk-test-replaced-secret-12345678')
  })
})

describe('describeImageMcpWarnings', () => {
  it('stays silent when the image tool registered everywhere', () => {
    expect(describeImageMcpWarnings([])).toBeUndefined()
  })

  it('points a machine without the runtime at the runtime card', () => {
    const text = describeImageMcpWarnings([XINGMANG_IMAGE_MCP_NO_NODE_WARNING])
    expect(text).toContain('运行环境')
    expect(text).toContain('重新同步')
    expect(text).not.toContain('Node.js')
  })

  it('names the tools that missed it without leaking the raw error', () => {
    const text = describeImageMcpWarnings([
      'claude：EBUSY: resource busy or locked, open \'C:\\Users\\peaker\\.claude.json\'',
      'grok：配置读不懂',
    ])
    expect(text).toContain('Claude Code、Grok CLI')
    expect(text).toContain('重新同步')
    expect(text).not.toMatch(/EBUSY|\.claude\.json|peaker|TOML/)
  })

  it('falls back to a generic sentence when no tool is named', () => {
    expect(describeImageMcpWarnings(['写入失败'])).toContain('images 尚未安装到 AI 工具')
  })
})

describe('followXingmangAiSkillRoute', () => {
  const directOrigin = 'https://xm-direct.solov.cc'
  const historyOrigin = 'https://api.solov.cc'
  const historyDirect = 'https://api-direct.solov.cc'
  const image = { id: 7, group: '图片模型-中转/订阅', name: XINGMANG_AI_SKILL_KEY_NAME, key: 'sk-test-route-image' }
  const codex = { id: 8, group: 'GPT', name: 'codex', key: 'sk-test-route-codex' }
  const historyImage = { ...image, group: 'GPT-image2', key: 'sk-test-history-image' }
  const imageConfig = { group: image.group, keyId: image.id, apiKey: image.key }
  const codexConfig = { codexGroup: codex.group, codexKeyId: codex.id, codexApiKey: codex.key }
  const config = { baseUrl: XINGMANG_AI_DEFAULT_BASE_URL, ...imageConfig }
  const historyConfig = { baseUrl: historyOrigin, group: historyImage.group, keyId: historyImage.id, apiKey: historyImage.key }

  function route(userHome: string, siteId = 'solov', keys: ManagedSkillKeys = siteId === 'solov' ? { image, codex } : { image: historyImage }) {
    const account: XingmangAiSkillRouteAccount = {
      siteId, userId: 9,
      current: () => true,
      keyStore: { getSiteId: () => siteId, readSkillKeys: vi.fn(async () => keys) },
      assertKeyNotRevoked: vi.fn(),
    }
    return { userHome, siteId, baseUrl: siteId === 'solov' ? directOrigin : historyDirect, account }
  }

  async function writeSkillConfig(userHome: string, content: string): Promise<string> {
    const directory = await seedOwnedSkillDirectory(userHome)
    const file = path.join(directory, XINGMANG_AI_CONFIG_FILE)
    await writeFile(file, content)
    return file
  }

  it('checks skill usage against the installed copy after failed writes, edits and logout without changing it', async () => {
    const userHome = await temporaryHome()
    const usage = {
      image: { id: image.id, group: image.group, digest: managedKeyDigest(image.key) },
      codex: { id: codex.id, group: codex.group, digest: managedKeyDigest(codex.key) },
    }
    const inspect = () => inspectXingmangAiSkillKeyIds(userHome, 'solov', usage)
    await expect(inspect()).resolves.toEqual([])
    const file = await writeSkillConfig(userHome, JSON.stringify({ ...config, ...codexConfig }))
    await expect(inspect()).resolves.toEqual([])
    const directory = path.dirname(file)
    await mkdir(path.join(directory, 'scripts'))
    for (const relative of XINGMANG_AI_BUNDLED_FILES) await writeFile(path.join(directory, relative), 'fixture')
    await expect(inspect()).resolves.toEqual([image.id, codex.id])
    const first = await readFile(file, 'utf8')
    expect(first).toBe(JSON.stringify({ ...config, ...codexConfig }))
    for (const changed of [
      { ...config, keyId: 99 }, { ...config, apiKey: 'sk-unrelated-test-value' }, { ...config, group: 'another' },
      { ...config, baseUrl: historyOrigin }, { ...config, unsupported: true }, { group: config.group }, { ...config, keyId: undefined },
      { group: config.group, ...codexConfig, codexApiKey: image.key }, { ...config, ...codexConfig, codexKeyId: 999 },
    ]) {
      const raw = JSON.stringify(changed)
      await writeFile(file, raw)
      await expect(inspect()).resolves.toEqual([])
      expect(await readFile(file, 'utf8')).toBe(raw)
    }
    await writeFile(file, '{')
    await expect(inspect()).resolves.toEqual([])
    await writeFile(file, JSON.stringify(config))
    await expect(inspect()).resolves.toEqual([image.id])
    await writeFile(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE), '{}')
    await expect(inspect()).resolves.toEqual([])
  })

  it('only recognizes the history site image slot in a managed skill usage check', async () => {
    const userHome = await temporaryHome()
    const file = await writeSkillConfig(userHome, JSON.stringify(historyConfig))
    const directory = path.dirname(file)
    await mkdir(path.join(directory, 'scripts'))
    for (const relative of XINGMANG_AI_BUNDLED_FILES) await writeFile(path.join(directory, relative), 'fixture')
    const usage = {
      image: { id: historyImage.id, group: historyImage.group, digest: managedKeyDigest(historyImage.key) },
      codex: { id: codex.id, group: codex.group, digest: managedKeyDigest(codex.key) },
    }
    const inspect = () => inspectXingmangAiSkillKeyIds(userHome, 'solov-api', usage)
    await expect(inspect()).resolves.toEqual([historyImage.id])
    await writeFile(file, JSON.stringify({ ...historyConfig, ...codexConfig }))
    await expect(inspect()).resolves.toEqual([])
    await writeFile(file, JSON.stringify({ ...historyConfig, baseUrl: undefined }))
    await expect(inspect()).resolves.toEqual([])
  })

  describe('readInstalledXingmangAiSkillKeyIds', () => {
    it.each(['skill', 'manifest', 'optional home', 'old copy'] as const)('refuses to clear usage when the %s cannot be checked', async (part) => {
      const home = await temporaryHome()
      const file = await writeSkillConfig(home, JSON.stringify(config))
      const directory = path.dirname(file)
      await writeFile(path.join(directory, 'SKILL.md'), 'fixture')
      const legacy = path.join(home, '.gemini', 'skills', XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
      await mkdir(legacy, { recursive: true })
      await writeFile(path.join(legacy, 'SKILL.md'), 'older version')
      await writeFile(path.join(legacy, XINGMANG_AI_CONFIG_FILE), JSON.stringify(historyConfig))
      const blocked = {
        skill: path.join(directory, 'SKILL.md'),
        manifest: path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE),
        'optional home': path.join(home, '.claude'),
        'old copy': path.join(legacy, 'SKILL.md'),
      }[part]
      const lstat = fs.lstatSync
      const check = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
        if (String(target) === blocked) throw Object.assign(new Error('private detail'), { code: 'EACCES' })
        return lstat(target, options)
      }) as typeof fs.lstatSync)
      try {
        for (const site of ['solov', 'solov-api'] as const) {
          await expect(readInstalledXingmangAiSkillKeyIds(home, site)).rejects.toThrow('无法核实画图技能')
        }
      } finally {
        check.mockRestore()
      }
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).resolves.toEqual([image.id])
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov-api')).resolves.toEqual([historyImage.id])
    })

    it('distinguishes an absent skill from an unverifiable entry and leaves customer skills alone', async () => {
      const home = await temporaryHome()
      const file = await writeSkillConfig(home, JSON.stringify(config))
      const skill = path.join(path.dirname(file), 'SKILL.md')
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).resolves.toEqual([])
      await mkdir(skill)
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).rejects.toThrow('无法核实画图技能')
      await rm(skill, { recursive: true })
      await rm(path.join(path.dirname(file), XINGMANG_AI_MANAGED_MANIFEST_FILE))
      await writeFile(skill, 'customer skill')
      await writeFile(file, 'customer settings')
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).resolves.toEqual([])
      expect(await readFile(file, 'utf8')).toBe('customer settings')
    })

    it('includes a shipped copy without its manifest alongside an older installation', async () => {
      const home = await temporaryHome()
      const file = await writeSkillConfig(home, JSON.stringify(config))
      const directory = path.dirname(file)
      await rm(path.join(directory, XINGMANG_AI_MANAGED_MANIFEST_FILE))
      await copyFile(path.join(__dirname, 'test-fixtures', 'xingmang-ai-skill-history', '2026-11-12', 'SKILL.md'), path.join(directory, 'SKILL.md'))
      const legacy = path.join(path.dirname(directory), XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
      await mkdir(legacy)
      await writeFile(path.join(legacy, 'SKILL.md'), 'old copy')
      await writeFile(path.join(legacy, XINGMANG_AI_CONFIG_FILE), JSON.stringify({ ...imageConfig, ...codexConfig }))
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).resolves.toEqual([image.id, codex.id])
      await writeFile(path.join(legacy, XINGMANG_AI_CONFIG_FILE), JSON.stringify(codexConfig))
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).resolves.toEqual([image.id, codex.id])
    })

    it('does not discard the current drawing tools when their ownership cannot be confirmed', async () => {
      const home = await temporaryHome()
      const directory = resolveXingmangAiSkillDirectories(home)[0]
      await copyDirectory(bundledRoot, directory)
      await fs.promises.appendFile(path.join(directory, 'SKILL.md'), '\nUser notes\n')
      const file = path.join(directory, XINGMANG_AI_CONFIG_FILE)
      const raw = JSON.stringify(config)
      await writeFile(file, raw)
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).rejects.toThrow('无法核实画图技能')
      expect(await readFile(file, 'utf8')).toBe(raw)
      await rm(file)
      await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).resolves.toEqual([])
    })

    it('uses the same origin as the drawing tools for both slots without crossing sites', async () => {
      const home = await temporaryHome()
      const file = await writeSkillConfig(home, '')
      await writeFile(path.join(path.dirname(file), 'SKILL.md'), 'fixture')
      for (const [site, other, origin] of [['solov', 'solov-api', directOrigin], ['solov-api', 'solov', historyDirect]] as const) {
        const raw = JSON.stringify({ ...config, ...codexConfig, baseUrl: origin + '/v1/' })
        await writeFile(file, raw)
        await expect(readInstalledXingmangAiSkillKeyIds(home, site)).resolves.toEqual([image.id, codex.id])
        await expect(readInstalledXingmangAiSkillKeyIds(home, other)).resolves.toEqual([])
        expect(await readFile(file, 'utf8')).toBe(raw)
      }
    })

    it('requires a verifiable site and safe identifiers for every configured slot', async () => {
      const home = await temporaryHome()
      const file = await writeSkillConfig(home, '')
      await writeFile(path.join(path.dirname(file), 'SKILL.md'), 'fixture')
      for (const change of [{ baseUrl: 'unknown' }, { baseUrl: 1 }, { keyId: Number.MAX_SAFE_INTEGER + 1 }, { codexKeyId: null }]) {
        await writeFile(file, JSON.stringify({ ...config, ...codexConfig, ...change }))
        await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).rejects.toThrow('无法核实画图技能')
      }
      await fc.assert(fc.asyncProperty(fc.string({ maxLength: 48 }), async (extra) => {
        await writeFile(file, JSON.stringify({ ...imageConfig, extra }))
        await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov')).resolves.toEqual([image.id])
        await expect(readInstalledXingmangAiSkillKeyIds(home, 'solov-api')).resolves.toEqual([])
      }), { numRuns: 8 })
    })
  })

  it('moves only the address when both bound keys belong to this account and role', async () => {
    const userHome = await temporaryHome()
    const content = JSON.stringify({ ...config, ...codexConfig, clientVersion: '0.2.25', other: { baseUrl: config.baseUrl } }, null, 4).replace(/\n/g, '\r\n') + '\r\n'
    const file = await writeSkillConfig(userHome, content)
    const options = route(userHome)
    expect(await followXingmangAiSkillRoute(options)).toEqual({ rewritten: 1, skipped: [] })
    expect(options.account.keyStore.readSkillKeys).toHaveBeenCalledWith(options.account.userId)
    expect(options.account.assertKeyNotRevoked).toHaveBeenCalledWith(9, image.id)
    expect(options.account.assertKeyNotRevoked).toHaveBeenCalledWith(9, codex.id)
    expect(await readFile(file, 'utf8')).toBe(content.replace(XINGMANG_AI_DEFAULT_BASE_URL, directOrigin))
    expect(await followXingmangAiSkillRoute(options)).toEqual({ rewritten: 0, skipped: [] })
  })

  it('fills the implicit xm address without rebuilding a verified Codex-only config', async () => {
    const userHome = await temporaryHome()
    const original = { group: image.group, ...codexConfig, clientVersion: '0.2.25', custom: ['unchanged'] }
    const raw = JSON.stringify(original, null, 3)
    const file = await writeSkillConfig(userHome, raw)
    expect(await followXingmangAiSkillRoute(route(userHome, 'solov', { codex }))).toEqual({ rewritten: 1, skipped: [] })
    const result = await readFile(file, 'utf8')
    expect(JSON.parse(result)).toEqual({ ...original, baseUrl: directOrigin })
    expect(result).toContain(raw.slice(1))
  })

  it('uses the existing history image key alone without consulting CLI keys', async () => {
    const userHome = await temporaryHome()
    const raw = JSON.stringify(historyConfig)
    const file = await writeSkillConfig(userHome, raw)
    const options = route(userHome, 'solov-api')
    const read = vi.fn()
    Object.assign(options.account.keyStore, { read })
    expect(await followXingmangAiSkillRoute(options)).toEqual({ rewritten: 1, skipped: [] })
    expect(await readFile(file, 'utf8')).toBe(raw.replace(historyOrigin, historyDirect))
    expect(await followXingmangAiSkillRoute({ ...options, baseUrl: historyOrigin })).toEqual({ rewritten: 1, skipped: [] })
    expect(await readFile(file, 'utf8')).toBe(raw)
    expect(read).not.toHaveBeenCalled()
  })

  it.each([
    ['foreign site', { ...config, baseUrl: historyOrigin }, 'foreign-address'],
    ['custom endpoint', { ...config, baseUrl: 'https://images.example.com' }, 'foreign-address'],
    ['image slot holding the Codex ID', { ...config, keyId: codex.id }, 'unverified-key'],
    ['foreign image key paired with an owned Codex key', { ...config, ...codexConfig, keyId: 70 }, 'unverified-key'],
    ['foreign Codex key paired with an owned image key', { ...config, ...codexConfig, codexKeyId: 71 }, 'unverified-key'],
    ['manually edited key with the original ID', { ...config, apiKey: 'sk-test-other-secret' }, 'unverified-key'],
    ['image group mismatch', { ...config, group: 'other' }, 'unverified-key'],
    ['missing image ID', { ...config, keyId: undefined }, 'unverified-key'],
    ['missing image key', { ...config, apiKey: undefined }, 'unverified-key'],
    ['extra unverified Codex key', { ...config, codexApiKey: codex.key }, 'unverified-key'],
  ] as const)('preserves an xm config with %s', async (_name, value, reason) => {
    const userHome = await temporaryHome()
    const raw = JSON.stringify(value)
    const file = await writeSkillConfig(userHome, raw)
    expect(await followXingmangAiSkillRoute(route(userHome))).toEqual({ rewritten: 0, skipped: [reason] })
    expect(await readFile(file, 'utf8')).toBe(raw)
  })

  it.each([
    ['no image support', { baseUrl: historyOrigin, group: historyImage.group, unsupported: true }, 'unsupported'],
    ['Codex fallback', { ...historyConfig, ...codexConfig }, 'unsupported'],
    ['xm origin', { ...historyConfig, baseUrl: config.baseUrl }, 'foreign-address'],
    ['no origin', { ...historyConfig, baseUrl: undefined }, 'foreign-address'],
  ] as const)('preserves a history config with %s', async (_name, value, reason) => {
    const userHome = await temporaryHome()
    const raw = JSON.stringify(value)
    const file = await writeSkillConfig(userHome, raw)
    expect(await followXingmangAiSkillRoute(route(userHome, 'solov-api', { image: historyImage, codex }))).toEqual({ rewritten: 0, skipped: [reason] })
    expect(await readFile(file, 'utf8')).toBe(raw)
  })

  it('never writes to foreign or retired targets, but migrates a recognized xm alias', async () => {
    const userHome = await temporaryHome()
    const alias = 'https://38.147.105.28:8443'
    const raw = JSON.stringify({ ...config, baseUrl: alias })
    const file = await writeSkillConfig(userHome, raw)
    for (const baseUrl of [alias, historyDirect, 'https://images.example.com', directOrigin + '/v1']) {
      expect(await followXingmangAiSkillRoute({ ...route(userHome), baseUrl })).toEqual({ rewritten: 0, skipped: ['invalid-target'] })
      expect(await readFile(file, 'utf8')).toBe(raw)
    }
    expect(await followXingmangAiSkillRoute(route(userHome))).toEqual({ rewritten: 1, skipped: [] })
    expect(await readFile(file, 'utf8')).toBe(raw.replace(alias, directOrigin))
  })

  it('stops on absent or mismatched account, cache, revoked IDs and stale sessions without exposing errors', async () => {
    const userHome = await temporaryHome()
    const raw = JSON.stringify(config)
    const file = await writeSkillConfig(userHome, raw)
    const options = route(userHome)
    const { account } = options
    const fail = () => { throw new Error(image.key) }
    let current = true
    const changed = {
      ...account,
      current: () => current,
      keyStore: {
        ...account.keyStore,
        readSkillKeys: async () => {
          current = false
          return { image }
        },
      },
    }
    const cases = [
      [null, 'account-unavailable'],
      [{ ...account, siteId: 'solov-api' }, 'account-unavailable'],
      [{ ...account, keyStore: { ...account.keyStore, getSiteId: () => 'solov-api' } }, 'account-unavailable'],
      [{ ...account, keyStore: { getSiteId: () => 'solov', readSkillKeys: async () => undefined } }, 'unverified-key'],
      [{ ...account, keyStore: { getSiteId: () => 'solov', readSkillKeys: async () => fail() } }, 'unverified-key'],
      [{ ...account, assertKeyNotRevoked: fail }, 'revoked-key'],
      [changed, 'stale'],
    ] as const
    for (const [candidate, reason] of cases) {
      expect(await followXingmangAiSkillRoute({ ...options, account: candidate })).toEqual({ rewritten: 0, skipped: [reason] })
      expect(await readFile(file, 'utf8')).toBe(raw)
    }
  })

  it('leaves a concurrent edit intact and removes the staged replacement', async () => {
    const userHome = await temporaryHome()
    const file = await writeSkillConfig(userHome, JSON.stringify(config))
    const edited = JSON.stringify({ ...config, custom: 'edited while checking account' })
    const options = route(userHome)
    options.account.keyStore.readSkillKeys = async () => {
      await writeFile(file, edited)
      return { image }
    }
    expect(await followXingmangAiSkillRoute(options)).toEqual({ rewritten: 0, skipped: ['changed'] })
    expect(await readFile(file, 'utf8')).toBe(edited)
    expect(await readdir(path.dirname(file))).not.toContainEqual(expect.stringMatching(/\.tmp$/))
  })

  it('does not claim an unmarked legacy folder or a broken manifest and still follows another managed copy', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const raw = JSON.stringify(config)
    const file = await writeSkillConfig(userHome, raw)
    await writeFile(path.join(path.dirname(file), XINGMANG_AI_MANAGED_MANIFEST_FILE), '{')
    const [, claude, grok] = resolveXingmangAiSkillDirectories(userHome)
    const legacy = path.join(path.dirname(claude), XINGMANG_AI_LEGACY_SKILL_DIRECTORY)
    for (const directory of [legacy, grok]) {
      await mkdir(directory, { recursive: true })
      await writeFile(path.join(directory, XINGMANG_AI_CONFIG_FILE), raw)
    }
    await writeFile(path.join(grok, XINGMANG_AI_MANAGED_MANIFEST_FILE), '{"version":1,"files":{}}')
    expect(await followXingmangAiSkillRoute(route(userHome))).toEqual({ rewritten: 1, skipped: ['unmanaged', 'unmanaged'] })
    expect(await readFile(file, 'utf8')).toBe(raw)
    expect(await readFile(path.join(legacy, XINGMANG_AI_CONFIG_FILE), 'utf8')).toBe(raw)
    expect(await readFile(path.join(grok, XINGMANG_AI_CONFIG_FILE), 'utf8')).toBe(raw.replace(config.baseUrl, directOrigin))
  })

  it('does not install or provision when no skill is installed', async () => {
    const userHome = await temporaryHome()
    const options = route(userHome)
    expect(await followXingmangAiSkillRoute(options)).toEqual({ rewritten: 0, skipped: [] })
    expect(options.account.keyStore.readSkillKeys).not.toHaveBeenCalled()
    expect(await readdir(userHome)).toEqual([])
  })

  it('preserves every byte outside the address with random custom settings', async () => {
    const userHome = await temporaryHome()
    const file = await writeSkillConfig(userHome, '')
    await fc.assert(fc.asyncProperty(fc.string({ maxLength: 128 }), async (text) => {
      const raw = JSON.stringify({ ...config, custom: { text, copy: config.baseUrl } }, null, '\t') + '\r\n'
      await writeFile(file, raw)
      expect(await followXingmangAiSkillRoute(route(userHome))).toEqual({ rewritten: 1, skipped: [] })
      expect(await readFile(file, 'utf8')).toBe(raw.replace(config.baseUrl, directOrigin))
    }), { numRuns: 8 })
  })
})

describe('xingmang-ai-skill script launcher', () => {
  const quote = "'"

  async function exists(target: string): Promise<boolean> {
    return stat(target).then(() => true, () => false)
  }

  function runLauncher(launcher: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile('/bin/sh', [launcher, ...args], { env }, (error, stdout, stderr) => {
        resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr })
      })
    })
  }

  // A skill folder whose script only echoes what it was handed, and a PATH that holds nothing but dirname,
  // so the launcher cannot find a node there however this machine is set up.
  async function seedLauncher(nodeExecutable: string | null): Promise<{ launcher: string; emptyPath: string; nodePath: string }> {
    const root = await temporaryHome()
    const scripts = path.join(root, 'skill with space', 'scripts')
    await mkdir(scripts, { recursive: true })
    await writeFile(path.join(scripts, 'generate.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n', 'utf8')
    const launcher = path.join(scripts, 'run')
    await writeFile(launcher, buildXingmangAiSkillLauncher(nodeExecutable), 'utf8')
    await chmod(launcher, 0o755)
    const emptyPath = path.join(root, 'bin-without-node')
    await mkdir(emptyPath)
    for (const candidate of ['/usr/bin/dirname', '/bin/dirname']) {
      if (await exists(candidate)) {
        await symlink(candidate, path.join(emptyPath, 'dirname'))
        break
      }
    }
    const nodePath = path.join(root, 'bin-with-node')
    await mkdir(nodePath)
    await symlink(process.execPath, path.join(nodePath, 'node'))
    return { launcher, emptyPath, nodePath: `${nodePath}${path.delimiter}${emptyPath}` }
  }

  // Text an image prompt really carries: quotes, an ampersand, a dollar sign, a backtick and a line break.
  // The command after the semicolon is harmless on purpose: a launcher that ever parsed it must not cost
  // whoever runs the tests anything.
  const awkward = ['--prompt', 'a sign saying "R&D" for $5 `now`\nit' + quote + 's 100% done; echo injected | cat', '--out', './my cat.png']

  it('writes a launcher that tries the node on PATH first and then the one found at the sync', () => {
    const launcher = buildXingmangAiSkillLauncher('/Applications/Codex.app/Contents/Resources/node')
    expect(launcher.startsWith('#!/bin/sh\n')).toBe(true)
    expect(launcher).toContain('exec node "$script_dir/generate.mjs" "$@"')
    expect(launcher).toContain(`fallback_node=${quote}/Applications/Codex.app/Contents/Resources/node${quote}`)
    expect(launcher.indexOf('exec node ')).toBeLessThan(launcher.indexOf('exec "$fallback_node"'))
    expect(launcher).toContain('未找到 Node.js，无法运行画图脚本。请在管理工具首页的「运行环境」中完成安装后重新运行。')
    // The AI and the customer read this file: same rule as the scripts, no brand and no address.
    expect(launcher).not.toMatch(/星芒|https?:/)
  })

  it('never lets the path it was handed end the quotes it sits in', () => {
    const launcher = buildXingmangAiSkillLauncher(`/Users/o${quote}brien/bin/node; touch /tmp/pwned`)
    expect(launcher).toContain(`fallback_node=${quote}/Users/o${quote}\\${quote}${quote}brien/bin/node; touch /tmp/pwned${quote}`)
    // A path with a line break could start a new line of the script, so it is left out altogether.
    for (const broken of ['/usr/bin/node\ntouch /tmp/pwned', '/usr/bin/node\rx', '/usr/bin/no\0de', '']) {
      const without = buildXingmangAiSkillLauncher(broken)
      expect(without).not.toContain('fallback_node')
      expect(without).not.toContain('pwned')
    }
    expect(buildXingmangAiSkillLauncher(null)).not.toContain('fallback_node')
  })

  it.runIf(process.platform !== 'win32')('hands every argument to the script untouched, with the node on PATH', async () => {
    const { launcher, nodePath } = await seedLauncher(null)
    const ran = await runLauncher(launcher, awkward, { PATH: nodePath })
    expect(ran.stderr).toBe('')
    expect(JSON.parse(ran.stdout)).toEqual(awkward)
    expect(ran.code).toBe(0)
  })

  it.runIf(process.platform !== 'win32')('falls back to the node found at the sync when PATH has none', async () => {
    const { launcher, emptyPath } = await seedLauncher(process.execPath)
    const ran = await runLauncher(launcher, awkward, { PATH: emptyPath })
    expect(ran.stderr).toBe('')
    expect(JSON.parse(ran.stdout)).toEqual(awkward)
    expect(ran.code).toBe(0)
  })

  it.runIf(process.platform !== 'win32')('says where to install the runtime when there is no node at all', async () => {
    const gone = await seedLauncher('/nonexistent/xingmang-test/node')
    const none = await seedLauncher(null)
    for (const { launcher, emptyPath } of [gone, none]) {
      const ran = await runLauncher(launcher, awkward, { PATH: emptyPath })
      expect(ran.code).toBe(1)
      expect(ran.stdout).toBe('')
      expect(ran.stderr.trim()).toBe('未找到 Node.js，无法运行画图脚本。请在管理工具首页的「运行环境」中完成安装后重新运行。')
    }
  })

  it('writes the launcher into every skill folder it configured on macOS and Linux', async () => {
    const userHome = await temporaryHome()
    await seedOptionalToolHomes(userHome)
    const { accountService } = loggedInAccount()
    const resolveScriptNode = vi.fn(async () => '/opt/node/bin/node')

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, resolveScriptNode, platform: 'darwin' })

    expect(result.configured).toBe(3)
    expect(result.directoryWarnings).toBeUndefined()
    // Looked up once for the whole sync, not once per folder.
    expect(resolveScriptNode).toHaveBeenCalledTimes(1)
    for (const directory of resolveXingmangAiSkillDirectories(userHome)) {
      const launcher = path.join(directory, XINGMANG_AI_LAUNCHER_FILE)
      expect(await readFile(launcher, 'utf8')).toBe(buildXingmangAiSkillLauncher('/opt/node/bin/node'))
      if (process.platform !== 'win32') expect((await stat(launcher)).mode & 0o777).toBe(0o755)
      expect(await exists(path.join(directory, XINGMANG_AI_NODE_PATH_FILE))).toBe(false)
    }
  })

  it('still writes the launcher when no node was found, and leaves the files alone when nothing changed', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const resolveScriptNode = vi.fn(async (): Promise<string | null> => { throw new Error('lookup failed') })
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome, resolveScriptNode, platform: 'linux' })
    const launcher = path.join(resolveXingmangAiSkillDirectories(userHome)[0], XINGMANG_AI_LAUNCHER_FILE)
    expect(await readFile(launcher, 'utf8')).toBe(buildXingmangAiSkillLauncher(null))

    const before = (await stat(launcher)).mtimeMs
    await new Promise((resolve) => setTimeout(resolve, 20))
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome, resolveScriptNode, platform: 'linux' })
    expect((await stat(launcher)).mtimeMs).toBe(before)
  })

  it('leaves only the path of a usable node on Windows, and takes a stale one away', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    const windowsNode = 'C:\\Users\\张三\\AppData\\Local\\Programs\\Codex\\resources\\node.exe'
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome, resolveScriptNode: async () => windowsNode, platform: 'win32' })
    const directory = resolveXingmangAiSkillDirectories(userHome)[0]
    const nodePathFile = path.join(directory, XINGMANG_AI_NODE_PATH_FILE)
    // One line, UTF-8 without a byte order mark: the AI reads the file and pastes the path in place of node.
    expect(await readFile(nodePathFile)).toEqual(Buffer.from(`${windowsNode}\n`, 'utf8'))
    // No batch launcher: cmd.exe would parse the prompt text as commands.
    expect(await exists(path.join(directory, XINGMANG_AI_LAUNCHER_FILE))).toBe(false)
    expect((await readdir(path.join(directory, 'scripts'))).filter((name) => /\.(cmd|bat|ps1)$/i.test(name))).toEqual([])

    await syncXingmangAiSkill({ accountService, bundledRoot, userHome, resolveScriptNode: async () => null, platform: 'win32' })
    expect(await exists(nodePathFile)).toBe(false)
  })

  it('writes no launcher when it is not told how to find a node', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    const directory = resolveXingmangAiSkillDirectories(userHome)[0]
    expect(await exists(path.join(directory, XINGMANG_AI_LAUNCHER_FILE))).toBe(false)
    expect(await exists(path.join(directory, XINGMANG_AI_NODE_PATH_FILE))).toBe(false)
  })

  it('only logs a launcher it could not write and still reports the skill as ready', async () => {
    const userHome = await temporaryHome()
    const { accountService } = loggedInAccount()
    await syncXingmangAiSkill({ accountService, bundledRoot, userHome })
    // A folder where the launcher should be: the write fails, the config next to it is already in place.
    await mkdir(path.join(resolveXingmangAiSkillDirectories(userHome)[0], XINGMANG_AI_LAUNCHER_FILE))

    const result = await syncXingmangAiSkill({ accountService, bundledRoot, userHome, resolveScriptNode: async () => '/opt/node/bin/node', platform: 'linux' })

    expect(result.ready).toBe(true)
    expect(result.configured).toBe(1)
    expect(result.directoryWarnings).toHaveLength(1)
    expect(result.directoryWarnings?.[0]).toMatch(/^画图脚本的启动入口没写成：/)
  })
})
