import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import * as TOML from '@iarna/toml'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandRunnerError } from './command-runner'
import {
  buildRenamedSkillDirectoryName,
  CodexExtensionService,
  resolveCodexCommand,
  type CodexInvocationOptions,
  type CodexInvoker,
} from './codex-extensions'
import { extensionCommandQueueKey, InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import { setRelocatedFolderPolicy } from './relocated-folders'
import { createSkillImportStaging, discardSkillImportStaging, isSkillImportStagingName } from './skill-import-snapshot'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-extensions-test-'))
  temporaryDirectories.push(directory)
  return directory
}

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function writeExecutable(filePath: string, content: string): void {
  write(filePath, content)
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o700)
}

function mcpList(entries: unknown[]): string {
  return JSON.stringify(entries)
}

// TOML.parse returns AnyJson (string | number | boolean | Date | JsonMap | JsonArray),
// which cannot support chained property access. Tests that read back a written
// config.toml know the fixture shape, so narrow one level at a time the same way
// codex-sessions.ts / provider-sessions.ts already do for their own JSON payloads.
function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function stdioMcp(name: string, env: Record<string, string> = {}): Record<string, unknown> {
  return {
    name,
    enabled: true,
    disabled_reason: null,
    transport: {
      type: 'stdio',
      command: 'node',
      args: ['server.mjs'],
      env,
      env_vars: ['INHERITED_TOKEN'],
      cwd: null,
    },
    startup_timeout_sec: 30,
    tool_timeout_sec: null,
    auth_status: 'unsupported',
  }
}

function httpMcp(name: string, url = 'https://example.test/mcp'): Record<string, unknown> {
  return {
    name,
    enabled: true,
    disabled_reason: null,
    transport: {
      type: 'streamable_http',
      url,
      bearer_token_env_var: 'MCP_TOKEN',
      http_headers: { Authorization: 'Bearer secret-header', 'X-Key': 'secret-key' },
      env_http_headers: { 'X-Env': 'HEADER_ENV' },
    },
    startup_timeout_sec: null,
    tool_timeout_sec: 10,
    auth_status: 'not_logged_in',
  }
}

function pluginCatalog(installed: unknown[] = [], available: unknown[] = []): string {
  return JSON.stringify({ installed, available })
}

function plugin(pluginId: string, installed: boolean, enabled = installed): Record<string, unknown> {
  const [name, marketplaceName] = pluginId.split('@')
  return {
    pluginId,
    name,
    marketplaceName,
    version: '1.2.3',
    installed,
    enabled,
    source: { source: 'local', path: `C:\\plugins\\${name}` },
    installPolicy: 'AVAILABLE',
    authPolicy: 'ON_USE',
  }
}

function marketplaces(entries: unknown[] = []): string {
  return JSON.stringify({ marketplaces: entries })
}

// What a rename reports on Windows while a scanner or the indexer holds the file.
function heldError(): NodeJS.ErrnoException {
  return Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
}

