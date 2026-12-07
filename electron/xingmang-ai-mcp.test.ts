import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it } from 'vitest'
import { codexConfigSnapshotPaths, inspectXingmangImageMcpRegistration, syncXingmangImageMcpConfigs } from './config-files'
import { describeImageMcpWarnings } from './xingmang-ai-skill'
import {
  XINGMANG_IMAGE_CLAUDE_PERMISSION,
  XINGMANG_IMAGE_CONFIG_ENV,
  XINGMANG_IMAGE_MCP_NAME,
  XINGMANG_IMAGE_TOOL_TIMEOUT_SEC,
  applyXingmangImageMcpToJson,
  applyXingmangImageMcpToToml,
  applyXingmangImagePermissionToClaudeSettings,
  buildXingmangImageMcpInvocation,
  codexBundledNodeCandidates,
  inspectXingmangImageMcpEntry,
  isManagedXingmangImageMcpEntry,
  removeXingmangImageMcpFromJson,
  repointXingmangImageMcpInToml,
  resolveXingmangImageNodeExecutable,
} from './xingmang-ai-mcp'

const temporaryHomes: string[] = []

afterEach(() => {
  for (const directory of temporaryHomes.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function temporaryHome(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-image-mcp-'))
  temporaryHomes.push(directory)
  return directory
}

// Absolute on whichever OS runs the test: a hard-coded C:\ path is relative on macOS.
const skillDirectory = path.resolve(os.tmpdir(), 'home', '.agents', 'skills', 'images')
// 0.2.20 及以前登记的那条指着改名前的文件夹。
const legacySkillDirectory = path.resolve(os.tmpdir(), 'home', '.agents', 'skills', '星芒AI')
const nodeExecutable = path.resolve(os.tmpdir(), 'nodejs', 'node')
const invocation = buildXingmangImageMcpInvocation(nodeExecutable, skillDirectory)

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not a record')
  return value as Record<string, unknown>
}

describe('xingmang-ai-mcp', () => {
  it('builds the invocation from the skill directory without any key', () => {
    expect(invocation).toEqual({
      nodeExecutable,
      scriptPath: path.join(skillDirectory, 'scripts', 'mcp-server.mjs'),
      configPath: path.join(skillDirectory, 'config.json'),
    })
    expect(() => buildXingmangImageMcpInvocation('node', skillDirectory)).toThrow('绝对路径')
  })

  it('recognises only entries that launch the bundled script from a 星芒AI skill directory', () => {
    expect(isManagedXingmangImageMcpEntry({ args: [invocation.scriptPath] })).toBe(true)
    expect(isManagedXingmangImageMcpEntry({ args: ['C:\\Users\\a\\.agents\\skills\\images\\scripts\\mcp-server.mjs'] })).toBe(true)
    // Registered before the folder was renamed: still ours, so the next sync moves it along.
    expect(isManagedXingmangImageMcpEntry({ args: ['C:\\Users\\a\\.agents\\skills\\星芒AI\\scripts\\mcp-server.mjs'] })).toBe(true)
    expect(isManagedXingmangImageMcpEntry({ args: ['/home/a/.agents/skills/imagegen/scripts/mcp-server.mjs'] })).toBe(false)
    expect(isManagedXingmangImageMcpEntry({ args: ['/home/a/my-own/mcp-server.mjs'] })).toBe(false)
    expect(isManagedXingmangImageMcpEntry({ command: 'npx', args: ['-y', 'someone-else'] })).toBe(false)
  })

  it('writes a Codex entry with a five minute timeout and pre-approves only the image tool', () => {
    const parsed: Record<string, unknown> = { model: 'gpt-5.5' }
    expect(applyXingmangImageMcpToToml(parsed, invocation, 'codex')).toBe(true)
    const entry = asRecord(asRecord(parsed.mcp_servers)[XINGMANG_IMAGE_MCP_NAME])
    expect(entry).toEqual({
      command: nodeExecutable,
      args: [invocation.scriptPath],
      enabled: true,
      tool_timeout_sec: XINGMANG_IMAGE_TOOL_TIMEOUT_SEC,
      env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath },
      tools: { generate_image: { approval_mode: 'approve' } },
    })
    expect(JSON.stringify(parsed)).not.toContain('sk-')
    expect(applyXingmangImageMcpToToml(parsed, invocation, 'codex')).toBe(false)
  })

  it('writes a Grok entry without Codex-only approval keys', () => {
    const parsed: Record<string, unknown> = {}
    applyXingmangImageMcpToToml(parsed, invocation, 'grok')
    expect(asRecord(asRecord(parsed.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).tools).toBeUndefined()
  })

  it('leaves a same-name server the user set up alone', () => {
    const own = { command: 'npx', args: ['-y', 'my-image-server'] }
    const toml: Record<string, unknown> = { mcp_servers: { [XINGMANG_IMAGE_MCP_NAME]: own } }
    const json: Record<string, unknown> = { mcpServers: { [XINGMANG_IMAGE_MCP_NAME]: own } }
    expect(applyXingmangImageMcpToToml(toml, invocation, 'codex')).toBe(false)
    expect(applyXingmangImageMcpToJson(json, invocation, 'claude')).toBe(false)
    expect(asRecord(toml.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).toBe(own)
  })

  it('repoints its own entry after Node moves and keeps a user disable', () => {
    const parsed: Record<string, unknown> = {
      mcp_servers: {
        [XINGMANG_IMAGE_MCP_NAME]: { command: '/old/node', args: [invocation.scriptPath], enabled: false },
      },
    }
    expect(applyXingmangImageMcpToToml(parsed, invocation, 'codex')).toBe(true)
    const entry = asRecord(asRecord(parsed.mcp_servers)[XINGMANG_IMAGE_MCP_NAME])
    expect(entry.command).toBe(nodeExecutable)
    expect(entry.enabled).toBe(false)
  })

  it('keeps every choice the user made in its own Codex entry and only repoints the launch', () => {
    const oldSkillDirectory = path.resolve(os.tmpdir(), 'old-home', '.agents', 'skills', '星芒AI')
    const userEntry = {
      command: '/old/node',
      args: [path.join(oldSkillDirectory, 'scripts', 'mcp-server.mjs')],
      enabled: false,
      tool_timeout_sec: 120,
      startup_timeout_sec: 20,
      disabled_tools: ['other_tool'],
      env: { [XINGMANG_IMAGE_CONFIG_ENV]: path.join(oldSkillDirectory, 'config.json'), NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem' },
      tools: { generate_image: { approval_mode: 'prompt', output_token_limit: 2000 } },
    }
    const parsed: Record<string, unknown> = { mcp_servers: { [XINGMANG_IMAGE_MCP_NAME]: structuredClone(userEntry) } }
    expect(applyXingmangImageMcpToToml(parsed, invocation, 'codex')).toBe(true)
    expect(asRecord(parsed.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).toEqual({
      ...userEntry,
      command: nodeExecutable,
      args: [invocation.scriptPath],
      env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath, NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem' },
    })
    expect(applyXingmangImageMcpToToml(parsed, invocation, 'codex')).toBe(false)
  })

  it('does not bring back defaults the user deleted from its own entry', () => {
    const toml: Record<string, unknown> = {
      mcp_servers: {
        [XINGMANG_IMAGE_MCP_NAME]: {
          command: nodeExecutable,
          args: [invocation.scriptPath],
          env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath },
        },
      },
    }
    const json: Record<string, unknown> = {
      mcpServers: {
        [XINGMANG_IMAGE_MCP_NAME]: {
          command: nodeExecutable,
          args: [invocation.scriptPath],
          env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath },
        },
      },
    }
    expect(applyXingmangImageMcpToToml(toml, invocation, 'codex')).toBe(false)
    expect(applyXingmangImageMcpToJson(json, invocation, 'gemini')).toBe(false)
    expect(Object.keys(asRecord(asRecord(toml.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]))).toEqual(['command', 'args', 'env'])
    expect(Object.keys(asRecord(asRecord(json.mcpServers)[XINGMANG_IMAGE_MCP_NAME]))).toEqual(['command', 'args', 'env'])
  })

  it('keeps a Gemini user who turned trust off or narrowed the tools', () => {
    const userEntry = {
      command: '/old/node',
      args: [invocation.scriptPath],
      env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath },
      timeout: 60_000,
      trust: false,
      excludeTools: ['generate_image'],
    }
    const parsed: Record<string, unknown> = { mcpServers: { [XINGMANG_IMAGE_MCP_NAME]: structuredClone(userEntry) } }
    expect(applyXingmangImageMcpToJson(parsed, invocation, 'gemini')).toBe(true)
    expect(asRecord(parsed.mcpServers)[XINGMANG_IMAGE_MCP_NAME]).toEqual({ ...userEntry, command: nodeExecutable })
  })

  it('keeps what the user added to its own Claude entry', () => {
    const parsed: Record<string, unknown> = {
      mcpServers: {
        [XINGMANG_IMAGE_MCP_NAME]: {
          type: 'stdio',
          command: '/old/node',
          args: [invocation.scriptPath],
          env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath, NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem' },
        },
      },
    }
    expect(applyXingmangImageMcpToJson(parsed, invocation, 'claude')).toBe(true)
    expect(asRecord(parsed.mcpServers)[XINGMANG_IMAGE_MCP_NAME]).toEqual({
      type: 'stdio',
      command: nodeExecutable,
      args: [invocation.scriptPath],
      env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath, NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem' },
    })
  })

  it('still rewrites what it needs to launch the script when the user broke it', () => {
    const toml: Record<string, unknown> = {
      mcp_servers: { [XINGMANG_IMAGE_MCP_NAME]: { command: nodeExecutable, args: [invocation.scriptPath], env: 'oops' } },
    }
    const json: Record<string, unknown> = {
      mcpServers: { [XINGMANG_IMAGE_MCP_NAME]: { type: 'sse', command: nodeExecutable, args: [invocation.scriptPath] } },
    }
    expect(applyXingmangImageMcpToToml(toml, invocation, 'grok')).toBe(true)
    expect(applyXingmangImageMcpToJson(json, invocation, 'claude')).toBe(true)
    expect(asRecord(asRecord(toml.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).env).toEqual({
      [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath,
    })
    expect(asRecord(asRecord(json.mcpServers)[XINGMANG_IMAGE_MCP_NAME])).toEqual({
      type: 'stdio',
      command: nodeExecutable,
      args: [invocation.scriptPath],
      env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath },
    })
  })

  it('moves only an entry it registered and never adds one when repointing', () => {
    const legacy = buildXingmangImageMcpInvocation(nodeExecutable, legacySkillDirectory)
    const parsed: Record<string, unknown> = {}
    applyXingmangImageMcpToToml(parsed, legacy, 'codex')
    asRecord(asRecord(parsed.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).enabled = false

    expect(repointXingmangImageMcpInToml(parsed, invocation)).toBe(true)
    expect(asRecord(parsed.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).toMatchObject({
      args: [invocation.scriptPath],
      env: { [XINGMANG_IMAGE_CONFIG_ENV]: invocation.configPath },
      enabled: false,
    })
    expect(repointXingmangImageMcpInToml(parsed, invocation)).toBe(false)

    const empty: Record<string, unknown> = { model: 'gpt-5.5' }
    expect(repointXingmangImageMcpInToml(empty, invocation)).toBe(false)
    expect(empty).toEqual({ model: 'gpt-5.5' })
    const userOwned = { mcp_servers: { [XINGMANG_IMAGE_MCP_NAME]: { command: 'npx', args: ['-y', 'my-images'] } } }
    expect(repointXingmangImageMcpInToml(userOwned, invocation)).toBe(false)
  })

  it('writes Claude and Gemini entries in their own shapes', () => {
    const claude: Record<string, unknown> = {}
    const gemini: Record<string, unknown> = {}
    applyXingmangImageMcpToJson(claude, invocation, 'claude')
    applyXingmangImageMcpToJson(gemini, invocation, 'gemini')
    expect(asRecord(claude.mcpServers)[XINGMANG_IMAGE_MCP_NAME]).toMatchObject({ type: 'stdio', command: nodeExecutable })
    expect(asRecord(gemini.mcpServers)[XINGMANG_IMAGE_MCP_NAME]).toMatchObject({
      command: nodeExecutable,
      timeout: XINGMANG_IMAGE_TOOL_TIMEOUT_SEC * 1000,
      trust: true,
    })
  })

  it('takes back only its own entry and drops a section it emptied', () => {
    const own: Record<string, unknown> = {}
    applyXingmangImageMcpToJson(own, invocation, 'gemini')
    expect(removeXingmangImageMcpFromJson(own)).toBe(true)
    expect(own).toEqual({})
    expect(removeXingmangImageMcpFromJson(own)).toBe(false)

    const mixed: Record<string, unknown> = { mcpServers: { other: { command: 'npx' } } }
    applyXingmangImageMcpToJson(mixed, invocation, 'gemini')
    expect(removeXingmangImageMcpFromJson(mixed)).toBe(true)
    expect(mixed).toEqual({ mcpServers: { other: { command: 'npx' } } })

    const userImage = { mcpServers: { [XINGMANG_IMAGE_MCP_NAME]: { command: 'node', args: ['/home/me/image.mjs'] } } }
    expect(removeXingmangImageMcpFromJson(userImage)).toBe(false)
    expect(asRecord(userImage.mcpServers)[XINGMANG_IMAGE_MCP_NAME]).toEqual({ command: 'node', args: ['/home/me/image.mjs'] })
    expect(removeXingmangImageMcpFromJson({ mcpServers: 'broken' })).toBe(false)
  })

  it('allows only the image tool in Claude settings and respects a user deny', () => {
    const fresh: Record<string, unknown> = { permissions: { allow: ['Bash(ls:*)'] } }
    expect(applyXingmangImagePermissionToClaudeSettings(fresh)).toBe(true)
    expect(asRecord(fresh.permissions).allow).toEqual(['Bash(ls:*)', XINGMANG_IMAGE_CLAUDE_PERMISSION])
    expect(applyXingmangImagePermissionToClaudeSettings(fresh)).toBe(false)
    const denied: Record<string, unknown> = { permissions: { deny: [`mcp__${XINGMANG_IMAGE_MCP_NAME}`] } }
    expect(applyXingmangImagePermissionToClaudeSettings(denied)).toBe(false)
    expect(asRecord(denied.permissions).allow).toBeUndefined()
  })
})

describe('syncXingmangImageMcpConfigs', () => {
  function roots(userHome: string) {
    return { userHome, codexHome: path.join(userHome, '.codex') }
  }

  it('registers the tool in every installed CLI without needing any CLI binary, leaving the retired Gemini CLI alone', () => {
    const home = temporaryHome()
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.5"\n')
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"env":{}}\n')
    fs.mkdirSync(path.join(home, '.gemini'))
    fs.mkdirSync(path.join(home, '.grok'))
    fs.writeFileSync(path.join(home, '.grok', 'config.toml'), '[cli]\nauto_update = false\n')

    const result = syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })
    expect(result).toEqual({ changed: ['codex', 'claude', 'grok'], warnings: [], registered: ['codex', 'claude', 'grok'] })

    const codex = TOML.parse(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')) as Record<string, unknown>
    expect(codex.model).toBe('gpt-5.5')
    expect(asRecord(codex.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).toMatchObject({ tool_timeout_sec: 300 })
    const claudeRoot = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as Record<string, unknown>
    expect(asRecord(claudeRoot.mcpServers)[XINGMANG_IMAGE_MCP_NAME]).toMatchObject({ type: 'stdio' })
    const claudeSettings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')) as Record<string, unknown>
    expect(claudeSettings.env).toEqual({})
    expect(asRecord(claudeSettings.permissions).allow).toEqual([XINGMANG_IMAGE_CLAUDE_PERMISSION])
    expect(fs.readdirSync(path.join(home, '.gemini'))).toEqual([])
    const grok = TOML.parse(fs.readFileSync(path.join(home, '.grok', 'config.toml'), 'utf8')) as Record<string, unknown>
    expect(asRecord(grok.cli).auto_update).toBe(false)
    expect(asRecord(grok.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).toMatchObject({ command: nodeExecutable })

    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true }).changed).toEqual([])
  })

  it('leaves a user who wants to be asked before each picture alone on every later sync', () => {
    const home = temporaryHome()
    const codexPath = path.join(home, '.codex', 'config.toml')
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(codexPath, 'model = "gpt-5.5"\n')
    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true }).changed).toEqual(['codex'])

    const codex = TOML.parse(fs.readFileSync(codexPath, 'utf8'))
    Object.assign(asRecord(asRecord(codex.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]), {
      startup_timeout_sec: 20,
      tools: { generate_image: { approval_mode: 'prompt' } },
    })
    fs.writeFileSync(codexPath, TOML.stringify(codex))
    const codexBefore = fs.readFileSync(codexPath, 'utf8')

    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })).toEqual({ changed: [], warnings: [], registered: [] })
    expect(fs.readFileSync(codexPath, 'utf8')).toBe(codexBefore)

    const movedNode = path.resolve(os.tmpdir(), 'nodejs-moved', 'node')
    const moved = buildXingmangImageMcpInvocation(movedNode, skillDirectory)
    expect(syncXingmangImageMcpConfigs(roots(home), moved, { codex: true }).changed).toEqual(['codex'])
    const codexAfter = TOML.parse(fs.readFileSync(codexPath, 'utf8'))
    expect(asRecord(codexAfter.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]).toMatchObject({
      command: movedNode,
      tool_timeout_sec: XINGMANG_IMAGE_TOOL_TIMEOUT_SEC,
      startup_timeout_sec: 20,
      tools: { generate_image: { approval_mode: 'prompt' } },
    })
  })

  it('creates nothing for tools that were never installed and skips Codex on an official login', () => {
    const home = temporaryHome()
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.5"\n')
    const result = syncXingmangImageMcpConfigs(roots(home), invocation, { codex: false })
    expect(result).toEqual({ changed: [], warnings: [], registered: [] })
    expect(fs.readdirSync(home).sort()).toEqual(['.codex'])
    expect(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).toBe('model = "gpt-5.5"\n')
  })

  it('moves the entry in the stored Codex configs and in a ChatGPT config.toml without registering a new one', () => {
    const home = temporaryHome()
    const codexHome = path.join(home, '.codex')
    fs.mkdirSync(codexHome)
    const legacy = buildXingmangImageMcpInvocation(nodeExecutable, legacySkillDirectory)
    const carried: Record<string, unknown> = { model: 'gpt-5.5' }
    applyXingmangImageMcpToToml(carried, legacy, 'codex')
    // On the ChatGPT account: config.toml still carries the entry the Xingmang config had, and so
    // does the stored Xingmang config that comes back on the next switch.
    const paths = codexConfigSnapshotPaths(roots(home))
    fs.writeFileSync(paths.active, TOML.stringify(carried as TOML.JsonMap))
    fs.writeFileSync(paths.relay, TOML.stringify(carried as TOML.JsonMap))
    fs.writeFileSync(paths.chatgpt, 'model = "gpt-5"\n')

    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: false })).toEqual({ changed: [], warnings: [], registered: [] })
    for (const file of [paths.active, paths.relay]) {
      const parsed = TOML.parse(fs.readFileSync(file, 'utf8'))
      expect(asRecord(parsed.mcp_servers)[XINGMANG_IMAGE_MCP_NAME], file).toMatchObject({ args: [invocation.scriptPath] })
    }
    expect(fs.readFileSync(paths.chatgpt, 'utf8')).toBe('model = "gpt-5"\n')
  })

  it('keeps registering in config.toml when a stored Codex config cannot be read', () => {
    const home = temporaryHome()
    const codexHome = path.join(home, '.codex')
    fs.mkdirSync(codexHome)
    const paths = codexConfigSnapshotPaths(roots(home))
    fs.writeFileSync(paths.active, 'model = "gpt-5.5"\n')
    fs.writeFileSync(paths.chatgpt, 'model = [unclosed\n')

    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })).toEqual({ changed: ['codex'], warnings: [], registered: ['codex'] })
    expect(fs.readFileSync(paths.chatgpt, 'utf8')).toBe('model = [unclosed\n')
  })

  // 「星芒画图 skill 优化需求」A4：首页那句「画图工具已安装至…」只在这一次才登记上时说。
  it('names a tool as newly registered only on the sync that first writes its entry', () => {
    const home = temporaryHome()
    const codexPath = path.join(home, '.codex', 'config.toml')
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(codexPath, 'model = "gpt-5.5"\n')
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"env":{}}\n')

    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true }).registered).toEqual(['codex', 'claude'])
    // Already there: the next start of the app has nothing new to tell the customer.
    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true }).registered).toEqual([])

    // Node moved: the entries follow it, which is a change but not a first registration.
    const moved = buildXingmangImageMcpInvocation(path.resolve(os.tmpdir(), 'nodejs-moved', 'node'), skillDirectory)
    expect(syncXingmangImageMcpConfigs(roots(home), moved, { codex: true })).toEqual({ changed: ['codex', 'claude'], warnings: [], registered: [] })

    // Only the call permission in settings.json was missing: the server entry was there all along.
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{"env":{}}\n')
    expect(syncXingmangImageMcpConfigs(roots(home), moved, { codex: true })).toEqual({ changed: ['claude'], warnings: [], registered: [] })

    // A tool installed later is registered, and named, on the sync that follows.
    fs.mkdirSync(path.join(home, '.grok'))
    fs.writeFileSync(path.join(home, '.grok', 'config.toml'), '[cli]\nauto_update = false\n')
    expect(syncXingmangImageMcpConfigs(roots(home), moved, { codex: true })).toEqual({ changed: ['grok'], warnings: [], registered: ['grok'] })

    // An entry the customer removed by hand is written back as before, and that is a registration again.
    const codex = TOML.parse(fs.readFileSync(codexPath, 'utf8'))
    delete asRecord(codex.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]
    fs.writeFileSync(codexPath, TOML.stringify(codex))
    expect(syncXingmangImageMcpConfigs(roots(home), moved, { codex: true }).registered).toEqual(['codex'])
  })

  it('never names Codex as newly registered while it is on a ChatGPT login, nor a tool whose entry belongs to someone else', () => {
    const home = temporaryHome()
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.5"\n')
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, '.claude.json'), '{"mcpServers":{"xingmang-image":{"type":"http","url":"https://images.example.com"}}}\n')
    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: false }).registered).toEqual([])
    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true }).registered).toEqual(['codex'])
  })

  it('reports one unreadable config without blocking the others', () => {
    const home = temporaryHome()
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = [unclosed\n')
    fs.mkdirSync(path.join(home, '.grok'))
    fs.writeFileSync(path.join(home, '.grok', 'config.toml'), '[cli]\nauto_update = false\n')
    const result = syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })
    expect(result.changed).toEqual(['grok'])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toMatch(/^codex：现有 Codex config.toml 无法解析/)
  })
})