function temporaryNames(directory: string): string[] {
  return fs.readdirSync(directory).filter((name) => name.endsWith('.tmp'))
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('Codex MCP contract and secret boundary', () => {
  it('rejects an oversized config before parsing extension state', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    write(configPath, 'x'.repeat(2 * 1024 * 1024 + 1))
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '[]' })

    await expect(service.listSkills()).rejects.toThrow('2048 KB 安全上限')
  })

  it('uses list/get JSON contracts and removes env/header values from DTOs', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.codex', 'config.toml'), '[mcp_servers.local_server]\ncommand = "node"\n')
    const pluginRoot = path.join(home, 'plugins', 'sample')
    write(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({ mcpServers: '.mcp.json' }))
    write(path.join(pluginRoot, '.mcp.json'), JSON.stringify({ mcpServers: { plugin_server: { type: 'http' } } }))
    const secretValues = ['sk-env-secret', 'Bearer secret-header', 'secret-key', 'HEADER_ENV']
    const calls: string[][] = []
    const invoke: CodexInvoker = async (argv) => {
      calls.push([...argv])
      if (argv[0] === 'plugin') {
        return pluginCatalog([{
          ...plugin('sample@curated', true),
          source: { source: 'local', path: pluginRoot },
        }])
      }
      if (argv[1] === 'get') return JSON.stringify(stdioMcp('local_server', { API_KEY: secretValues[0] }))
      return mcpList([
        stdioMcp('local_server', { API_KEY: secretValues[0] }),
        httpMcp('plugin_server'),
      ])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    const listed = await service.listMcpServers()
    const detail = await service.getMcpServer('local_server')
    const serialized = JSON.stringify({ listed, detail })

    expect(calls).toEqual([
      ['mcp', 'list', '--json'],
      ['plugin', 'list', '--json'],
      ['mcp', 'get', 'local_server', '--json'],
    ])
    for (const secret of secretValues) expect(serialized).not.toContain(secret)
    expect(listed[0]).toMatchObject({
      name: 'local_server',
      envNames: ['API_KEY'],
      inheritedEnvNames: ['INHERITED_TOKEN'],
      origin: 'user',
      editable: true,
    })
    expect(listed[1]).toMatchObject({
      name: 'plugin_server',
      httpHeaderNames: ['Authorization', 'X-Key'],
      inheritedHttpHeaderNames: ['X-Env'],
      origin: 'plugin',
      editable: false,
    })
  })

  it('passes special characters as inert argv and marks env values sensitive', async () => {
    const home = temporaryDirectory()
    const calls: Array<{ argv: string[]; options?: CodexInvocationOptions }> = []
    const secret = 'sk-value; $(never-run) & more'
    const invoke: CodexInvoker = async (argv, options) => {
      calls.push({ argv: [...argv], options })
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') return ''
      return mcpList([stdioMcp('safe_name', { API_TOKEN: secret })])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    const result = await service.addMcpServer({
      type: 'stdio',
      name: 'safe_name',
      command: 'node',
      args: ['script; echo BAD', '--value=a&b'],
      env: { API_TOKEN: secret },
    })

    expect(calls[0].argv).toEqual([
      'mcp', 'add', 'safe_name',
      '--env', `API_TOKEN=${secret}`,
      '--', 'node', 'script; echo BAD', '--value=a&b',
    ])
    expect(calls[0].options?.sensitiveValues).toEqual([secret])
    expect(calls[1].argv).toEqual(['mcp', 'list', '--json'])
    expect(calls[2].argv).toEqual(['plugin', 'list', '--json'])
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  it('writes a server with request headers straight into config.toml even with the CLI installed', async () => {
    const home = temporaryDirectory()
    const calls: string[][] = []
    const invoke: CodexInvoker = async (argv) => {
      calls.push([...argv])
      throw new Error(`带请求头时不该跑命令：${argv.join(' ')}`)
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    const servers = await service.addMcpServer({
      type: 'http', name: 'remote', url: 'https://example.test/mcp', headers: { 'X-Api-Key': 'sk-header-secret' },
    })

    expect(calls).toEqual([])
    expect(asRecord(TOML.parse(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')).mcp_servers)).toEqual({
      remote: { url: 'https://example.test/mcp', http_headers: { 'X-Api-Key': 'sk-header-secret' } },
    })
    // 列表照旧只回请求头的名字，不回值。
    expect(servers.map((server) => [server.name, server.httpHeaderNames])).toEqual([['remote', ['X-Api-Key']]])
    expect(JSON.stringify(servers)).not.toContain('sk-header-secret')
  })

  it('checks config.toml right before running `codex mcp add`, which would replace a same-named server', async () => {
    const home = temporaryDirectory()
    const calls: string[][] = []
    const invoke: CodexInvoker = async (argv) => {
      calls.push([...argv])
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') return ''
      return mcpList([stdioMcp('memory')])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })
    write(path.join(home, '.codex', 'config.toml'), '[mcp_servers.docs]\ncommand = "npx"\n\n[mcp_servers.docs.env]\nTOKEN = "sk-mine"\n')

    await expect(service.addMcpServer({ type: 'stdio', name: 'docs', command: 'node', args: ['other.mjs'] }))
      .rejects.toThrow('已有同名连接，未覆盖。请重新加载后核对。')
    expect(calls.filter((argv) => argv[1] === 'add')).toEqual([])

    await service.addMcpServer({ type: 'stdio', name: 'memory', command: 'node', args: ['server.mjs'] })
    expect(calls.filter((argv) => argv[1] === 'add').map((argv) => argv[2])).toEqual(['memory'])
  })

  it('accepts an HTTP add that persisted before an OAuth command failure', async () => {
    const home = temporaryDirectory()
    let calls = 0
    const invoke: CodexInvoker = async (argv) => {
      calls += 1
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') throw new Error('OAuth browser unavailable')
      return mcpList([httpMcp('remote')])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    await expect(service.addMcpServer({
      type: 'http',
      name: 'remote',
      url: 'https://example.test/mcp',
      bearerTokenEnvVar: 'MCP_TOKEN',
    })).resolves.toHaveLength(1)
    expect(calls).toBe(3)
  })

  it('keeps the add error when a same-named server still points at the old URL', async () => {
    const home = temporaryDirectory()
    const invoke: CodexInvoker = async (argv) => {
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') throw new Error('config write failed')
      return mcpList([httpMcp('demo', 'https://old.example.test/mcp')])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    await expect(service.addMcpServer({
      type: 'http',
      name: 'demo',
      url: 'https://new.example.test/mcp',
      bearerTokenEnvVar: 'MCP_TOKEN',
    })).rejects.toThrow('config write failed')
  })

  it('keeps the add error when a same-named stdio server has different arguments', async () => {
    const home = temporaryDirectory()
    const invoke: CodexInvoker = async (argv) => {
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') throw new Error('config write failed')
      return mcpList([stdioMcp('demo')])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    await expect(service.addMcpServer({
      type: 'stdio', name: 'demo', command: 'node', args: ['new-server.mjs'],
    })).rejects.toThrow('config write failed')
    await expect(service.addMcpServer({
      type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'], env: { EXTRA: 'value' },
    })).rejects.toThrow('config write failed')
    await expect(service.addMcpServer({
      type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'],
    })).resolves.toHaveLength(1)
  })

  it('keeps the add error when only the key value changed and the old value is still saved', async () => {
    const home = temporaryDirectory()
    const invoke: CodexInvoker = async (argv) => {
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') throw new Error('config write failed')
      return mcpList([stdioMcp('demo', { API_TOKEN: 'sk-old-value' })])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    await expect(service.addMcpServer({
      type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'], env: { API_TOKEN: 'sk-new-value' },
    })).rejects.toThrow('config write failed')
    // 清空密钥也算换了值：原来那条还带着旧值，就不能说保存好了。
    await expect(service.addMcpServer({
      type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'], env: { API_TOKEN: '' },
    })).rejects.toThrow('config write failed')
  })

  it('accepts a key change that was saved before the add command failed, without returning the key', async () => {
    const home = temporaryDirectory()
    const secret = 'sk-new-value'
    const invoke: CodexInvoker = async (argv) => {
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') throw new Error('command timed out after writing')
      return mcpList([stdioMcp('demo', { API_TOKEN: secret })])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    const servers = await service.addMcpServer({
      type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'], env: { API_TOKEN: secret },
    })

    expect(servers.map((server) => [server.name, server.envNames])).toEqual([['demo', ['API_TOKEN']]])
    expect(JSON.stringify(servers)).not.toContain(secret)
  })

  it('accepts a failed add only when the saved key values are exactly the requested ones, with random inputs', async () => {
    const home = temporaryDirectory()
    const envName = fc.constantFrom('API_TOKEN', 'OTHER_KEY', 'X')
    const envValue = fc.string({ maxLength: 8 }).filter((value) => !value.includes('\0'))
    const envMap = fc.dictionary(envName, envValue, { maxKeys: 3 })
    await fc.assert(fc.asyncProperty(envMap, envMap, fc.boolean(), async (requested, other, sameAsRequested) => {
      const saved = sameAsRequested ? { ...requested } : other
      const invoke: CodexInvoker = async (argv) => {
        if (argv[0] === 'plugin') return pluginCatalog()
        if (argv[1] === 'add') throw new Error('config write failed')
        return mcpList([stdioMcp('demo', saved)])
      }
      const service = new CodexExtensionService({ homeDirectory: home, invoke })
      const result = service.addMcpServer({
        type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'], env: requested,
      })
      // fast-check 有时给的是没有原型的对象，摊平成普通对象再比，只比名字和值。
      if (isDeepStrictEqual({ ...saved }, { ...requested })) await expect(result).resolves.toHaveLength(1)
      else await expect(result).rejects.toThrow('config write failed')
    }), { numRuns: 300 })
  })

  it('keeps the add error when the listed server does not report its key values', async () => {
    const home = temporaryDirectory()
    const listed = stdioMcp('demo')
    const transport = asRecord(listed.transport)
    if (!transport) throw new Error('fixture transport missing')
    // 名字对得上、值读不出来（不是字符串），就当没读回来，照原样报错。
    transport.env = { API_TOKEN: null }
    const invoke: CodexInvoker = async (argv) => {
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'add') throw new Error('config write failed')
      return mcpList([listed])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    await expect(service.addMcpServer({
      type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'], env: { API_TOKEN: 'sk-new-value' },
    })).rejects.toThrow('config write failed')
  })

  it('blocks deleting non-user MCP servers and rejects invalid HTTP/env input', async () => {
    const home = temporaryDirectory()
    const calls: string[][] = []
    const invoke: CodexInvoker = async (argv) => {
      calls.push([...argv])
      if (argv[0] === 'plugin') return pluginCatalog()
      return mcpList([httpMcp('plugin_server')])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    await expect(service.removeMcpServer('plugin_server')).rejects.toThrow('不能在此删除')
    await expect(service.addMcpServer({
      type: 'http', name: 'bad', url: 'https://user:pass@example.test/#secret',
    })).rejects.toThrow('不能包含用户名或密码')
    await expect(service.addMcpServer({
      type: 'stdio', name: 'bad', command: 'node', env: { 'BAD-NAME': 'secret' },
    })).rejects.toThrow('环境变量名无效')
    expect(calls).toEqual([['mcp', 'list', '--json'], ['plugin', 'list', '--json']])
  })

  it('stops a login still waiting for the browser and returns the list instead of failing', async () => {
    const home = temporaryDirectory()
    const calls: string[][] = []
    let loginSignal: AbortSignal | undefined
    const invoke: CodexInvoker = async (argv, options) => {
      calls.push([...argv])
      if (argv[0] === 'plugin') return pluginCatalog()
      if (argv[1] === 'login') {
        loginSignal = options?.signal
        // Same as runCommand: an aborted command rejects with its own wording.
        return await new Promise<string>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('命令已取消：codex')), { once: true })
        })
      }
      return mcpList([httpMcp('remote_server')])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    const login = service.loginMcpServer('remote_server')
    expect(service.cancelMcpLogin('remote_server')).toBe(true)

    await expect(login).resolves.toEqual([expect.objectContaining({ name: 'remote_server' })])
    expect(loginSignal?.aborted).toBe(true)
    expect(calls[0]).toEqual(['mcp', 'login', 'remote_server'])
    // The finished login is forgotten, so a late cancel finds nothing to stop.
    expect(service.cancelMcpLogin('remote_server')).toBe(false)
  })

  it('still fails a login that ends on its own and only cancels the named server', async () => {
    const home = temporaryDirectory()
    let finish: ((error: Error) => void) | undefined
    const signals: AbortSignal[] = []
    const invoke: CodexInvoker = async (argv, options) => {
      if (argv[1] !== 'login') return mcpList([])
      if (options?.signal) signals.push(options.signal)
      return await new Promise<string>((_resolve, reject) => {
        finish = reject
      })
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    const login = service.loginMcpServer('remote_server')
    expect(service.cancelMcpLogin('other_server')).toBe(false)
    expect(signals.map((signal) => signal.aborted)).toEqual([false])
    finish?.(new Error('命令执行时间过长，已中止：codex'))

    await expect(login).rejects.toThrow('命令执行时间过长')
    expect(() => service.cancelMcpLogin('../remote_server')).toThrow('MCP 名称只能包含字母、数字、下划线和连字符')
  })
})

describe('Codex MCP login through the real command runner', () => {
  it('kills the waiting login command when the customer cancels', async () => {
    const home = temporaryDirectory()
    const packageRoot = path.join(home, 'node_modules', '@openai', 'codex')
    const marker = path.join(home, 'login-started')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    // `mcp login` waits for a browser that never answers; everything else lists nothing.
    write(
      path.join(packageRoot, 'bin', 'codex.js'),
      [
        "const fs = require('node:fs')",
        "if (process.argv[3] === 'login') {",
        `  fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid))`,
        '  setInterval(() => {}, 1000)',
        '} else {',
        "  console.log('[]')",
        '}',
        '',
      ].join('\n'),
    )
    const service = new CodexExtensionService({
      homeDirectory: home,
      codexPackageRoot: packageRoot,
      env: process.env,
      windowsExecutionMode: 'same-user',
    })

    const login = service.loginMcpServer('remote_server')
    try {
      // 平常半秒内就起来了；main 433bcf0 那轮它紧跟在两套各跑一百多秒、大量写文件的测试后面，
      // Windows 跑道上这个新 node 进程过了 10 秒还没写下标记（#1306）。等多久不影响要验的事：取消后进程没了。
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 60_000 })
      const pid = Number(fs.readFileSync(marker, 'utf8'))
      expect(service.cancelMcpLogin('remote_server')).toBe(true)

      await expect(login).resolves.toEqual([])
      expect(() => process.kill(pid, 0)).toThrow()
    } finally {
      // 上面没等到就失败时，先停掉还在起的登录再让 afterEach 删目录：不然它晚些在已删掉的目录里起来、
      // 以退出码 1 结束，又多出一条记不到哪条测试头上的「未处理的错误」。
      service.cancelMcpLogin('remote_server')
      await login.catch(() => undefined)
    }
  }, 90_000)
})

// 只装了 Codex 桌面端：它和 CLI 读同一份 config.toml，外接工具照 `codex mcp add` 的写法直接写进去。
describe('Codex MCP without the Codex CLI', () => {
  function desktopOnly(home: string): { service: CodexExtensionService; configPath: string } {
    const configPath = path.join(home, '.codex', 'config.toml')
    const service = new CodexExtensionService({
      userHome: home,
      invoke: async (argv) => {
        throw new Error(`没装 CLI 时不该跑命令：${argv.join(' ')}`)
      },
      cliInstalled: async () => false,
    })
    return { service, configPath }
  }

  it('lists and gets the user config.toml entries the way the CLI shapes them, without running a command', async () => {
    const home = temporaryDirectory()
    const { service, configPath } = desktopOnly(home)
    write(configPath, [
      'model = "m"',
      '',
      '[mcp_servers.files]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-filesystem"]',
      'enabled = false',
      '',
      '[mcp_servers.files.env]',
      'TOKEN = "sk-env-secret"',
      '',
      '[mcp_servers.github]',
      'url = "https://api.example.test/mcp"',
      'bearer_token_env_var = "GITHUB_TOKEN"',
      '',
      '[mcp_servers.plain]',
      'url = "https://plain.example.test/mcp"',
      '',
      '[mcp_servers."has.dot"]',
      'command = "node"',
      '',
    ].join('\n'))

    const servers = await service.listMcpServers()

    expect(servers.map((server) => [server.name, server.transportType, server.enabled, server.authStatus, server.editable])).toEqual([
      ['files', 'stdio', false, 'unsupported', true],
      ['github', 'http', true, 'bearer_token', true],
      ['plain', 'http', true, 'unknown', true],
    ])
    expect(servers[0]).toMatchObject({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'], envNames: ['TOKEN'] })
    expect(JSON.stringify(servers)).not.toContain('sk-env-secret')
    await expect(service.getMcpServer('files')).resolves.toEqual(servers[0])
    await expect(service.getMcpServer('github')).resolves.toEqual(servers[1])
  })

  it('rejects a missing server without running a command or changing the config', async () => {
    const { service, configPath } = desktopOnly(temporaryDirectory())
    const original = '[mcp_servers.docs]\ncommand = "node"\n'
    write(configPath, original)

    await expect(service.getMcpServer('Docs')).rejects.toThrow('没有找到这个外接工具')
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })

  it('writes a new server after the existing lines, the way `codex mcp add` lays it out', async () => {
    const home = temporaryDirectory()
    const { service, configPath } = desktopOnly(home)
    const original = '# 客户自己写的说明\nmodel = "gpt-5.4" # 常用\n'
    write(configPath, original)

    const stdio = await service.addMcpServer({ type: 'stdio', name: 'memory', command: 'npx', args: ['-y', 'server-memory'], env: { MEMORY_FILE: '/tmp/m.json' } })
    const http = await service.addMcpServer({ type: 'http', name: 'github', url: 'https://api.example.test/mcp', bearerTokenEnvVar: 'GITHUB_TOKEN' })

    const written = fs.readFileSync(configPath, 'utf8')
    expect(written.startsWith(original)).toBe(true)
    expect(TOML.parse(written)).toEqual({
      model: 'gpt-5.4',
      mcp_servers: {
        memory: { command: 'npx', args: ['-y', 'server-memory'], env: { MEMORY_FILE: '/tmp/m.json' } },
        github: { url: 'https://api.example.test/mcp', bearer_token_env_var: 'GITHUB_TOKEN' },
      },
    })
    expect(stdio.map((server) => server.name)).toEqual(['memory'])
    expect(http.map((server) => server.name)).toEqual(['github', 'memory'])
    // 空的参数和环境变量不写，和命令一样。
    await service.addMcpServer({ type: 'stdio', name: 'bare', command: 'uvx' })
    expect(asRecord(asRecord(TOML.parse(fs.readFileSync(configPath, 'utf8')).mcp_servers)?.bare)).toEqual({ command: 'uvx' })
  })

  it('writes request headers into http_headers, since `codex mcp add` has no switch for them', async () => {
    const home = temporaryDirectory()
    const { service, configPath } = desktopOnly(home)
    write(configPath, 'model = "m"\n')

    await service.addMcpServer({
      type: 'http',
      name: 'docs',
      url: 'https://docs.example.test/mcp',
      headers: { Authorization: 'Bearer sk-secret', 'X-Region': ' cn ' },
    })

    expect(asRecord(TOML.parse(fs.readFileSync(configPath, 'utf8')).mcp_servers)).toEqual({
      docs: { url: 'https://docs.example.test/mcp', http_headers: { Authorization: 'Bearer sk-secret', 'X-Region': 'cn' } },
    })
    await expect(service.addMcpServer({ type: 'http', name: 'bad', url: 'https://docs.example.test/mcp', headers: { Authorization: 'a\nb' } }))
      .rejects.toThrow('MCP 请求头格式错误')
    await expect(service.addMcpServer({
      type: 'http', name: 'oauth', url: 'https://docs.example.test/mcp', headers: { Authorization: 'Bearer x' }, oauthClientId: 'client',
    })).rejects.toThrow('带请求头的连接无需填写 OAuth Client ID 和 OAuth Resource')
    expect(Object.keys(asRecord(TOML.parse(fs.readFileSync(configPath, 'utf8')).mcp_servers) ?? {})).toEqual(['docs'])
  })

  it('leaves a same-named server and the whole file alone instead of replacing it', async () => {
    const home = temporaryDirectory()
    const { service, configPath } = desktopOnly(home)
    const original = '[mcp_servers.docs]\ncommand = "old"\nstartup_timeout_sec = 5\n\n[mcp_servers.docs.env]\nTOKEN = "t"\n\n# 下面是 files\n[mcp_servers.files]\ncommand = "npx"\n'
    write(configPath, original)

    // 页面上那份列表是旧的、没读出这条时，也不能把客户原来那条连同密钥换掉。
    await expect(service.addMcpServer({ type: 'http', name: 'docs', url: 'https://docs.example.test/mcp' }))
      .rejects.toThrow('已有同名连接，未覆盖。请重新加载后核对。')
    await expect(service.addMcpServer({ type: 'stdio', name: 'docs', command: 'old' }))
      .rejects.toThrow('已有同名连接，未覆盖。请重新加载后核对。')
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
  })

  it('refuses the OAuth fields it has nowhere to write, before touching the file', async () => {
    const home = temporaryDirectory()
    const { service, configPath } = desktopOnly(home)
    write(configPath, 'model = "m"\n')

    await expect(service.addMcpServer({ type: 'http', name: 'docs', url: 'https://docs.example.test/mcp', oauthClientId: 'client' }))
      .rejects.toThrow('未安装 Codex CLI 时无法填写 OAuth Client ID 和 OAuth Resource')
    await expect(service.addMcpServer({ type: 'stdio', name: 'bad name', command: 'node' })).rejects.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toBe('model = "m"\n')
  })

  it('removes a server with its own tables, and the empty [mcp_servers] header after the last one', async () => {
    const home = temporaryDirectory()
    const { service, configPath } = desktopOnly(home)
    write(configPath, 'model = "m"\n\n[mcp_servers]\n\n[mcp_servers.docs]\ncommand = "npx"\n\n[mcp_servers.docs.env]\nTOKEN = "t"\n\n[mcp_servers.files]\ncommand = "uvx"\n')

    expect((await service.removeMcpServer('docs')).map((server) => server.name)).toEqual(['files'])
    expect(fs.readFileSync(configPath, 'utf8')).toBe('model = "m"\n\n[mcp_servers]\n\n[mcp_servers.files]\ncommand = "uvx"\n')
    expect(await service.removeMcpServer('files')).toEqual([])
    expect(fs.readFileSync(configPath, 'utf8')).toBe('model = "m"\n')
    // 早就不在的再删一次，照旧回列表、不写文件。
    expect(await service.removeMcpServer('files')).toEqual([])
  })

  it('still runs the CLI when it is installed', async () => {
    const home = temporaryDirectory()
    const calls: string[][] = []
    const service = new CodexExtensionService({
      userHome: home,
      invoke: async (argv) => {
        calls.push([...argv])
        return argv[1] === 'list' ? '[]' : ''
      },
      cliInstalled: async () => true,
    })

    await expect(service.removeMcpServer('docs')).resolves.toEqual([])
    expect(calls).toEqual([['mcp', 'list', '--json']])
  })
})

// Codex 没有 `mcp enable / disable`：开关就是用户 config.toml 里那条的 enabled，装没装 CLI 都直接改这一行。
describe('Codex MCP enable switch', () => {
  it('turns a server off and back on by its enabled line, leaving comments and its other tables alone', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    const service = new CodexExtensionService({
      userHome: home,
      invoke: async (argv) => {
        throw new Error(`没装 CLI 时不该跑命令：${argv.join(' ')}`)
      },
      cliInstalled: async () => false,
    })
    const original = [
      '# 客户自己写的说明',
      '[mcp_servers.docs]',
      'command = "npx" # 常用',
      'args = ["-y", "docs"]',
      '',
      '[mcp_servers.docs.env]',
      'TOKEN = "t"',
      '',
      '# 下面是 files',
      '[mcp_servers.files]',
      'command = "uvx"',
      '',
    ].join('\n')
    write(configPath, original)

    const off = await service.setMcpServerEnabled('docs', false)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original.replace('args = ["-y", "docs"]\n', 'args = ["-y", "docs"]\nenabled = false\n'))
    expect(off.map((server) => [server.name, server.enabled])).toEqual([['docs', false], ['files', true]])

    const on = await service.setMcpServerEnabled('docs', true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original.replace('args = ["-y", "docs"]\n', 'args = ["-y", "docs"]\nenabled = true\n'))
    expect(on.map((server) => [server.name, server.enabled])).toEqual([['docs', true], ['files', true]])

    // 已经是这个状态的不再写。
    const settled = fs.readFileSync(configPath, 'utf8')
    await service.setMcpServerEnabled('files', true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(settled)
  })

  it('writes nothing for a server the user config.toml does not hold and reports the failed check', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    const service = new CodexExtensionService({ userHome: home, invoke: async () => '[]', cliInstalled: async () => false })
    write(configPath, '[mcp_servers.files]\ncommand = "uvx"\n')

    await expect(service.setMcpServerEnabled('ghost', false)).rejects.toThrow('MCP 配置写入后未通过 Codex 对账')
    await expect(service.setMcpServerEnabled('bad name', false)).rejects.toThrow()
    expect(fs.readFileSync(configPath, 'utf8')).toBe('[mcp_servers.files]\ncommand = "uvx"\n')
  })

  it('checks the result against `codex mcp list` when the CLI is installed and runs no other command', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    write(configPath, '[mcp_servers.local_server]\ncommand = "node"\n')
    const calls: string[][] = []
    // A same-named server in a trusted project would keep Codex reporting it enabled; stand that in with `shadowed`.
    let shadowed = false
    const service = new CodexExtensionService({
      userHome: home,
      invoke: async (argv) => {
        calls.push([...argv])
        const entry = asRecord(asRecord(TOML.parse(fs.readFileSync(configPath, 'utf8')).mcp_servers)?.local_server)
        return mcpList([{ ...stdioMcp('local_server'), enabled: shadowed || entry?.enabled !== false }])
      },
      cliInstalled: async () => true,
    })

    expect((await service.setMcpServerEnabled('local_server', false)).map((server) => server.enabled)).toEqual([false])
    expect(calls).toEqual([['mcp', 'list', '--json']])

    shadowed = true
    await service.setMcpServerEnabled('local_server', true)
    await expect(service.setMcpServerEnabled('local_server', false)).rejects.toThrow('MCP 配置写入后未通过 Codex 对账')
  })
})

describe('Codex Plugin and marketplace contracts', () => {
  it('parses official list shapes and reconciles install using JSON commands', async () => {
    const home = temporaryDirectory()
    const calls: string[][] = []
    let installed = false
    const invoke: CodexInvoker = async (argv) => {
      calls.push([...argv])
      if (argv[0] === 'plugin' && argv[1] === 'add') {
        installed = true
        return JSON.stringify({ installed: true })
      }
      if (argv[1] === 'list') {
        return installed
          ? pluginCatalog([plugin('sample@curated', true)])
          : pluginCatalog([], [plugin('sample@curated', false)])
      }
      return marketplaces([{ name: 'curated', root: 'C:\\market' }])
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke })

    const catalog = await service.addPlugin('sample@curated')

    expect(calls[0]).toEqual(['plugin', 'add', 'sample@curated', '--json'])
    expect(calls).toContainEqual(['plugin', 'list', '--available', '--json'])
    expect(calls).toContainEqual(['plugin', 'marketplace', 'list', '--json'])
    expect(catalog.plugins[0]).toMatchObject({ pluginId: 'sample@curated', installed: true })
    expect(catalog.marketplaces).toEqual([{ name: 'curated', root: 'C:\\market' }])
  })

  it('says why a plugin could not be added, not only that the command failed', async () => {
    const failure = new CommandRunnerError('命令执行失败（退出码 1）：codex', {
      code: 'EXIT_NON_ZERO',
      executable: 'codex',
      argv: ['plugin', 'add', 'sample@curated', '--json'],
      exitCode: 1,
      signal: null,
      stdout: '',
      stderr: 'Error: Executable not found in $PATH: "git"\n',
      outputBytes: 48,
      maxOutputBytes: 1024,
      durationMs: 7,
    })
    const invoke: CodexInvoker = async (argv) => {
      if (argv[0] === 'plugin' && argv[1] === 'add') throw failure
      return '[]'
    }
    const service = new CodexExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    const error = await service.addPlugin('sample@curated').then(() => null, (reason: unknown) => reason)

    expect((error as Error).message).toBe('命令执行失败（退出码 1）：codex（命令输出：Error: Executable not found in $PATH: "git"）')
    expect((error as Error).cause).toBe(failure)
  })

  it('writes plugin enabled state structurally, backs up, and preserves unrelated TOML', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    const original = [
      '# 客户自己写的说明',
      'model = "gpt-test"',
      '[features]',
      'goals = true',
      '[plugins."sample@curated"] # 试用中',
      'enabled = false # 先关着',
      '',
    ].join('\n')
    write(configPath, original)
    const invoke: CodexInvoker = async (argv) => {
      if (argv[1] === 'list') {
        const parsed = TOML.parse(fs.readFileSync(configPath, 'utf8'))
        const pluginEntry = asRecord(asRecord(parsed.plugins)?.['sample@curated'])
        const enabled = Boolean(pluginEntry?.enabled)
        return pluginCatalog([plugin('sample@curated', true, enabled)])
      }
      return marketplaces()
    }
    const service = new CodexExtensionService({ homeDirectory: home, configPath, invoke })

    const catalog = await service.setPluginEnabled('sample@curated', true)
    const parsed = TOML.parse(fs.readFileSync(configPath, 'utf8'))

    expect(catalog.plugins[0].enabled).toBe(true)
    expect(parsed.model).toBe('gpt-test')
    expect(asRecord(parsed.features)?.goals).toBe(true)
    expect(asRecord(asRecord(parsed.plugins)?.['sample@curated'])?.enabled).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original.replace('enabled = false # 先关着', 'enabled = true # 先关着'))
    expect(catalog.rewriteNotice).toBeUndefined()
    const backups = fs.readdirSync(path.dirname(configPath)).filter((name) => name.startsWith('config.toml.bak.'))
    expect(backups).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(configPath), backups[0]), 'utf8')).toBe(original)
  })

  it('appends a new Plugin table without touching the rest of the file', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    const original = '# 客户自己写的说明\r\nmodel = "gpt-test"\r\n[features]\r\ngoals = true\r\n'
    write(configPath, original)
    const invoke: CodexInvoker = async (argv) => {
      if (argv[1] === 'list') {
        const parsed = TOML.parse(fs.readFileSync(configPath, 'utf8'))
        const enabled = Boolean(asRecord(asRecord(parsed.plugins)?.['sample@curated'])?.enabled)
        return pluginCatalog([plugin('sample@curated', true, enabled)])
      }
      return marketplaces()
    }
    const service = new CodexExtensionService({ homeDirectory: home, configPath, invoke })

    const catalog = await service.setPluginEnabled('sample@curated', true)

    expect(catalog.rewriteNotice).toBeUndefined()
    expect(fs.readFileSync(configPath, 'utf8')).toBe(`${original}\r\n[plugins."sample@curated"]\r\nenabled = true\r\n`)
  })

  it('rewrites the whole file and says so when the Plugin table is written inline', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    write(configPath, '# 说明\nmodel = "gpt-test"\nplugins = { "sample@curated" = { enabled = false } }\n')
    const invoke: CodexInvoker = async (argv) => {
      if (argv[1] === 'list') {
        const parsed = TOML.parse(fs.readFileSync(configPath, 'utf8'))
        const enabled = Boolean(asRecord(asRecord(parsed.plugins)?.['sample@curated'])?.enabled)
        return pluginCatalog([plugin('sample@curated', true, enabled)])
      }
      return marketplaces()
    }
    const service = new CodexExtensionService({ homeDirectory: home, configPath, invoke })

    const catalog = await service.setPluginEnabled('sample@curated', true)

    expect(TOML.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({
      model: 'gpt-test',
      plugins: { 'sample@curated': { enabled: true } },
    })
    expect(catalog.rewriteNotice).toContain('手写注释可能丢失')
    expect(catalog.rewriteNotice).toContain('config.toml.bak.')
  })

  it('waits out a scanner briefly holding config.toml while switching a Plugin', async () => {
    const home = temporaryDirectory()
    const configPath = path.join(home, '.codex', 'config.toml')
    write(configPath, 'model = "gpt-test"\n[plugins."sample@curated"]\nenabled = false\n')
    const invoke: CodexInvoker = async (argv) => {
      if (argv[1] === 'list') {
        const parsed = TOML.parse(fs.readFileSync(configPath, 'utf8'))
        const enabled = Boolean(asRecord(asRecord(parsed.plugins)?.['sample@curated'])?.enabled)
        return pluginCatalog([plugin('sample@curated', true, enabled)])
      }
      return marketplaces()
    }
    const service = new CodexExtensionService({ homeDirectory: home, configPath, invoke })
    const originalRename = fs.renameSync.bind(fs)
    let held = 2
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (held > 0 && path.resolve(String(to)) === path.resolve(configPath)) {
        held -= 1
        throw heldError()
      }
      originalRename(from, to)
    })

    const catalog = await service.setPluginEnabled('sample@curated', true)

    expect(held).toBe(0)
    expect(catalog.plugins[0].enabled).toBe(true)
    expect(TOML.parse(fs.readFileSync(configPath, 'utf8')).model).toBe('gpt-test')
    expect(temporaryNames(path.dirname(configPath))).toEqual([])
  })

  it('rejects traversal in sparse checkout before invoking Codex', async () => {
    const calls: string[][] = []
    const service = new CodexExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async (argv) => { calls.push([...argv]); return '{}' },
    })

    await expect(service.addMarketplace({
      source: 'owner/repo',
      sparse: ['plugins/good', '../outside'],
    })).rejects.toThrow('仓库内的相对路径')
    expect(calls).toEqual([])
  })
})

describe('cross-device project Skill removal', () => {
  function fixture() {
    const home = temporaryDirectory()
    const repositoryRoot = temporaryDirectory()
    const directory = path.join(repositoryRoot, '.agents', 'skills', 'alpha')
    const definition = path.join(directory, 'SKILL.md')
    const resource = path.join(directory, 'scripts', 'run')
    const trash = path.join(home, 'app-trash')
    write(definition, '---\nname: Alpha\n---\n')
    writeExecutable(resource, 'original')
    const service = new CodexExtensionService({ homeDirectory: home, repositoryRoot, trashDirectory: trash })
    const rename = fs.renameSync.bind(fs)
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === directory && path.dirname(String(to)) === trash) {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
      }
      rename(from, to)
    })
    return { directory, definition, resource, trash, service }
  }

  it('moves existing resources above the import size limit and retries a short file lock', async () => {
    const { directory, definition, resource, service } = fixture()
    const bytes = 50 * 1024 * 1024 + 1
    fs.truncateSync(resource, bytes)
    await expect(service.importSkill({ sourcePath: directory })).rejects.toThrow('超过安全限制')
    const unlink = fs.promises.unlink.bind(fs.promises)
    let attempts = 0
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (String(file) === resource && ++attempts === 1) throw heldError()
      await unlink(file)
    })
    const { skills, trashPath } = await service.uninstallSkill(definition)
    expect(attempts).toBe(2)
    expect(skills).toEqual([])
    expect(fs.existsSync(directory)).toBe(false)
    const backup = path.join(trashPath, 'scripts', 'run')
    expect(fs.statSync(backup).size).toBe(bytes)
    if (process.platform !== 'win32') expect(fs.statSync(backup).mode & 0o100).toBe(0o100)
  })

  it('cleans up a partial backup after running out of space and leaves the original intact', async () => {
    const { definition, resource, trash, service } = fixture()
    const open = fs.promises.open.bind(fs.promises)
    let writes = 0
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (String(args[0]).startsWith(trash + path.sep) && args[1] === 'wx' && ++writes === 2) {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return open(...args)
    })
    await expect(service.uninstallSkill(definition)).rejects.toThrow('技能备份没有完成')
    expect(writes).toBe(2)
    expect(fs.readFileSync(resource, 'utf8')).toBe('original')
    expect(fs.readFileSync(definition, 'utf8')).toContain('Alpha')
    expect(fs.readdirSync(trash)).toEqual([])
  })

  it.each(['junction', 'hard link'])('refuses a %s inside an existing Skill before deleting anything', async (kind) => {
    const { directory, definition, resource, trash, service } = fixture()
    const other = temporaryDirectory()
    write(path.join(other, 'file'), 'outside')
    if (kind === 'junction') fs.symlinkSync(other, path.join(directory, 'other'), 'junction')
    else fs.linkSync(path.join(other, 'file'), path.join(directory, 'other'))
    await expect(service.uninstallSkill(definition)).rejects.toThrow('为了安全没有移除')
    expect(fs.readFileSync(resource, 'utf8')).toBe('original')
    expect(fs.readFileSync(path.join(other, 'file'), 'utf8')).toBe('outside')
    expect(fs.readdirSync(trash)).toEqual([])
  })

  it('restores deleted files and their disabled state when removal fails partway through', async () => {
    const { directory, definition, resource, service } = fixture()
    await service.setSkillEnabled(definition, false)
    const rm = fs.promises.rm.bind(fs.promises)
    vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
      if (String(file) !== directory) return rm(file, options)
      await rm(definition)
      throw new Error('interrupted')
    })
    const rmdir = fs.promises.rmdir.bind(fs.promises)
    vi.spyOn(fs.promises, 'rmdir').mockImplementation(async (file) => {
      if (String(file) === directory) throw new Error('interrupted')
      await rmdir(file)
    })
    await expect(service.uninstallSkill(definition)).rejects.toThrow('原文件已恢复')
    expect(fs.readFileSync(resource, 'utf8')).toBe('original')
    if (process.platform !== 'win32') expect(fs.statSync(resource).mode & 0o100).toBe(0o100)
    expect(await service.listSkills()).toMatchObject([{ name: 'Alpha', enabled: false }])
  })

  it('refuses a replacement at the next deletion attempt and reports the saved original', async () => {
    const { definition, resource, service, trash } = fixture()
    const unlink = fs.promises.unlink.bind(fs.promises)
    let replaced = false
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (String(file) === resource && !replaced) {
        replaced = true
        write(resource, 'edited during retry')
        throw heldError()
      }
      await unlink(file)
    })
    await expect(service.uninstallSkill(definition)).rejects.toThrow('完整副本已保留在星芒回收站')
    expect(fs.readFileSync(resource, 'utf8')).toBe('edited during retry')
    expect(fs.readFileSync(definition, 'utf8')).toContain('Alpha')
    expect(fs.readFileSync(path.join(trash, fs.readdirSync(trash)[0], 'scripts', 'run'), 'utf8')).toBe('original')
  })

  it('never restores deleted resources through a newly planted junction', async () => {
    const { directory, definition, resource, service } = fixture()
    const outside = temporaryDirectory()
    const rmdir = fs.promises.rmdir.bind(fs.promises)
    vi.spyOn(fs.promises, 'rmdir').mockImplementation(async (file) => {
      if (String(file) === directory) fs.symlinkSync(outside, path.dirname(resource), 'junction')
      await rmdir(file)
    })
    await expect(service.uninstallSkill(definition)).rejects.toThrow('完整副本已保留在星芒回收站')
    expect(fs.readdirSync(outside)).toEqual([])
    expect(fs.lstatSync(path.dirname(resource)).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(definition, 'utf8')).toContain('Alpha')
  })

  it('never overwrites a concurrent edit when restoring other files after a failed removal', async () => {
    const { directory, definition, resource, service, trash } = fixture()
    const rmdir = fs.promises.rmdir.bind(fs.promises)
    vi.spyOn(fs.promises, 'rmdir').mockImplementation(async (file) => {
      if (String(file) === directory) write(definition, 'new content')
      await rmdir(file)
    })
    await expect(service.uninstallSkill(definition)).rejects.toThrow('完整副本已保留在星芒回收站')
    expect(fs.readFileSync(definition, 'utf8')).toBe('new content')
    expect(fs.readFileSync(resource, 'utf8')).toBe('original')
    expect(fs.readdirSync(trash)).toHaveLength(1)
    expect(fs.readFileSync(path.join(trash, fs.readdirSync(trash)[0], 'SKILL.md'), 'utf8')).toContain('Alpha')
  })
})