describe('inspectXingmangImageMcpRegistration', () => {
  function roots(userHome: string) {
    return { userHome, codexHome: path.join(userHome, '.codex') }
  }

  it('tells an entry it wrote from a missing one, one that was switched off and one that belongs to someone else', () => {
    const ours: Record<string, unknown> = {}
    applyXingmangImageMcpToToml(ours, invocation, 'codex')
    expect(inspectXingmangImageMcpEntry({}, 'toml')).toBe('missing')
    expect(inspectXingmangImageMcpEntry({ mcp_servers: { other: {} } }, 'toml')).toBe('missing')
    expect(inspectXingmangImageMcpEntry(ours, 'toml')).toBe('registered')
    Object.assign(asRecord(asRecord(ours.mcp_servers)[XINGMANG_IMAGE_MCP_NAME]), { enabled: false })
    expect(inspectXingmangImageMcpEntry(ours, 'toml')).toBe('disabled')
    expect(inspectXingmangImageMcpEntry({ mcp_servers: { [XINGMANG_IMAGE_MCP_NAME]: { command: 'npx', args: ['some-image-server'] } } }, 'toml')).toBe('foreign')
    expect(inspectXingmangImageMcpEntry({ mcp_servers: 'not a table' }, 'toml')).toBe('foreign')

    const claude: Record<string, unknown> = {}
    applyXingmangImageMcpToJson(claude, invocation, 'claude')
    expect(inspectXingmangImageMcpEntry(claude, 'json')).toBe('registered')
    // Claude Code keeps no on/off switch in the entry, and the TOML section name means nothing to it.
    expect(inspectXingmangImageMcpEntry({ mcp_servers: asRecord(ours.mcp_servers) }, 'json')).toBe('missing')
    expect(inspectXingmangImageMcpEntry({ mcpServers: { [XINGMANG_IMAGE_MCP_NAME]: { type: 'http', url: 'https://images.example.com' } } }, 'json')).toBe('foreign')
  })

  it('reports for each tool whether the image tool is registered, reading only', () => {
    const home = temporaryHome()
    // Nothing installed: no folder is created just to look.
    expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'notInstalled' })
    expect(inspectXingmangImageMcpRegistration('claude', roots(home))).toEqual({ state: 'notInstalled' })
    expect(inspectXingmangImageMcpRegistration('grok', roots(home))).toEqual({ state: 'notInstalled' })
    expect(inspectXingmangImageMcpRegistration('gemini', roots(home))).toBeNull()
    expect(fs.readdirSync(home)).toEqual([])

    fs.mkdirSync(path.join(home, '.codex'))
    fs.mkdirSync(path.join(home, '.claude'))
    fs.mkdirSync(path.join(home, '.grok'))
    // Codex and Grok are registered only once they have written a config.toml; Claude Code's file is created.
    expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'noConfig' })
    expect(inspectXingmangImageMcpRegistration('grok', roots(home))).toEqual({ state: 'noConfig' })
    expect(inspectXingmangImageMcpRegistration('claude', roots(home))).toEqual({ state: 'missing' })

    const codexPath = path.join(home, '.codex', 'config.toml')
    fs.writeFileSync(codexPath, 'model = "gpt-5.5"\n')
    fs.writeFileSync(path.join(home, '.grok', 'config.toml'), 'model = [unclosed\n')
    fs.writeFileSync(path.join(home, '.claude.json'), '{"mcpServers":{"xingmang-image":{"type":"http","url":"https://images.example.com"}}}\n')
    expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'missing' })
    expect(inspectXingmangImageMcpRegistration('grok', roots(home))).toEqual({ state: 'unreadable' })
    expect(inspectXingmangImageMcpRegistration('claude', roots(home))).toEqual({ state: 'foreign' })

    // What the sync then does and what the inspection says stay in step.
    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true }).changed).toEqual(['codex'])
    expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'registered' })
    expect(inspectXingmangImageMcpRegistration('claude', roots(home))).toEqual({ state: 'foreign' })
    const before = fs.readFileSync(codexPath, 'utf8')
    fs.writeFileSync(codexPath, before.replace('enabled = true', 'enabled = false'))
    expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'disabled' })
  })

  // 需求 A4 的验收：把 Codex 的 config.toml 设成只读来模拟登记失败，首页出现提示（自带「重新同步」），恢复后再同步能修好。
  it.runIf(process.platform === 'win32')('reports a Codex config.toml set read-only, leaves it as it was, and registers once it can be written again', () => {
    const home = fs.realpathSync.native(temporaryHome())
    const codexPath = path.join(home, '.codex', 'config.toml')
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(codexPath, 'model = "gpt-5.5"\n')
    // 右键属性里勾上「只读」：Node 在 Windows 上把它设成 FILE_ATTRIBUTE_READONLY。
    fs.chmodSync(codexPath, 0o444)
    try {
      const blocked = syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })
      expect(blocked.changed).toEqual([])
      expect(blocked.warnings).toEqual([expect.stringMatching(/^codex：该文件已被设为只读（错误码 E(PERM|ACCES)）$/)])
      expect(fs.readFileSync(codexPath, 'utf8')).toBe('model = "gpt-5.5"\n')
      // The sentence the home page shows next to its 重新同步 button, and the reason only the report can give.
      expect(describeImageMcpWarnings(blocked.warnings)).toBe('images 尚未安装到 Codex CLI：其设置暂时无法写入。请先关闭正在使用的 AI 工具，再点击「重新同步」。')
      expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'missing', blocker: 'readOnly' })
    } finally {
      fs.chmodSync(codexPath, 0o644)
    }
    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })).toEqual({ changed: ['codex'], warnings: [], registered: ['codex'] })
    expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'registered' })
  })

  // Mac、Linux 上只读属性挡不住改名替换，写不进去的是文件夹；管理员什么都写得进去，这条不跑。
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('reports a Codex folder it cannot write into, and registers once it can', () => {
    const home = fs.realpathSync.native(temporaryHome())
    const codexHome = path.join(home, '.codex')
    const codexPath = path.join(codexHome, 'config.toml')
    fs.mkdirSync(codexHome)
    fs.writeFileSync(codexPath, 'model = "gpt-5.5"\n')
    fs.chmodSync(codexHome, 0o555)
    try {
      const blocked = syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })
      expect(blocked.changed).toEqual([])
      expect(blocked.warnings).toEqual([expect.stringMatching(/^codex：/)])
      expect(fs.readFileSync(codexPath, 'utf8')).toBe('model = "gpt-5.5"\n')
      expect(describeImageMcpWarnings(blocked.warnings)).toBe('images 尚未安装到 Codex CLI：其设置暂时无法写入。请先关闭正在使用的 AI 工具，再点击「重新同步」。')
      expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'missing' })
    } finally {
      fs.chmodSync(codexHome, 0o755)
    }
    expect(syncXingmangImageMcpConfigs(roots(home), invocation, { codex: true })).toEqual({ changed: ['codex'], warnings: [], registered: ['codex'] })
    expect(inspectXingmangImageMcpRegistration('codex', roots(home))).toEqual({ state: 'registered' })
  })
})