describe('Skill discovery and managed mutations', () => {
  it('does not recreate a missing project directory when importing a Skill', async () => {
    const home = temporaryDirectory()
    const repositoryRoot = path.join(temporaryDirectory(), 'missing')
    const source = path.join(temporaryDirectory(), 'alpha')
    write(path.join(source, 'SKILL.md'), '---\nname: Alpha\n---\n')
    const service = new CodexExtensionService({ homeDirectory: home, repositoryRoot })
    await expect(service.importSkill({ sourcePath: source, scope: 'repo' })).rejects.toThrow('原工作文件夹已不存在')
    expect(fs.existsSync(repositoryRoot)).toBe(false)
  })

  it('uses custom Codex config and Skills while preserving user and repository roots', async () => {
    const userHome = temporaryDirectory()
    const codexHome = temporaryDirectory()
    const repository = temporaryDirectory()
    write(path.join(codexHome, 'skills', 'codex-user', 'SKILL.md'), '---\nname: Codex User\n---\n')
    write(path.join(userHome, '.agents', 'skills', 'agents-user', 'SKILL.md'), '---\nname: Agents User\n---\n')
    write(path.join(repository, '.codex', 'skills', 'codex-project', 'SKILL.md'), '---\nname: Codex Project\n---\n')
    write(path.join(repository, '.agents', 'skills', 'agents-project', 'SKILL.md'), '---\nname: Agents Project\n---\n')
    write(path.join(codexHome, 'config.toml'), '[mcp_servers.custom]\ncommand = "node"\n')
    const service = new CodexExtensionService({
      userHome,
      codexHome,
      repositoryRoot: repository,
      env: { HOME: userHome, CODEX_HOME: codexHome },
      invoke: async (argv) => argv[0] === 'plugin'
        ? pluginCatalog()
        : mcpList([stdioMcp('custom')]),
    })

    expect(await service.listMcpServers()).toEqual([
      expect.objectContaining({ name: 'custom', origin: 'user', editable: true }),
    ])
    expect((await service.listSkills()).map((item) => item.name)).toEqual(expect.arrayContaining([
      'Codex User',
      'Agents User',
      'Codex Project',
      'Agents Project',
    ]))
    expect(service.getRepositoryContext().repositoryRoot).toBe(repository)
    expect(fs.existsSync(path.join(userHome, '.codex'))).toBe(false)
  })

  it('skips a Skill root that is a directory junction', async () => {
    const home = temporaryDirectory()
    const outside = temporaryDirectory()
    write(path.join(outside, 'linked-skill', 'SKILL.md'), '---\nname: Linked\n---\n')
    fs.mkdirSync(path.join(home, '.agents'), { recursive: true })
    fs.symlinkSync(outside, path.join(home, '.agents', 'skills'), 'junction')
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    expect(await service.listSkills()).toEqual([])
  })

  it('yields to the event loop while discovering Skills instead of blocking the main process', async () => {
    const home = temporaryDirectory()
    for (const name of ['alpha', 'beta', 'gamma']) {
      write(path.join(home, '.agents', 'skills', name, 'SKILL.md'), `---\nname: ${name}\n---\n`)
    }
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })
    let yielded = false
    setImmediate(() => { yielded = true })

    const pending = service.listSkills()
    expect(yielded).toBe(false)
    const skills = await pending

    expect(yielded).toBe(true)
    expect(skills.map((skill) => skill.name)).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('treats the home directory as no repository and updates repository context at runtime', async () => {
    const home = temporaryDirectory()
    const repository = temporaryDirectory()
    write(path.join(home, '.agents', 'skills', 'user-skill', 'SKILL.md'), '---\nname: User\n---\n')
    write(path.join(repository, '.agents', 'skills', 'repo-skill', 'SKILL.md'), '---\nname: Repo\n---\n')
    const service = new CodexExtensionService({
      homeDirectory: home,
      repositoryRoot: home,
      invoke: async () => '',
    })

    expect(service.getRepositoryContext()).toEqual({ repositoryRoot: null })
    expect(await service.listSkills()).toEqual([
      expect.objectContaining({ name: 'User', scope: 'user' }),
    ])

    expect(service.setRepositoryContext(repository)).toEqual({ repositoryRoot: path.resolve(repository) })
    expect(await service.listSkills()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'User', scope: 'user' }),
      expect.objectContaining({ name: 'Repo', scope: 'repo' }),
    ]))

    expect(service.setRepositoryContext(home)).toEqual({ repositoryRoot: null })
    expect((await service.listSkills()).some((skill) => skill.scope === 'repo')).toBe(false)
  })

  it('scans agents and legacy roots, parses frontmatter, and applies skills.config', async () => {
    const home = temporaryDirectory()
    const first = path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')
    const second = path.join(home, '.codex', 'skills', 'legacy', 'SKILL.md')
    const system = path.join(home, '.codex', 'skills', '.system', 'internal', 'SKILL.md')
    write(first, '---\nname: Alpha Skill\ndescription: First skill\n---\nBody\n')
    write(second, '---\nname: Legacy\ndescription: Compatible root\n---\n')
    write(system, '---\nname: Internal\n---\n')
    write(path.join(home, '.codex', 'config.toml'), [
      'model = "gpt-test"',
      '[[skills.config]]',
      `path = ${JSON.stringify(first)}`,
      'enabled = false',
      '',
    ].join('\n'))
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    const skills = await service.listSkills()

    expect(skills).toHaveLength(3)
    expect(skills.find((skill) => skill.name === 'Alpha Skill')).toMatchObject({
      description: 'First skill', enabled: false, scope: 'user', source: 'agents', managed: true,
    })
    expect(skills.find((skill) => skill.name === 'Legacy')).toMatchObject({ source: 'codex', managed: true })
    expect(skills.find((skill) => skill.name === 'Internal')).toMatchObject({ scope: 'system', managed: false })
  })

  it('toggles a managed skill with backup while preserving unrelated TOML', async () => {
    const home = temporaryDirectory()
    const skillPath = path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    write(skillPath, '---\nname: Alpha\ndescription: Test\n---\n')
    const original = 'model = "gpt-test" # 默认型号\n[features]\ngoals = true\n'
    write(configPath, original)
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    const { skills, rewriteNotice } = await service.setSkillEnabled(skillPath, false)
    const parsed = TOML.parse(fs.readFileSync(configPath, 'utf8'))

    expect(skills[0].enabled).toBe(false)
    expect(parsed.model).toBe('gpt-test')
    expect(asRecord(parsed.features)?.goals).toBe(true)
    expect(asRecord(parsed.skills)?.config).toEqual([{ path: skillPath, enabled: false }])
    expect(fs.readFileSync(configPath, 'utf8').startsWith(`${original}\n[[skills.config]]\n`)).toBe(true)
    expect(fs.readdirSync(path.dirname(configPath)).some((name) => name.startsWith('config.toml.bak.'))).toBe(true)
    expect(rewriteNotice).toBeUndefined()

    await service.setSkillEnabled(skillPath, true)
    expect(fs.readFileSync(configPath, 'utf8').startsWith(original)).toBe(true)
    expect(asRecord(TOML.parse(fs.readFileSync(configPath, 'utf8')).skills)?.config).toEqual([{ path: skillPath, enabled: true }])
  })

  it('prunes old config.toml backups while keeping the most recent ones', async () => {
    const home = temporaryDirectory()
    const skillPath = path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    write(skillPath, '---\nname: Alpha\ndescription: Test\n---\n')
    write(configPath, 'model = "gpt-test"\n')
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    for (let index = 0; index < 8; index += 1) {
      await service.setSkillEnabled(skillPath, index % 2 === 0)
    }
    const backups = fs.readdirSync(path.dirname(configPath))
      .filter((name) => name.startsWith('config.toml.bak.'))
    expect(backups.length).toBeGreaterThan(0)
    expect(backups.length).toBeLessThanOrEqual(5)
  })

  it('waits behind a config save in the queue before switching a plugin or skill (#1157 item 9)', async () => {
    const home = temporaryDirectory()
    const skillPath = path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    write(skillPath, '---\nname: Alpha\ndescription: Test\n---\n')
    const original = 'model = "gpt-test"\n[plugins."sample@curated"]\nenabled = false\n'
    write(configPath, original)
    const invoke: CodexInvoker = async (argv) => {
      if (argv[1] !== 'list') return marketplaces()
      const pluginEntry = asRecord(asRecord(TOML.parse(fs.readFileSync(configPath, 'utf8')).plugins)?.['sample@curated'])
      return pluginCatalog([plugin('sample@curated', true, Boolean(pluginEntry?.enabled))])
    }
    // 保存 Codex 配置正占着这一队、在等模型检测。
    let releaseSave = (): void => undefined
    let queue: Promise<unknown> = new Promise<void>((resolve) => { releaseSave = resolve })
    let queued = 0
    function serializeConfigWrite<T>(operation: () => Promise<T>): Promise<T> {
      queued += 1
      const next = queue.then(operation, operation)
      queue = next.catch(() => undefined)
      return next
    }
    const service = new CodexExtensionService({ homeDirectory: home, configPath, invoke, serializeConfigWrite })

    const pluginSwitch = service.setPluginEnabled('sample@curated', true)
    const skillSwitch = service.setSkillEnabled(skillPath, false)
    await vi.waitFor(() => expect(queued).toBe(2))
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)

    releaseSave()
    expect((await pluginSwitch).plugins[0].enabled).toBe(true)
    expect((await skillSwitch).skills[0].enabled).toBe(false)
    const parsed = TOML.parse(fs.readFileSync(configPath, 'utf8'))
    expect(asRecord(asRecord(parsed.plugins)?.['sample@curated'])?.enabled).toBe(true)
    expect(asRecord(parsed.skills)?.config).toEqual([{ path: skillPath, enabled: false }])

    // 卸载时删启停记录也排同一队。
    await service.uninstallSkill(skillPath)
    expect(queued).toBe(3)
    expect(asRecord(TOML.parse(fs.readFileSync(configPath, 'utf8')).skills)?.config ?? []).toEqual([])
  })

  it('refuses to mutate config.toml through a directory junction', async () => {
    const home = temporaryDirectory()
    const outside = temporaryDirectory()
    write(path.join(outside, 'config.toml'), 'model = "outside"\n')
    fs.symlinkSync(outside, path.join(home, '.codex'), 'junction')
    const service = new CodexExtensionService({
      homeDirectory: home,
      invoke: async (argv) => argv[1] === 'marketplace'
        ? JSON.stringify({ marketplaces: [] })
        : JSON.stringify({ installed: [{ pluginId: 'sample@market', installed: true, enabled: true }] }),
    })

    await expect(service.setPluginEnabled('sample@market', false)).rejects.toThrow('符号链接')
    expect(fs.readFileSync(path.join(outside, 'config.toml'), 'utf8')).toBe('model = "outside"\n')
  })

  it('keeps the original error and the previous config.toml when it stays held', async () => {
    const home = temporaryDirectory()
    const skillPath = path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    write(skillPath, '---\nname: Alpha\ndescription: Test\n---\n')
    write(configPath, 'model = "gpt-test"\n')
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })
    const originalRename = fs.renameSync.bind(fs)
    let attempts = 0
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(configPath)) {
        attempts += 1
        throw heldError()
      }
      originalRename(from, to)
    })

    await expect(service.setSkillEnabled(skillPath, false)).rejects.toThrow('EPERM: operation not permitted, rename')
    expect(attempts).toBe(5)
    expect(fs.readFileSync(configPath, 'utf8')).toBe('model = "gpt-test"\n')
    expect(temporaryNames(path.dirname(configPath))).toEqual([])
  })

  it('checks config.toml again before retrying a held write', async () => {
    const home = temporaryDirectory()
    const skillPath = path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    const alias = path.join(home, 'config-alias.toml')
    write(skillPath, '---\nname: Alpha\ndescription: Test\n---\n')
    write(configPath, 'model = "gpt-test"\n')
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })
    const originalRename = fs.renameSync.bind(fs)
    let linked = false
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (!linked && path.resolve(String(to)) === path.resolve(configPath)) {
        linked = true
        fs.linkSync(configPath, alias)
        throw heldError()
      }
      originalRename(from, to)
    })

    await expect(service.setSkillEnabled(skillPath, false)).rejects.toThrow('单链接普通文件')
    expect(linked).toBe(true)
    expect(fs.readFileSync(configPath, 'utf8')).toBe('model = "gpt-test"\n')
    expect(fs.lstatSync(configPath).nlink).toBe(2)
  })

  it('waits out a scanner briefly holding a Skill folder while moving it to the trash', async () => {
    const home = temporaryDirectory()
    const skillDirectory = path.join(home, '.agents', 'skills', 'alpha')
    const trash = path.join(home, 'app-trash')
    write(path.join(skillDirectory, 'SKILL.md'), '---\nname: Alpha\ndescription: Test\n---\n')
    const service = new CodexExtensionService({ homeDirectory: home, trashDirectory: trash, invoke: async () => '' })
    const originalRename = fs.renameSync.bind(fs)
    let held = 2
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (held > 0 && path.resolve(String(from)) === path.resolve(skillDirectory)) {
        held -= 1
        throw heldError()
      }
      originalRename(from, to)
    })

    const result = await service.uninstallSkill(path.join(skillDirectory, 'SKILL.md'))

    expect(held).toBe(0)
    expect(result.skills).toEqual([])
    expect(fs.existsSync(skillDirectory)).toBe(false)
    expect(fs.readFileSync(path.join(result.trashPath, 'SKILL.md'), 'utf8')).toContain('name: Alpha')
  })

  it('rejects relative traversal and symlink imports', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const source = path.join(sourceRoot, 'source-skill')
    write(path.join(source, 'SKILL.md'), '---\nname: Source\n---\n')
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    await expect(service.importSkill({ sourcePath: '..\\outside' })).rejects.toThrow('绝对路径')

    const linked = path.join(source, 'linked.md')
    try {
      fs.symlinkSync(path.join(source, 'SKILL.md'), linked, 'file')
      await expect(service.importSkill({ sourcePath: source })).rejects.toThrow('符号链接')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    }
  })

  it('rejects hard-linked resources without copying outside content', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const outsideRoot = temporaryDirectory()
    const source = path.join(sourceRoot, 'linked-skill')
    const outside = path.join(outsideRoot, 'outside-secret.txt')
    write(path.join(source, 'SKILL.md'), '---\nname: Linked\n---\n')
    write(outside, 'OUTSIDE-MARKER')
    fs.linkSync(outside, path.join(source, 'resource.txt'))
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    await expect(service.importSkill({ sourcePath: source })).rejects.toThrow('硬链接')
    expect(fs.existsSync(path.join(home, '.agents', 'skills', 'linked-skill'))).toBe(false)
  })

  it('copies nested skill resources into the managed directory', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const source = path.join(sourceRoot, 'nested-skill')
    write(path.join(source, 'SKILL.md'), '---\nname: Nested\n---\n')
    write(path.join(source, 'scripts', 'deep', 'run.txt'), 'resource-content')
    fs.mkdirSync(path.join(source, 'empty'))
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    await service.importSkill({ sourcePath: source })

    const target = path.join(home, '.agents', 'skills', 'nested-skill')
    expect(fs.readFileSync(path.join(target, 'scripts', 'deep', 'run.txt'), 'utf8')).toBe('resource-content')
    expect(fs.statSync(path.join(target, 'empty')).isDirectory()).toBe(true)
  })

  // O17: the copy must stay inside the tree the user approved. A folder that is
  // swapped for a link to somewhere else after the check is refused instead of
  // being followed, and nothing from outside reaches the skills folder.
  it('refuses a subfolder swapped for a link to an outside folder during the copy', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const outside = temporaryDirectory()
    const source = path.join(sourceRoot, 'swapped-skill')
    write(path.join(source, 'SKILL.md'), '---\nname: Swapped\n---\n')
    write(path.join(source, 'sub', 'notes.txt'), 'inside')
    write(path.join(outside, 'notes.txt'), 'OUTSIDE-MARKER')
    write(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET')
    const skillsRoot = path.join(home, '.agents', 'skills')
    const originalMkdir = fs.mkdirSync.bind(fs)
    let swapped = false
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((target: fs.PathLike, options?: fs.MakeDirectoryOptions | fs.Mode | null) => {
      const created = originalMkdir(target, options as fs.MakeDirectoryOptions)
      if (!swapped && path.basename(String(target)) === 'sub' && String(target).startsWith(skillsRoot)) {
        swapped = true
        fs.renameSync(path.join(source, 'sub'), path.join(sourceRoot, 'sub-away'))
        fs.symlinkSync(outside, path.join(source, 'sub'), process.platform === 'win32' ? 'junction' : 'dir')
      }
      return created
    }) as typeof fs.mkdirSync)
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    await expect(service.importSkill({ sourcePath: source })).rejects.toThrow('导入过程中文件夹内容发生变化')

    expect(swapped).toBe(true)
    expect(fs.existsSync(path.join(skillsRoot, 'swapped-skill'))).toBe(false)
    // Nothing half-copied is left in the skills folder, staging included.
    expect(fs.existsSync(skillsRoot) ? fs.readdirSync(skillsRoot) : []).toEqual([])
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('OUTSIDE-SECRET')
    expect(fs.readFileSync(path.join(sourceRoot, 'sub-away', 'notes.txt'), 'utf8')).toBe('inside')
  })

  it('refuses a skill folder swapped for a link to an outside folder during the copy', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const outside = temporaryDirectory()
    const source = path.join(sourceRoot, 'root-skill')
    write(path.join(source, 'SKILL.md'), '---\nname: Root\n---\n')
    write(path.join(outside, 'SKILL.md'), '---\nname: Root\n---\n')
    write(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET')
    const skillsRoot = path.join(home, '.agents', 'skills')
    const originalMkdir = fs.mkdirSync.bind(fs)
    let swapped = false
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((target: fs.PathLike, options?: fs.MakeDirectoryOptions | fs.Mode | null) => {
      const created = originalMkdir(target, options as fs.MakeDirectoryOptions)
      const name = path.basename(String(target))
      if (!swapped && path.dirname(String(target)) === skillsRoot && name !== 'skills') {
        swapped = true
        fs.renameSync(source, path.join(sourceRoot, 'root-away'))
        fs.symlinkSync(outside, source, process.platform === 'win32' ? 'junction' : 'dir')
      }
      return created
    }) as typeof fs.mkdirSync)
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    await expect(service.importSkill({ sourcePath: source })).rejects.toThrow('导入过程中文件夹内容发生变化')

    expect(swapped).toBe(true)
    expect(fs.existsSync(skillsRoot) ? fs.readdirSync(skillsRoot) : []).toEqual([])
    expect(fs.readFileSync(path.join(sourceRoot, 'root-away', 'SKILL.md'), 'utf8')).toContain('name: Root')
  })

  it('renames a folder name the skills folder cannot hold to letters, digits and hyphens', () => {
    expect(buildRenamedSkillDirectoryName('写作助手', 'writing-helper')).toBe('writing-helper')
    expect(buildRenamedSkillDirectoryName('my-skill (1)', undefined)).toBe('my-skill-1')
    expect(buildRenamedSkillDirectoryName('My Skill (1)', 'Alpha Skill')).toBe('alpha-skill')
    // A Chinese name in SKILL.md yields nothing, so the folder name is used instead.
    expect(buildRenamedSkillDirectoryName('Report 报告 (2)', '报告助手')).toBe('report-2')
    expect(buildRenamedSkillDirectoryName('ｍｙ　ｓｋｉｌｌ', undefined)).toBe('my-skill')
    expect(buildRenamedSkillDirectoryName('café notes', 42)).toBe('cafe-notes')
    expect(buildRenamedSkillDirectoryName('x'.repeat(80) + ' y', undefined)).toBe('x'.repeat(64))
    expect(buildRenamedSkillDirectoryName('a'.repeat(63) + ' b', undefined)).toBe('a'.repeat(63))
    // A device name is no folder on Windows, so it falls through to the next source.
    expect(buildRenamedSkillDirectoryName('con (copy)', 'CON')).toBe('con-copy')
    expect(buildRenamedSkillDirectoryName('写作助手', undefined)).toMatch(/^skill-[0-9a-f]{8}$/)
    expect(buildRenamedSkillDirectoryName('写作助手', undefined)).toBe(buildRenamedSkillDirectoryName('写作助手', ''))
    expect(buildRenamedSkillDirectoryName('写作助手', undefined)).not.toBe(buildRenamedSkillDirectoryName('翻译助手', undefined))
    // The same Chinese folder name as macOS may spell it (decomposed) lands in the same place.
    expect(buildRenamedSkillDirectoryName('ポーズ', undefined)).toBe(buildRenamedSkillDirectoryName('ポーズ'.normalize('NFD'), undefined))
  })

  it('imports a skill folder named in Chinese, with spaces or brackets, under a renamed folder', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const named = path.join(sourceRoot, '写作助手')
    const copied = path.join(sourceRoot, 'my-skill (1)')
    const unnamed = path.join(sourceRoot, '翻译助手')
    write(path.join(named, 'SKILL.md'), '---\nname: writing-helper\ndescription: 写作\n---\n')
    write(path.join(named, 'references', '范文.md'), '范文内容')
    write(path.join(copied, 'SKILL.md'), '---\ndescription: copy\n---\n')
    write(path.join(unnamed, 'SKILL.md'), '没有 frontmatter 的技能\n')
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })
    const skillsRoot = path.join(home, '.agents', 'skills')

    await service.importSkill({ sourcePath: named })
    await service.importSkill({ sourcePath: path.join(copied, 'SKILL.md') })
    const skills = await service.importSkill({ sourcePath: unnamed })

    expect(fs.readFileSync(path.join(skillsRoot, 'writing-helper', 'references', '范文.md'), 'utf8')).toBe('范文内容')
    expect(fs.existsSync(path.join(skillsRoot, 'my-skill-1', 'SKILL.md'))).toBe(true)
    const fallback = buildRenamedSkillDirectoryName('翻译助手', undefined)
    expect(fs.readFileSync(path.join(skillsRoot, fallback, 'SKILL.md'), 'utf8')).toBe('没有 frontmatter 的技能\n')
    expect(fs.readdirSync(skillsRoot).sort()).toEqual([fallback, 'my-skill-1', 'writing-helper'].sort())
    expect(skills.map((skill) => skill.name).sort()).toEqual([fallback, 'my-skill-1', 'writing-helper'].sort())
    // 源文件夹原样留着，没被改名。
    expect(fs.existsSync(path.join(named, 'SKILL.md'))).toBe(true)

    // 再导一次同一个文件夹照旧说已经有了，说的是列表上看得到的名字。
    await expect(service.importSkill({ sourcePath: named })).rejects.toThrow('Skill 已存在：writing-helper')
    await expect(service.importSkill({ sourcePath: unnamed })).rejects.toThrow(`Skill 已存在：${fallback}`)
  })

  it('still refuses a renamed skill that is already in the skills folder, keeping the one there', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const source = path.join(sourceRoot, 'my-skill (1)')
    const existing = path.join(home, '.agents', 'skills', 'my-skill', 'SKILL.md')
    write(path.join(source, 'SKILL.md'), '---\nname: my-skill\ndescription: downloaded again\n---\n')
    write(existing, '---\nname: my-skill\ndescription: mine\n---\n')
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    await expect(service.importSkill({ sourcePath: source })).rejects.toThrow('Skill 已存在：my-skill')
    expect(fs.readFileSync(existing, 'utf8')).toContain('mine')
    expect(fs.readdirSync(path.join(home, '.agents', 'skills'))).toEqual(['my-skill'])
  })

  // 0.2.25 复查第三轮第 3 条：临时文件夹删不掉（安全软件正扫着）时，客户该看到的还是原来那个原因；
  // 留下的那份不当技能列出来，开机清理时删掉。
  it('keeps the real reason when the staging folder cannot be removed, and does not list what was left', async () => {
    const home = temporaryDirectory()
    const source = path.join(temporaryDirectory(), 'my-skill')
    const skillsRoot = path.join(home, '.agents', 'skills')
    write(path.join(source, 'SKILL.md'), '---\nname: my-skill\ndescription: downloaded again\n---\n')
    write(path.join(skillsRoot, 'my-skill', 'SKILL.md'), '---\nname: my-skill\ndescription: mine\n---\n')
    const originalRm = fs.promises.rm.bind(fs.promises)
    let refused = 0
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (isSkillImportStagingName(path.basename(String(target)))) {
        refused += 1
        throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' })
      }
      await originalRm(target, options)
    })
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    await expect(service.importSkill({ sourcePath: source })).rejects.toThrow('Skill 已存在：my-skill')
    spy.mockRestore()

    expect(refused).toBe(1)
    const leftovers = fs.readdirSync(skillsRoot).filter(isSkillImportStagingName)
    expect(leftovers).toHaveLength(1)
    expect(fs.existsSync(path.join(skillsRoot, leftovers[0], 'SKILL.md'))).toBe(true)
    expect((await service.listSkills()).map((skill) => skill.path)).toEqual([path.resolve(skillsRoot, 'my-skill', 'SKILL.md')])

    expect(await service.discardSkillImportLeftovers()).toEqual({ removed: 1, remaining: 0 })
    expect(fs.readdirSync(skillsRoot)).toEqual(['my-skill'])
    expect(fs.readFileSync(path.join(skillsRoot, 'my-skill', 'SKILL.md'), 'utf8')).toContain('mine')
  })

  it('sweeps only the import folders it names itself, never through a link', async () => {
    const home = temporaryDirectory()
    const repository = temporaryDirectory()
    const outside = temporaryDirectory()
    const skillsRoot = path.join(home, '.agents', 'skills')
    const projectRoot = path.join(repository, '.agents', 'skills')
    const leftover = path.join(skillsRoot, '.xingmang-import-0b6f3c2e-4a1d-4c8e-9f00-123456789abc')
    const projectLeftover = path.join(projectRoot, '.xingmang-import-1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b')
    const linked = path.join(skillsRoot, '.xingmang-import-11111111-2222-4333-8444-555555555555')
    write(path.join(leftover, 'SKILL.md'), '---\nname: Copy\n---\n')
    write(path.join(projectLeftover, 'SKILL.md'), '---\nname: Copy\n---\n')
    write(path.join(skillsRoot, '.xingmang-import-notes', 'SKILL.md'), '---\nname: Notes\n---\n')
    write(path.join(skillsRoot, 'kept', 'SKILL.md'), '---\nname: Kept\n---\n')
    write(path.join(outside, 'keep.txt'), 'OUTSIDE')
    fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir')
    // An import of this process still owns this one.
    const live = createSkillImportStaging(skillsRoot)
    write(path.join(live.directory, 'SKILL.md'), '---\nname: Live\n---\n')
    const service = new CodexExtensionService({ homeDirectory: home, repositoryRoot: repository, invoke: async () => '' })

    expect(await service.discardSkillImportLeftovers()).toEqual({ removed: 2, remaining: 0 })

    expect(fs.existsSync(leftover)).toBe(false)
    expect(fs.existsSync(projectLeftover)).toBe(false)
    expect(fs.existsSync(path.join(skillsRoot, '.xingmang-import-notes', 'SKILL.md'))).toBe(true)
    expect(fs.existsSync(path.join(skillsRoot, 'kept', 'SKILL.md'))).toBe(true)
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('OUTSIDE')
    expect(fs.existsSync(path.join(live.directory, 'SKILL.md'))).toBe(true)
    await discardSkillImportStaging(live)
  })

  it('leaves alone the staging folder of an import still waiting on its config write', async () => {
    const home = temporaryDirectory()
    const source = path.join(temporaryDirectory(), 'slow-skill')
    const skillsRoot = path.join(home, '.agents', 'skills')
    write(path.join(source, 'SKILL.md'), '---\nname: Slow\n---\n')
    let openGate: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { openGate = resolve })
    const service = new CodexExtensionService({
      homeDirectory: home,
      invoke: async () => '',
      serializeConfigWrite: async (operation) => {
        await gate
        return operation()
      },
    })

    const importing = service.importSkill({ sourcePath: source })
    expect(fs.readdirSync(skillsRoot).filter(isSkillImportStagingName)).toHaveLength(1)
    expect(await service.discardSkillImportLeftovers()).toEqual({ removed: 0, remaining: 0 })
    openGate()

    expect((await importing).map((skill) => skill.name)).toEqual(['Slow'])
    expect(fs.readdirSync(skillsRoot)).toEqual(['slow-skill'])
  })

  it('imports user skills and moves uninstall targets into application trash', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const source = path.join(sourceRoot, 'portable-skill')
    const trash = path.join(home, 'app-trash')
    write(path.join(source, 'SKILL.md'), '---\nname: Portable\ndescription: Imported\n---\n')
    const service = new CodexExtensionService({
      homeDirectory: home,
      trashDirectory: trash,
      invoke: async () => '',
    })

    const imported = await service.importSkill({ sourcePath: source })
    const result = await service.uninstallSkill(imported[0].path)

    expect(result.skills).toEqual([])
    expect(fs.existsSync(path.join(result.trashPath, 'SKILL.md'))).toBe(true)
    expect(isPathInside(trash, result.trashPath)).toBe(true)
  })

  it('forgets a disabled Skill on uninstall, so importing it again starts enabled', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const source = path.join(sourceRoot, 'portable-skill')
    const other = path.join(home, '.agents', 'skills', 'other', 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    write(path.join(source, 'SKILL.md'), '---\nname: Portable\n---\n')
    write(other, '---\nname: Other\n---\n')
    const original = [
      '# 客户自己写的说明',
      'model = "gpt-test" # 默认型号',
      '',
      '[[skills.config]]',
      `path = ${JSON.stringify(other)}`,
      'enabled = false',
      '',
    ].join('\n')
    write(configPath, original)
    const service = new CodexExtensionService({ homeDirectory: home, trashDirectory: path.join(home, 'app-trash'), invoke: async () => '' })

    const imported = (await service.importSkill({ sourcePath: source })).find((skill) => skill.name === 'Portable')
    await service.setSkillEnabled(imported?.path ?? '', false)
    await service.uninstallSkill(imported?.path ?? '')

    expect(fs.readFileSync(configPath, 'utf8')).toBe(original)
    const again = await service.importSkill({ sourcePath: source })
    expect(again.find((skill) => skill.name === 'Portable')).toMatchObject({ enabled: true })
    expect(again.find((skill) => skill.name === 'Other')).toMatchObject({ enabled: false })
  })

  it('clears a record an older uninstall left behind before importing into the same place', async () => {
    const home = temporaryDirectory()
    const sourceRoot = temporaryDirectory()
    const source = path.join(sourceRoot, 'portable-skill')
    const target = path.join(home, '.agents', 'skills', 'portable-skill', 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    write(path.join(source, 'SKILL.md'), '---\nname: Portable\n---\n')
    write(configPath, [
      'model = "gpt-test"',
      '',
      '[[skills.config]]',
      `path = ${JSON.stringify(target)}`,
      'enabled = false',
      '',
    ].join('\n'))
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '' })

    expect(await service.importSkill({ sourcePath: source })).toEqual([
      expect.objectContaining({ name: 'Portable', enabled: true }),
    ])
    expect(fs.readFileSync(configPath, 'utf8')).toBe('model = "gpt-test"\n')
  })

  it('still uninstalls when the leftover record cannot be written away', async () => {
    const home = temporaryDirectory()
    const skillDirectory = path.join(home, '.agents', 'skills', 'alpha')
    const skillPath = path.join(skillDirectory, 'SKILL.md')
    const configPath = path.join(home, '.codex', 'config.toml')
    write(skillPath, '---\nname: Alpha\n---\n')
    write(configPath, 'model = "gpt-test"\n')
    const service = new CodexExtensionService({ homeDirectory: home, trashDirectory: path.join(home, 'app-trash'), invoke: async () => '' })
    await service.setSkillEnabled(skillPath, false)
    const disabled = fs.readFileSync(configPath, 'utf8')
    const originalRename = fs.renameSync.bind(fs)
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.resolve(String(to)) === path.resolve(configPath)) throw heldError()
      originalRename(from, to)
    })

    const result = await service.uninstallSkill(skillPath)

    expect(result.skills).toEqual([])
    expect(fs.existsSync(skillDirectory)).toBe(false)
    expect(fs.readFileSync(configPath, 'utf8')).toBe(disabled)
    expect(temporaryNames(path.dirname(configPath))).toEqual([])
  })
})

describe('Codex config.toml that no longer parses', () => {
  // 客户自己（或照教程）往 config.toml 里加过外接工具，令牌就挨着写坏的那一行：最常见的是
  // 英文引号打成了中文引号。解析器的原话会把这几行原样抄进来（第三十批 B）。
  const broken = [
    '[mcp_servers.github]',
    'command = "npx"',
    'env = { GITHUB_PERSONAL_ACCESS_TOKEN = "ghp_SECRET0123456789abcdefghij", MY_SERVICE_KEY = "plain-secret-value-42" }',
    'startup_timeout_sec = “30”',
    '',
  ].join('\n')
  const failureMessage = (work: Promise<unknown>) => work.then(
    () => 'resolved',
    (error: unknown) => error instanceof Error ? error.message : String(error),
  )

  it('names only the line when a Skill or MCP change reads it, never the lines around it', async () => {
    const home = temporaryDirectory()
    const skillPath = path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')
    write(skillPath, '---\nname: Alpha\ndescription: Test\n---\n')
    write(path.join(home, '.codex', 'config.toml'), broken)
    const invoke: CodexInvoker = async (argv) => argv[0] === 'plugin' ? pluginCatalog() : argv[1] === 'add' ? '' : mcpList([])
    const service = new CodexExtensionService({ homeDirectory: home, invoke })
    // 和保存配置那边同一句：只报行号，再指去「重置为初始状态」（第三十批 C）。
    const expected = 'Codex 的配置文件内容有误（第 4 行附近），星芒未改动该文件。请在首页 Codex 卡片的「…」中点击「配置…」，选择「当前账号」，展开最下方的「高级」并点击「重置为初始状态」：将先备份原文件（可在「设置 › 备份迁移」中找回），再重新生成。'

    expect(await failureMessage(service.listSkills())).toBe(expected)
    expect(await failureMessage(service.setSkillEnabled(skillPath, false))).toBe(expected)
    expect(await failureMessage(service.listMcpServers())).toBe(expected)
    expect(await failureMessage(service.addMcpServer({ type: 'stdio', name: 'demo', command: 'node', args: ['server.mjs'] }))).toBe(expected)
  })

  it('reports a read failure as itself rather than as a file that does not parse', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.codex', 'config.toml'), 'x'.repeat(2 * 1024 * 1024 + 1))
    const service = new CodexExtensionService({ homeDirectory: home, invoke: async () => '[]' })

    expect(await failureMessage(service.listSkills())).toBe('Codex config.toml超过 2048 KB 安全上限')
  })
})