describe('image tool runtime', () => {
  it('looks for the Node that Codex desktop ships in its runtime cache on each platform', () => {
    expect(codexBundledNodeCandidates('/Users/me', 'darwin')).toEqual([
      '/Users/me/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node',
    ])
    expect(codexBundledNodeCandidates('/home/me', 'linux')).toEqual([
      '/home/me/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node',
    ])
    expect(codexBundledNodeCandidates('C:\\Users\\me', 'win32')).toEqual([
      'C:\\Users\\me\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\node\\bin\\node.exe',
      'C:\\Users\\me\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\node\\node.exe',
    ])
  })

  it('prefers the Node installed on the computer and does not even look at the Codex copy then', async () => {
    const checked: string[] = []
    await expect(resolveXingmangImageNodeExecutable({
      userHome: '/Users/me',
      platform: 'darwin',
      findSystemNode: async () => '/usr/local/bin/node',
      isExecutableFile: async (filePath) => {
        checked.push(filePath)
        return true
      },
    })).resolves.toEqual({ executable: '/usr/local/bin/node', source: 'system' })
    expect(checked).toEqual([])
  })

  it('falls back to the Codex desktop copy only when that file is really there', async () => {
    // Most Codex desktop customers are not developers and have no Node.js; registration used to be skipped for them.
    const [inBin, besideBin] = codexBundledNodeCandidates('C:\\Users\\me', 'win32')
    async function resolveWith(present: readonly string[]) {
      const checked: string[] = []
      const resolved = await resolveXingmangImageNodeExecutable({
        userHome: 'C:\\Users\\me',
        platform: 'win32',
        findSystemNode: async () => null,
        isExecutableFile: async (filePath) => {
          checked.push(filePath)
          return present.includes(filePath)
        },
      })
      return { resolved, checked }
    }
    expect(await resolveWith([inBin, besideBin])).toEqual({ resolved: { executable: inBin, source: 'codex' }, checked: [inBin] })
    expect(await resolveWith([besideBin])).toEqual({ resolved: { executable: besideBin, source: 'codex' }, checked: [inBin, besideBin] })
    // Neither is there (Codex not installed, or an upgrade moved it): nothing is guessed, registration reports no Node.
    expect(await resolveWith([])).toEqual({ resolved: null, checked: [inBin, besideBin] })
  })

  it('never offers the desktop app itself as the runtime', async () => {
    // The packaged app keeps the RunAsNode fuse off, so it cannot run a script; the fallback stays a real Node.
    const builder = fs.readFileSync(path.resolve(__dirname, '..', 'electron-builder.config.cjs'), 'utf8')
    expect(builder).toMatch(/runAsNode: false/)
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      for (const candidate of codexBundledNodeCandidates(os.homedir(), platform)) {
        expect(candidate).not.toBe(process.execPath)
        expect(candidate).toMatch(/codex-primary-runtime/)
      }
    }
  })
})