describe('trusted Codex command resolution', () => {
  it.runIf(process.platform === 'darwin')('accepts a verified official standalone command before npm-only resolution', async () => {
    const home = temporaryDirectory()
    const visibleCommand = path.join(home, '.local', 'bin', 'codex')
    const releaseCommand = path.join(
      home,
      '.codex',
      'packages',
      'standalone',
      'releases',
      '0.146.0-aarch64-apple-darwin',
      'bin',
      'codex',
    )
    writeExecutable(releaseCommand, '#!/bin/sh\n')
    fs.mkdirSync(path.dirname(visibleCommand), { recursive: true })
    fs.symlinkSync(releaseCommand, visibleCommand)
    const privateCommand = path.join(home, 'private-cli', 'codex')
    writeExecutable(privateCommand, '#!/bin/sh\n')
    const verifyStandalone = vi.fn(async (executablePath: string) => {
      expect(executablePath).toBe(visibleCommand)
      return { executable: fs.realpathSync(privateCommand), argv: [] }
    })

    const command = await resolveCodexCommand(
      { HOME: home, PATH: path.dirname(visibleCommand) },
      undefined,
      undefined,
      'trusted-only',
      verifyStandalone,
    )

    expect(command).toEqual({ executable: fs.realpathSync(privateCommand), argv: [] })
    expect(verifyStandalone).toHaveBeenCalledOnce()
  })

  it.runIf(process.platform === 'win32' && process.arch === 'x64')('recognizes the official target-specific Windows package directory', async () => {
    const programFiles = temporaryDirectory()
    const root = path.join(programFiles, 'codex-package')
    write(path.join(root, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    const platformRoot = path.join(root, 'node_modules', '@openai', 'codex-win32-x64')
    write(path.join(platformRoot, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    const native = path.join(
      platformRoot,
      'vendor',
      'x86_64-pc-windows-msvc',
      'bin',
      'codex.exe',
    )
    write(native, 'test')
    const command = await resolveCodexCommand(
      process.env,
      root,
      {
        systemRoot: 'C:\\Windows',
        system32: 'C:\\Windows\\System32',
        programFiles,
        programFilesX86: null,
        programData: 'C:\\ProgramData',
      },
      'same-user',
    )

    expect(command).toEqual({ executable: fs.realpathSync(native), argv: [] })
  })

  it('falls back to node plus the verified npm bin script without using a shell shim', async () => {
    const root = temporaryDirectory()
    write(path.join(root, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    write(path.join(root, 'bin', 'codex.js'), '#!/usr/bin/env node\n')
    const command = await resolveCodexCommand(process.env, root)

    expect(path.basename(command.executable).toLowerCase()).toMatch(/^node(?:\.exe)?$/)
    expect(command.argv).toEqual([fs.realpathSync(path.join(root, 'bin', 'codex.js'))])
    expect(command.executable.toLowerCase()).not.toMatch(/\.(cmd|ps1|bat)$/)
  })

  it('discovers the verified Codex package beside a Hermes shim', async () => {
    const directory = temporaryDirectory()
    const prefix = path.join(directory, 'hermes')
    const packageRoot = path.join(prefix, 'node_modules', '@openai', 'codex')
    const codexExecutable = process.platform === 'win32' ? 'codex.cmd' : 'codex'
    const nodeExecutable = process.platform === 'win32' ? 'node.exe' : 'node'
    writeExecutable(path.join(prefix, codexExecutable), process.platform === 'win32'
      ? '@echo off\n'
      : '#!/bin/sh\n')
    writeExecutable(path.join(prefix, nodeExecutable), '')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@openai/codex',
      bin: { codex: 'bin/codex.js' },
    }))
    write(path.join(packageRoot, 'bin', 'codex.js'), '#!/usr/bin/env node\n')

    const command = await resolveCodexCommand({ PATH: prefix, HOME: directory })

    expect(command.executable).toBe(path.resolve(prefix, nodeExecutable))
    expect(command.argv).toEqual([fs.realpathSync(path.join(packageRoot, 'bin', 'codex.js'))])
  })

  it.runIf(process.platform === 'win32')('blocks a user-writable Codex npm script in the default extension invoker', async () => {
    const home = temporaryDirectory()
    const packageRoot = path.join(home, 'node_modules', '@openai', 'codex')
    const runtimeDirectory = path.dirname(process.execPath)
    write(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    write(path.join(packageRoot, 'bin', 'codex.js'), '#!/usr/bin/env node\n')
    const service = new CodexExtensionService({
      homeDirectory: home,
      codexPackageRoot: packageRoot,
      // 必须隔离真实环境：machinePaths 把 runtimeDirectory 伪装成 system32，
      // 而真机若装有系统级 Node.js，命令解析会优先选中 Program Files 下的
      // node.exe，其可信判定要用 machinePaths.system32 下的 PowerShell 查 ACL，
      // 在伪造路径下必然探测失败，测试就会因环境而非代码而失败。
      env: { PATH: runtimeDirectory, SystemRoot: path.dirname(runtimeDirectory) },
      machinePaths: {
        systemRoot: path.dirname(runtimeDirectory),
        system32: runtimeDirectory,
        programFiles: path.join(home, 'no-program-files'),
        programFilesX86: null,
        programData: path.join(home, 'no-program-data'),
      },
    })

    await expect(service.listPlugins()).rejects.toThrow(/Codex 扩展管理.*CLI 脚本或绝对路径参数位于用户可写目录/)
  })

  it.runIf(process.platform === 'win32')('reads Codex extensions through the user CLI in confirmed same-user mode', async () => {
    const home = temporaryDirectory()
    const packageRoot = path.join(home, 'node_modules', '@openai', 'codex')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    write(
      path.join(packageRoot, 'bin', 'codex.js'),
      'console.log(JSON.stringify({ installed: [], available: [], marketplaces: [] }))\n',
    )
    const service = new CodexExtensionService({
      homeDirectory: home,
      codexPackageRoot: packageRoot,
      env: process.env,
      windowsExecutionMode: 'same-user',
    })

    await expect(service.listPlugins()).resolves.toEqual({ plugins: [], marketplaces: [] })
  })
})

function isPathInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child))
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** A home moved to "another disk" with a junction left at the old place (「C 盘搬家」). */
function relocatedHome(): { home: string; movedHome: string } {
  const root = fs.realpathSync.native(temporaryDirectory())
  const home = path.join(root, 'Users', 'alice')
  const movedHome = path.join(root, 'D', 'alice')
  fs.mkdirSync(path.dirname(home), { recursive: true })
  fs.mkdirSync(movedHome, { recursive: true })
  // Junctions need no privilege on Windows; POSIX ignores the type argument.
  fs.symlinkSync(movedHome, home, 'junction')
  return { home, movedHome }
}

describe('Codex MCP on a relocated profile', () => {
  afterEach(() => setRelocatedFolderPolicy(null))

  it('reads and rewrites config.toml after the user folder was moved to another disk', async () => {
    const { home, movedHome } = relocatedHome()
    write(path.join(movedHome, '.codex', 'config.toml'), '[mcp_servers.local_server]\ncommand = "node"\n')
    write(path.join(movedHome, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: Alpha\ndescription: Test\n---\n')
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })
    const service = new CodexExtensionService({
      homeDirectory: home,
      invoke: async () => mcpList([stdioMcp('local_server')]),
    })

    await expect(service.listMcpServers()).resolves.toEqual([
      expect.objectContaining({ name: 'local_server', origin: 'user', editable: true }),
    ])
    const { skills } = await service.setSkillEnabled(path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), false)
    expect(skills[0].enabled).toBe(false)
    const parsed = TOML.parse(fs.readFileSync(path.join(movedHome, '.codex', 'config.toml'), 'utf8'))
    expect(asRecord(parsed.mcp_servers)?.local_server).toBeDefined()
  })

  it('keeps refusing the moved config while no policy accepts it', async () => {
    const { home, movedHome } = relocatedHome()
    write(path.join(movedHome, '.codex', 'config.toml'), '[mcp_servers.local_server]\ncommand = "node"\n')
    const service = new CodexExtensionService({
      homeDirectory: home,
      invoke: async () => mcpList([stdioMcp('local_server')]),
    })

    await expect(service.listMcpServers()).rejects.toThrow('不能经过符号链接')
  })
})

describe('Codex CLI commands and the installation queue', () => {
  function queuedService(invoke: CodexInvoker) {
    // 同 SystemService.enqueueExtensionCommand：分道的那条队列，每条命令一个不重复的 key。
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let sequence = 0
    const service = new CodexExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
      queueCliCommand: (run, signal) => queue.enqueue(extensionCommandQueueKey('codex', ++sequence), run, { signal }),
    })
    let releaseInstall!: () => void
    const install = queue.enqueue('cli:install:codex', () => new Promise<void>((resolve) => { releaseInstall = resolve }))
    return { queue, service, install, releaseInstall: () => releaseInstall() }
  }

  it('runs no codex command while the Codex CLI is being installed, and runs it right after', async () => {
    // C4-41：首页正在更新 Codex CLI 时，插件页的 `codex …` 等它装完再起。
    const calls: string[] = []
    const invoke: CodexInvoker = async (argv) => {
      calls.push(argv.join(' '))
      return argv[0] === 'plugin' ? pluginCatalog() : mcpList([httpMcp('remote_server')])
    }
    const { queue, service, install, releaseInstall } = queuedService(invoke)

    const listing = service.listMcpServers()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(calls).toEqual([])
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:codex'], pendingKeys: ['extension:codex:1'] })

    releaseInstall()
    await install
    await expect(listing).resolves.toEqual([expect.objectContaining({ name: 'remote_server' })])
    expect(calls[0]).toBe('mcp list --json')
    expect(queue.busy).toBe(false)
  })

  it('treats a login cancelled while it waits in the queue as cancelled, without ever starting codex mcp login', async () => {
    const calls: string[] = []
    const invoke: CodexInvoker = async (argv) => {
      calls.push(argv.join(' '))
      return argv[0] === 'plugin' ? pluginCatalog() : mcpList([httpMcp('remote_server')])
    }
    const { queue, service, install, releaseInstall } = queuedService(invoke)

    const login = service.loginMcpServer('remote_server')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(service.cancelMcpLogin('remote_server')).toBe(true)
    // 排着队时取消就出队，不用等前面装完；回的列表照样排在安装后面。
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:codex'], pendingKeys: ['extension:codex:2'] })
    expect(calls).toEqual([])
    expect(service.cancelMcpLogin('remote_server')).toBe(false)

    releaseInstall()
    await install
    await expect(login).resolves.toEqual([expect.objectContaining({ name: 'remote_server' })])
    expect(calls[0]).toBe('mcp list --json')
    expect(calls).not.toContain('mcp login remote_server')
  })

  it('acknowledges cancellation before a queued list confirms the browser already authorized the connection', async () => {
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let sequence = 0
    const calls: string[] = []
    const service = new CodexExtensionService({
      homeDirectory: temporaryDirectory(),
      queueCliCommand: (run, signal) => queue.enqueue(extensionCommandQueueKey('codex', ++sequence), run, { signal }),
      invoke: async (argv, options) => {
        calls.push(argv.join(' '))
        if (argv[1] === 'login') return new Promise<string>((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
        })
        return argv[0] === 'plugin' ? pluginCatalog() : mcpList([{ ...httpMcp('remote_server'), auth_status: 'o_auth' }])
      },
    })
    const login = service.loginMcpServer('remote_server')
    let releaseInstall!: () => void
    const install = queue.enqueue('cli:install:codex', () => new Promise<void>((resolve) => { releaseInstall = resolve }))
    expect(service.cancelMcpLogin('remote_server')).toBe(true)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:codex'], pendingKeys: ['extension:codex:2'] })
    expect(calls).toEqual(['mcp login remote_server'])
    releaseInstall()
    await install
    await expect(login).resolves.toEqual([expect.objectContaining({ name: 'remote_server', authStatus: 'o_auth' })])
    expect(calls[1]).toBe('mcp list --json')
  })
})
