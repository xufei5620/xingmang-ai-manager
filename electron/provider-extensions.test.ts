import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandRunnerError, type runCommand as productionRunCommand } from './command-runner'
import { codexPluginCatalogNetworkMessage } from './codex-plugin-catalog'
import { codexPluginCatalogBucketIndexUrl } from './codex-plugin-catalog-bucket'
import { activeProviderIds, providerIds } from './catalog'
import { gitLinuxInstallCommand } from './git-runtime'
import { extensionCommandQueueKey, InstallationQueue, resolveInstallationQueueClaims } from './installation-queue'
import type { ProviderId } from './catalog'
import {
  claudeMarketplaceGitMissingMessage,
  claudeMarketplaceManifestCandidates,
  claudeOfficialMarketplaceAddArgv,
  createProviderSourceUpdateInspector,
  detectMcpPackageSource,
  isClaudeBuiltinPluginId,
  isNetworkBoundExtensionMutation,
  normalizeGitHubRemoteUrl,
  packageCommandExecutionMode,
  parseGitRemoteHead,
  parseClaudeMarketplaceManifest,
  parseClaudeMarketplaceNames,
  parseClaudeMarketplaces,
  parseClaudeMcpHealth,
  parseGeminiMcpHealth,
  parseGeminiSkillList,
  parseProviderPluginList,
  providerCommandResolutionOrder,
  ProviderExtensionService,
  readClaudeSettingsMarketplaceNames,
  readLocalGitMetadata,
  resolveProviderCommand,
  selectProviderCommandOutput,
  type ProviderCliInvoker,
  type SourceUpdateInspector,
} from './provider-extensions'
import { setRelocatedFolderPolicy } from './relocated-folders'
import { isSkillImportStagingName } from './skill-import-snapshot'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-provider-extensions-'))
  temporaryDirectories.push(directory)
  return directory
}

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o700)
}

const registeredMarketplaceList = JSON.stringify([
  { name: 'claude-plugins-official', source: 'github', repo: 'anthropics/claude-plugins-official' },
])

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('MCP source recognition', () => {
  it('recognizes only explicit npm, PyPI and Git launch sources', () => {
    expect(detectMcpPackageSource('npx.cmd', ['-y', '@scope/server@1.2.3'])).toEqual({
      kind: 'npm', locator: '@scope/server', reference: '1.2.3',
    })
    expect(detectMcpPackageSource('uvx', ['--from', 'mcp-server-demo@2.0.0', 'demo'])).toEqual({
      kind: 'pypi', locator: 'mcp-server-demo', reference: '2.0.0',
    })
    expect(detectMcpPackageSource('npx', ['git+https://github.com/acme/server.git#abc'])).toEqual({
      kind: 'git', locator: 'https://github.com/acme/server.git', reference: 'abc',
    })
    expect(detectMcpPackageSource('node', ['C:\\tools\\server.js'])).toEqual({
      kind: 'source-unknown', locator: null, reference: null,
    })
    expect(detectMcpPackageSource('python', ['-m', 'some_module'])).toEqual({
      kind: 'source-unknown', locator: null, reference: null,
    })
  })

  it('does not read a plain service endpoint as a git repository', () => {
    // mcp-remote takes the endpoint as a positional argument. Reading it as a
    // git source made enrichUpdates report latestVersion: null, silently
    // skipping the npm version check for the package that actually runs.
    expect(detectMcpPackageSource('npx', ['-y', 'mcp-remote', 'https://example.com/mcp'])).toEqual({
      kind: 'npm', locator: 'mcp-remote', reference: null,
    })
    expect(detectMcpPackageSource('npx', ['-y', 'mcp-remote', 'http://127.0.0.1:8080/sse'])).toEqual({
      kind: 'npm', locator: 'mcp-remote', reference: null,
    })
  })

  it('still recognises every explicit git spelling', () => {
    // These name the transport outright, so they stay git with or without a
    // .git suffix; a bare http(s) URL only counts when it carries one.
    for (const entry of [
      'git+https://github.com/acme/server',
      'git@github.com:acme/server.git',
      'ssh://git@github.com/acme/server',
      'https://github.com/acme/server.git',
      'https://github.com/acme/server#v1.2.3',
    ]) {
      expect(detectMcpPackageSource('npx', [entry]).kind).toBe('git')
    }
  })
})

describe('provider source update network policy', () => {
  it('queries only exact official npm and PyPI JSON endpoints without redirects', async () => {
    const fetchImplementation = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      const body = href.includes('pypi.org')
        ? JSON.stringify({ info: { version: '2.0.0' } })
        : JSON.stringify({ version: '3.0.0' })
      const response = new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
      })
      Object.defineProperty(response, 'url', { value: href })
      expect(init).toMatchObject({ redirect: 'error' })
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      return response
    })
    const inspect = createProviderSourceUpdateInspector({}, 'same-user', { fetch: fetchImplementation })

    await expect(inspect({
      kind: 'npm', locator: '@scope/server', currentVersion: '1.0.0',
    })).resolves.toMatchObject({ latestVersion: '3.0.0' })
    await expect(inspect({
      kind: 'pypi', locator: 'mcp-server-demo', currentVersion: '1.0.0',
    })).resolves.toMatchObject({ latestVersion: '2.0.0' })

    expect(fetchImplementation.mock.calls.map(([url]) => String(url))).toEqual([
      'https://registry.npmjs.org/%40scope%2Fserver/latest',
      'https://pypi.org/pypi/mcp-server-demo/json',
    ])
  })

  it('rejects redirected and oversized registry responses', async () => {
    const redirectedFetch = vi.fn(async () => {
      const response = new Response('{"version":"9.9.9"}', { status: 200 })
      Object.defineProperty(response, 'url', { value: 'https://evil.example/package/latest' })
      return response
    }) as typeof globalThis.fetch
    const redirected = createProviderSourceUpdateInspector({}, 'same-user', { fetch: redirectedFetch })
    await expect(redirected({
      kind: 'npm', locator: 'sample', currentVersion: '1.0.0',
    })).rejects.toThrow('不受信任的重定向')

    const oversizedBody = JSON.stringify({ version: 'x'.repeat(512 * 1024) })
    const oversizedFetch = vi.fn(async (url: string | URL | Request) => {
      const response = new Response(oversizedBody, {
        status: 200,
        headers: { 'Content-Length': String(Buffer.byteLength(oversizedBody)) },
      })
      Object.defineProperty(response, 'url', { value: String(url) })
      return response
    }) as typeof globalThis.fetch
    const oversized = createProviderSourceUpdateInspector({}, 'same-user', { fetch: oversizedFetch })
    await expect(oversized({
      kind: 'pypi', locator: 'sample', currentVersion: '1.0.0',
    })).rejects.toThrow(/安全上限|大小/)
  })

  it('normalizes GitHub remotes and rejects other hosts or remote helpers', () => {
    expect(normalizeGitHubRemoteUrl('https://github.com/acme/server.git'))
      .toBe('https://github.com/acme/server.git')
    expect(normalizeGitHubRemoteUrl('git@github.com:acme/server.git'))
      .toBe('https://github.com/acme/server.git')
    expect(normalizeGitHubRemoteUrl('ssh://git@github.com/acme/server'))
      .toBe('https://github.com/acme/server.git')
    expect(() => normalizeGitHubRemoteUrl('https://github.com.evil.example/acme/server.git'))
      .toThrow('GitHub remote')
    expect(() => normalizeGitHubRemoteUrl('ext::powershell -Command calc'))
      .toThrow('GitHub HTTPS 或 SSH')
    expect(() => normalizeGitHubRemoteUrl('https://user:secret@github.com/acme/server.git'))
      .toThrow('不含凭据')
  })

  it('never runs the macOS git shim for an update check while the developer tools are missing', async () => {
    const repository = temporaryDirectory()
    write(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    const runCommandImplementation = vi.fn<typeof productionRunCommand>(async () => {
      throw new Error('must not run')
    })
    const inspect = createProviderSourceUpdateInspector({}, 'same-user', {
      platform: 'darwin',
      findExecutable: vi.fn(async () => '/usr/bin/git'),
      runCommand: runCommandImplementation,
      isCommandLineToolsShimBacked: async () => false,
    })

    await expect(inspect({
      kind: 'git',
      locator: repository,
      localPath: repository,
      currentVersion: null,
    })).rejects.toThrow('命令行开发者工具')
    expect(runCommandImplementation).not.toHaveBeenCalled()
  })

  it('explains a pending Xcode agreement when the update check cannot use the macOS git shim', async () => {
    const repository = temporaryDirectory()
    write(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    const runCommandImplementation = vi.fn<typeof productionRunCommand>(async () => {
      throw new Error('must not run')
    })
    const inspect = createProviderSourceUpdateInspector({}, 'same-user', {
      platform: 'darwin',
      findExecutable: vi.fn(async () => '/usr/bin/git'),
      runCommand: runCommandImplementation,
      inspectCommandLineToolsShim: async () => 'license-pending',
    })

    const failure = inspect({ kind: 'git', locator: repository, localPath: repository, currentVersion: null })
    await expect(failure).rejects.toThrow('点击「同意」')
    await expect(failure).rejects.not.toThrow('命令行开发者工具')
    expect(runCommandImplementation).not.toHaveBeenCalled()
  })

  it('disables Git redirects and accepts only a bounded HEAD hash result', async () => {
    const head = 'a'.repeat(40)
    const repository = temporaryDirectory()
    write(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    write(path.join(repository, '.git', 'refs', 'heads', 'main'), `${'b'.repeat(40)}\n`)
    write(path.join(repository, '.git', 'config'), [
      '[remote "origin"]',
      '  url = git@github.com:acme/server.git',
    ].join('\n'))
    const runCommandImplementation = vi.fn<typeof productionRunCommand>(async (spec) => ({
      executable: spec.executable,
      argv: [...spec.argv],
      exitCode: 0,
      signal: null,
      stdout: `${head}\tHEAD\n`,
      stderr: '',
      outputBytes: 0,
      durationMs: 1,
    }))
    const gitExecutable = process.platform === 'win32'
      ? 'C:\\Program Files\\Git\\bin\\git.exe'
      : '/usr/bin/git'
    const inspect = createProviderSourceUpdateInspector({}, 'trusted-only', {
      findExecutable: vi.fn(async () => gitExecutable),
      runCommand: runCommandImplementation,
    })

    await expect(inspect({
      kind: 'git',
      locator: repository,
      localPath: repository,
      currentVersion: null,
    })).resolves.toEqual({
      currentVersion: 'b'.repeat(40),
      latestVersion: head,
      locator: 'https://github.com/acme/server.git',
    })
    expect(runCommandImplementation).toHaveBeenCalledTimes(1)
    expect(runCommandImplementation.mock.calls[0][0].argv).toEqual([
      '-c', 'http.followRedirects=false',
      '-c', 'credential.helper=',
      '-c', 'core.askPass=',
      'ls-remote', 'https://github.com/acme/server.git', 'HEAD',
    ])
    expect(runCommandImplementation.mock.calls[0][1]).toMatchObject({
      trustedOnly: process.platform === 'win32',
      cwd: path.dirname(gitExecutable),
      env: {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CONFIG_COUNT: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
      },
    })
    expect(parseGitRemoteHead(`${head}\tHEAD\n`)).toBe(head)
    expect(() => parseGitRemoteHead('not-a-hash\tHEAD')).toThrow('无效的 HEAD')
  })

  it('reads detached and packed Git metadata without executing the local repository', () => {
    const detached = temporaryDirectory()
    write(path.join(detached, '.git', 'HEAD'), `${'c'.repeat(40)}\n`)
    write(path.join(detached, '.git', 'config'), '[remote "origin"]\nurl = https://github.com/acme/detached.git\n')
    expect(readLocalGitMetadata(detached)).toEqual({
      currentVersion: 'c'.repeat(40),
      locator: 'https://github.com/acme/detached.git',
    })

    const packed = temporaryDirectory()
    write(path.join(packed, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    write(path.join(packed, '.git', 'packed-refs'), `${'d'.repeat(40)} refs/heads/main\n`)
    write(path.join(packed, '.git', 'config'), '[remote "origin"]\nurl = git@github.com:acme/packed.git\n')
    expect(readLocalGitMetadata(packed).currentVersion).toBe('d'.repeat(40))
  })
})

describe('native plugin list parsing', () => {
  it('prefers npm CLI entries over colliding desktop executables on Windows', () => {
    expect(providerCommandResolutionOrder('codex', 'win32')).toEqual(['package', 'direct'])
    expect(providerCommandResolutionOrder('claude', 'win32')).toEqual(['package', 'direct'])
    expect(providerCommandResolutionOrder('gemini', 'win32')).toEqual(['package', 'direct'])
    expect(providerCommandResolutionOrder('grok', 'win32')).toEqual(['direct', 'package'])
    expect(providerCommandResolutionOrder('codex', 'linux')).toEqual(['direct', 'package'])
  })

  it('executes native package binaries directly and JavaScript entries through Node', () => {
    expect(packageCommandExecutionMode('C:\\npm\\claude.exe', 'win32')).toBe('native')
    expect(packageCommandExecutionMode('C:\\npm\\codex.js', 'win32')).toBe('node')
    expect(packageCommandExecutionMode('/opt/claude.exe', 'linux')).toBe('node')
  })

  it('resolves Gemini extensions through a Hermes-owned package', async () => {
    const directory = temporaryDirectory()
    const prefix = path.join(directory, 'hermes')
    const packageRoot = path.join(prefix, 'node_modules', '@google', 'gemini-cli')
    write(path.join(prefix, process.platform === 'win32' ? 'gemini.cmd' : 'gemini'), '#!/bin/sh\n')
    write(path.join(prefix, process.platform === 'win32' ? 'node.exe' : 'node'), '')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@google/gemini-cli',
      bin: { gemini: 'dist/index.js' },
    }))
    write(path.join(packageRoot, 'dist', 'index.js'), '#!/usr/bin/env node\n')

    const command = await resolveProviderCommand('gemini', { PATH: prefix, HOME: directory })

    expect(command.executable).toBe(path.resolve(
      prefix,
      process.platform === 'win32' ? 'node.exe' : 'node',
    ))
    expect(command.argv).toEqual([fs.realpathSync(path.join(packageRoot, 'dist', 'index.js'))])
  })

  it('compares installed and available versions without inventing a latest version', () => {
    const items = parseProviderPluginList('codex', JSON.stringify({
      installed: [{
        pluginId: 'alpha@curated', name: 'alpha', marketplaceName: 'curated',
        version: '1.0.0', installed: true, enabled: true,
      }, {
        pluginId: 'local@custom', name: 'local', marketplaceName: 'custom',
        version: '3.0.0', installed: true, enabled: true,
      }],
      available: [{
        pluginId: 'alpha@curated', name: 'alpha', marketplaceName: 'curated',
        version: '1.1.0', installed: false,
      }],
    }))

    expect(items.find((item) => item.id === 'alpha@curated')).toMatchObject({
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      update: { state: 'update-available' },
    })
    expect(items.find((item) => item.id === 'local@custom')).toMatchObject({
      currentVersion: '3.0.0',
      latestVersion: null,
      update: { state: 'unsupported' },
    })
  })

  it('accepts Claude/Grok status arrays and keeps null versions unsupported', () => {
    const items = parseProviderPluginList('claude', JSON.stringify([
      { status: 'installed', name: 'tools', marketplace: 'official', version: null },
      { status: 'available', name: 'tools', marketplace: 'official', version: null },
    ]))

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      installed: true,
      currentVersion: null,
      latestVersion: null,
      update: { state: 'unsupported' },
    })
  })

  it('merges Claude installed id/scope records with marketplace metadata', () => {
    const items = parseProviderPluginList('claude', JSON.stringify({
      installed: [{
        id: 'sample@official',
        version: '1.0.0',
        scope: 'project',
        enabled: false,
        installPath: 'C:\\plugins\\sample',
      }],
      available: [{
        pluginId: 'sample@official',
        name: 'sample',
        description: 'Marketplace description',
        marketplaceName: 'official',
        version: '1.2.0',
      }],
    }))

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'sample@official',
      name: 'sample',
      description: 'Marketplace description',
      installed: true,
      enabled: false,
      scope: 'project',
      currentVersion: '1.0.0',
      latestVersion: '1.2.0',
      source: { kind: 'native', locator: 'official' },
      update: { state: 'update-available' },
    })
  })

  it('uses the Gemini extension name as the operation id and preserves its active state and source', () => {
    const items = parseProviderPluginList('gemini', JSON.stringify([{
      id: '8a34b43c7b7acb0d187dbafe95199d4eb69eb6a5cb9187e479e24fa91ad815a8',
      name: 'sample-extension',
      version: '2.3.4',
      path: 'C:\\Users\\tester\\.gemini\\extensions\\sample-extension',
      installMetadata: {
        source: 'https://github.com/acme/sample-extension.git',
      },
      isActive: false,
    }]), '2026-07-25T12:00:00.000Z', 'workspace')

    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: 'sample-extension',
      name: 'sample-extension',
      installed: true,
      enabled: false,
      scope: 'workspace',
      currentVersion: '2.3.4',
      source: {
        kind: 'git',
        locator: 'https://github.com/acme/sample-extension.git',
      },
    })
  })

  it('uses stderr only when a provider command leaves stdout empty', () => {
    expect(selectProviderCommandOutput('', '[]\n')).toBe('[]\n')
    expect(selectProviderCommandOutput('[]\n', 'diagnostic')).toBe('[]\n')
  })
})

describe('Gemini native Skill list parsing', () => {
  it('keeps the CLI enabled state and infers the installation scope from Location', () => {
    const home = temporaryDirectory()
    const repository = path.join(home, 'workspace')
    const userSkill = path.join(home, '.gemini', 'skills', 'user-skill', 'SKILL.md')
    const workspaceSkill = path.join(repository, '.agents', 'skills', 'workspace-skill', 'SKILL.md')
    const builtinSkill = path.join(home, 'gemini-cli', 'bundle', 'builtin', 'builtin-skill', 'SKILL.md')
    const output = [
      'Discovered Agent Skills:',
      '',
      'User Skill [Disabled]',
      '  Description: User-installed skill',
      `  Location:    ${userSkill}`,
      '',
      'Workspace Skill [Enabled]',
      '  Description: Repository skill',
      `  Location:    ${workspaceSkill}`,
      '',
      'Builtin Skill [Enabled] [Built-in]',
      '  Description: Bundled by Gemini CLI',
      `  Location:    ${builtinSkill}`,
      '',
    ].join('\n')

    const items = parseGeminiSkillList(output, home, repository)

    expect(items.find((item) => item.name === 'User Skill')).toMatchObject({
      enabled: false,
      scope: 'user',
      operations: { uninstall: true, enable: true, disable: true },
    })
    expect(items.find((item) => item.name === 'Workspace Skill')).toMatchObject({
      enabled: true,
      scope: 'workspace',
      operations: { uninstall: true, enable: true, disable: true },
    })
    expect(items.find((item) => item.name === 'Builtin Skill')).toMatchObject({
      enabled: true,
      scope: 'builtin',
      source: { kind: 'native' },
      operations: { uninstall: false, enable: true, disable: true },
    })
  })

  it('disables item mutations when Gemini reports an unknown Skill location', () => {
    const home = temporaryDirectory()
    const outside = path.join(temporaryDirectory(), 'external', 'SKILL.md')
    const items = parseGeminiSkillList([
      'External Skill [Enabled]',
      '  Description: Unknown scope',
      `  Location:    ${outside}`,
      '',
    ].join('\n'), home, null)

    expect(items[0]).toMatchObject({
      scope: null,
      operations: { uninstall: false, enable: false, disable: false },
    })
  })
})

describe('ProviderExtensionService list facade', () => {
  it('uses codexEnv only for Codex and leaves all other provider roots under userHome', async () => {
    const userHome = temporaryDirectory()
    const codexHome = temporaryDirectory()
    const repository = temporaryDirectory()
    write(path.join(codexHome, 'skills', 'codex-user', 'SKILL.md'), '---\nname: Codex User\n---\n')
    write(path.join(userHome, '.agents', 'skills', 'agents-user', 'SKILL.md'), '---\nname: Agents User\n---\n')
    write(path.join(userHome, '.claude', 'skills', 'claude-user', 'SKILL.md'), '---\nname: Claude User\n---\n')
    write(path.join(userHome, '.grok', 'skills', 'grok-user', 'SKILL.md'), '---\nname: Grok User\n---\n')
    write(path.join(repository, '.codex', 'skills', 'codex-project', 'SKILL.md'), '---\nname: Codex Project\n---\n')
    write(path.join(repository, '.agents', 'skills', 'agents-project', 'SKILL.md'), '---\nname: Agents Project\n---\n')
    const baseEnv = { HOME: userHome, XINGMANG_ENV_SENTINEL: 'preserved' }
    const resolveCalls: Array<{ provider: ProviderId; env: NodeJS.ProcessEnv }> = []
    const runCalls: Array<{ provider: ProviderId; env: NodeJS.ProcessEnv }> = []
    const service = new ProviderExtensionService({
      homeDirectory: userHome,
      codexHome,
      repositoryRoot: repository,
      windowsExecutionMode: 'same-user',
      env: baseEnv,
      codexEnv: { ...baseEnv, CODEX_HOME: codexHome },
      resolveCommand: async (provider, env) => {
        resolveCalls.push({ provider, env })
        return { executable: `/trusted/${provider}`, argv: [] }
      },
      runCommand: async (command, options) => {
        runCalls.push({
          provider: path.basename(command.executable) as ProviderId,
          env: options?.env ?? {},
        })
        return {
          executable: command.executable,
          argv: [...command.argv],
          exitCode: 0,
          signal: null,
          stdout: '[]',
          stderr: '',
          outputBytes: 2,
          durationMs: 1,
        }
      },
      inspectSource: async (input) => ({
        currentVersion: input.currentVersion,
        latestVersion: input.currentVersion,
      }),
    })

    const snapshots = await Promise.all(activeProviderIds.map((provider) => service.list(provider)))

    for (const calls of [resolveCalls, runCalls]) {
      expect(calls.find((call) => call.provider === 'codex')?.env).toMatchObject({
        CODEX_HOME: codexHome,
        XINGMANG_ENV_SENTINEL: 'preserved',
      })
      expect(calls.filter((call) => call.provider !== 'codex').every((call) => (
        call.env.CODEX_HOME === undefined && call.env.XINGMANG_ENV_SENTINEL === 'preserved'
      ))).toBe(true)
    }
    const skillNames = (provider: ProviderId) => snapshots
      .find((snapshot) => snapshot.provider === provider)!.items
      .filter((item) => item.kind === 'skill')
      .map((item) => item.name)
    expect(skillNames('codex')).toEqual(expect.arrayContaining([
      'Codex User',
      'Agents User',
      'Codex Project',
      'Agents Project',
    ]))
    expect(skillNames('claude')).toContain('Claude User')
    expect(skillNames('grok')).toEqual(expect.arrayContaining(['Grok User', 'Agents User']))
  })

  it('lists Grok skills from ~/.agents/skills once per name, preferring the ~/.grok copy', async () => {
    const home = temporaryDirectory()
    const repository = temporaryDirectory()
    const grokImages = path.join(home, '.grok', 'skills', 'images', 'SKILL.md')
    const sharedImages = path.join(home, '.agents', 'skills', 'images', 'SKILL.md')
    const sharedOnly = path.join(home, '.agents', 'skills', 'shared-only', 'SKILL.md')
    const projectReview = path.join(repository, '.grok', 'skills', 'review', 'SKILL.md')
    write(grokImages, '---\nname: images\ndescription: Grok copy\n---\n')
    write(sharedImages, '---\nname: images\ndescription: Shared copy\n---\n')
    write(sharedOnly, '---\nname: shared-only\n---\n')
    write(projectReview, '---\nname: review\n---\n')
    write(path.join(home, '.agents', 'skills', 'review', 'SKILL.md'), '---\nname: review\n---\n')
    const service = new ProviderExtensionService({ homeDirectory: home, repositoryRoot: repository, invoke: async () => '[]' })

    const snapshot = await service.list('grok')

    const skills = snapshot.items.filter((item) => item.kind === 'skill')
    expect(skills.map((item) => item.id).sort()).toEqual([grokImages, sharedOnly, projectReview].map((file) => path.resolve(file)).sort())
    expect(skills.find((item) => item.name === 'images')).toMatchObject({ description: 'Grok copy', scope: 'user' })
    expect(skills.find((item) => item.name === 'shared-only')).toMatchObject({
      scope: 'user',
      operations: { install: false, uninstall: false, enable: false, disable: false },
    })
  })

  it('degrades an oversized local MCP config to a warning without disabling the whole list', async () => {
    const home = temporaryDirectory()
    const repository = temporaryDirectory()
    write(path.join(repository, '.mcp.json'), 'x'.repeat(2 * 1024 * 1024 + 1))
    write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { alive: { command: 'node' } } }))
    const service = new ProviderExtensionService({ homeDirectory: home, repositoryRoot: repository, invoke: async () => '[]' })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.mcp.list).toBe(true)
    expect(snapshot.warnings.some((warning) => warning.includes('2048 KB 安全上限'))).toBe(true)
    expect(snapshot.items.some((item) => item.kind === 'mcp' && item.name === 'alive')).toBe(true)
    // 加连接前查同名时，项目那层不能当成没有；全局那层读全了，照常。
    expect(snapshot.capabilities.mcp.unreadScopes).toEqual(['project'])
  })

  it('reads MCP config and scans Skills without synchronous filesystem calls', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { local: { command: 'node' } } }))
    write(path.join(home, '.claude', 'skills', 'first', 'SKILL.md'), '---\nname: First\n---\n')
    write(path.join(home, '.claude', 'skills', 'second', 'SKILL.md'), '---\nname: Second\n---\n')
    const service = new ProviderExtensionService({ homeDirectory: home, invoke: async () => '[]' })
    // On Windows the shared single-link check in bounded-file (path-identity.ts)
    // still stats each path component synchronously for the files actually read;
    // opening, listing and reading the files must be asynchronous everywhere.
    const methods = process.platform === 'win32'
      ? ['openSync', 'opendirSync', 'readFileSync'] as const
      : ['lstatSync', 'statSync', 'realpathSync', 'existsSync', 'openSync', 'opendirSync', 'readFileSync'] as const
    const syncCalls = methods.map((method) => vi.spyOn(fs, method))

    try {
      const snapshot = await service.list('claude')

      const touchedHome = syncCalls
        .flatMap((spy) => spy.mock.calls)
        .filter(([target]) => typeof target === 'string' && target.startsWith(home))
      expect(touchedHome).toEqual([])
      expect(snapshot.items.filter((item) => item.kind === 'skill').map((item) => item.name).sort()).toEqual(['First', 'Second'])
      expect(snapshot.items.some((item) => item.kind === 'mcp' && item.name === 'local')).toBe(true)
    } finally {
      for (const spy of syncCalls) spy.mockRestore()
    }
  })

  it('allows ~/.claude.json beyond 2MB up to the relaxed limit', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { big: { command: 'node' } },
      padding: 'x'.repeat(3 * 1024 * 1024),
    }))
    const service = new ProviderExtensionService({ homeDirectory: home, invoke: async () => '[]' })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.mcp.list).toBe(true)
    expect(snapshot.warnings.some((warning) => warning.includes('MCP'))).toBe(false)
    expect(snapshot.items.some((item) => item.kind === 'mcp' && item.name === 'big')).toBe(true)
    expect(snapshot.capabilities.mcp).toEqual({ list: true, reason: null })
  })

  it('reports malformed local MCP config instead of silently returning an empty list', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude.json'), '{not-json')
    const service = new ProviderExtensionService({ homeDirectory: home, invoke: async () => '[]' })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.mcp.list).toBe(true)
    expect(snapshot.warnings.some((warning) => warning.includes('MCP 配置读取失败'))).toBe(true)
    // ~/.claude.json 同时管全局和本机这个项目两层。
    expect(snapshot.capabilities.mcp.unreadScopes).toEqual(['user', 'local'])
  })

  it('skips Skill roots that are directory junctions', async () => {
    const home = temporaryDirectory()
    const outside = temporaryDirectory()
    write(path.join(outside, 'linked', 'SKILL.md'), '---\nname: Linked\n---\n')
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    fs.symlinkSync(outside, path.join(home, '.claude', 'skills'), 'junction')
    const service = new ProviderExtensionService({ homeDirectory: home, invoke: async () => '[]' })

    const snapshot = await service.list('claude')

    expect(snapshot.items.some((item) => item.kind === 'skill')).toBe(false)
  })

  it('checks up to four distinct sources at once and shares a failed lookup without delaying other items', async () => {
    const home = temporaryDirectory()
    const packages = ['bad', 'bad', 'bad', 'bad', 'one', 'two', 'three', 'four', 'five']
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: Object.fromEntries(packages.map((name, index) => [
        `server${index}`, { command: 'npx', args: ['-y', `@acme/${name}@1.0.0`] },
      ])),
    }))
    let active = 0
    let peak = 0
    const calls: string[] = []
    const service = new ProviderExtensionService({
      homeDirectory: home,
      invoke: async () => '[]',
      inspectSource: async (input) => {
        calls.push(input.locator)
        active += 1
        peak = Math.max(peak, active)
        await new Promise<void>((resolve) => setImmediate(resolve))
        active -= 1
        if (input.locator === '@acme/bad') throw new Error('offline')
        return { currentVersion: input.currentVersion, latestVersion: '2.0.0' }
      },
    })
    const snapshot = await service.list('claude')
    expect(peak).toBe(4)
    expect(calls.sort()).toEqual([...new Set(packages)].map((name) => `@acme/${name}`).sort())
    expect(snapshot.items.filter((item) => item.update.state === 'check-failed')).toHaveLength(4)
    expect(snapshot.items.filter((item) => item.update.state === 'update-available')).toHaveLength(5)
  })

  it('returns local MCP and Git skills without checking sources and keeps the default update checks', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { pinned: { command: 'npx', args: ['-y', '@acme/shared@1.0.0'] } },
    }))
    const skill = path.join(home, '.claude', 'skills', 'report')
    write(path.join(skill, 'SKILL.md'), '---\nname: report\ndescription: Weekly report\n---\n')
    fs.mkdirSync(path.join(skill, '.git'))
    const inspectSource = vi.fn<SourceUpdateInspector>().mockResolvedValue({ currentVersion: '1.0.0', latestVersion: '1.1.0' })
    const service = new ProviderExtensionService({
      homeDirectory: home, invoke: async () => '[]', findExecutable: async () => null, inspectSource,
    })

    const local = await service.list('claude', { checkUpdates: false })
    expect(inspectSource).not.toHaveBeenCalled()
    expect(local.items).toMatchObject([
      { kind: 'mcp', name: 'pinned', currentVersion: '1.0.0', latestVersion: null, update: { checkedAt: null } },
      { kind: 'skill', name: 'report', source: { kind: 'git' }, update: { checkedAt: null } },
    ])
    const full = await service.list('claude')
    expect(inspectSource).toHaveBeenCalledTimes(2)
    expect(full.items[0]).toMatchObject({ latestVersion: '1.1.0', update: { state: 'update-available' } })
  })

  it('can leave the reread to the caller after a mutation without changing the classic snapshot', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { pinned: { command: 'npx', args: ['-y', '@acme/shared@1.0.0'] } },
    }))
    const invoke = vi.fn<ProviderCliInvoker>().mockResolvedValue('[]')
    const inspectSource = vi.fn<SourceUpdateInspector>().mockResolvedValue({ currentVersion: '1.0.0', latestVersion: '1.1.0' })
    const service = new ProviderExtensionService({ homeDirectory: home, invoke, inspectSource, findExecutable: async () => null })
    const input = { provider: 'claude', kind: 'plugin', action: 'disable', id: 'mine@market', scope: 'user' } as const
    await service.applyMutation(input)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke.mock.calls[0][1]).toContain('disable')
    expect(inspectSource).not.toHaveBeenCalled()
    const full = await service.mutate(input)
    expect(inspectSource).toHaveBeenCalledOnce()
    expect(full.items[0].update.state).toBe('update-available')
  })

  it('deduplicates identical remote source checks within one snapshot', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        first: { command: 'npx', args: ['-y', '@acme/shared@1.0.0'] },
        second: { command: 'npx', args: ['-y', '@acme/shared@1.0.0'] },
      },
    }))
    const inspectSource: SourceUpdateInspector = vi.fn(async (input) => ({
      currentVersion: input.currentVersion,
      latestVersion: '1.1.0',
    }))
    const service = new ProviderExtensionService({
      homeDirectory: home,
      invoke: async () => '[]',
      inspectSource,
    })

    const snapshot = await service.list('claude')

    expect(snapshot.items.filter((item) => item.kind === 'mcp')).toHaveLength(2)
    expect(inspectSource).toHaveBeenCalledTimes(1)
  })

  it('merges configured MCP, filesystem skills and native plugin JSON with verified updates', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        pinned: { command: 'npx', args: ['-y', '@acme/mcp@1.0.0'] },
        floating: { command: 'npx', args: ['-y', '@acme/floating'] },
        local: { command: 'node', args: ['C:\\mcp\\server.js'] },
      },
    }))
    const skillDirectory = path.join(home, '.claude', 'skills', 'git-skill')
    write(path.join(skillDirectory, 'SKILL.md'), [
      '---',
      'name: Git Skill',
      'description: Managed from Git',
      '---',
      '',
    ].join('\n'))
    fs.mkdirSync(path.join(skillDirectory, '.git'))

    const market = path.join(home, '.claude', 'plugins', 'marketplaces', 'official')
    write(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({
      name: 'official',
      plugins: [
        { name: 'sample', version: '1.2.0', source: './plugins/sample' },
        { name: 'helper', description: 'Helps', version: '0.3.0', source: './plugins/helper' },
      ],
    }))
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      if (argv.join(' ') === 'plugin marketplace list --json') {
        return JSON.stringify([{ name: 'official', source: 'github', repo: 'acme/official', installLocation: market }])
      }
      expect(argv).toEqual(['plugin', 'list', '--json'])
      return JSON.stringify([
        { id: 'sample@official', scope: 'user', enabled: true, version: '1.0.0' },
      ])
    })
    const inspections: string[] = []
    const inspectSource: SourceUpdateInspector = vi.fn(async (input) => {
      inspections.push(`${input.kind}:${input.locator}`)
      if (input.kind === 'git') {
        return {
          currentVersion: 'aaaaaaaa',
          latestVersion: 'bbbbbbbb',
          locator: 'https://github.com/acme/skill.git',
        }
      }
      return { currentVersion: input.currentVersion, latestVersion: '1.1.0' }
    })
    const service = new ProviderExtensionService({
      homeDirectory: home,
      invoke,
      inspectSource,
      now: () => new Date('2026-07-24T08:00:00.000Z'),
    })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities).toEqual({
      mcp: { list: true, reason: null },
      // 没给回收站：Claude Code 的技能只能看，界面不出导入按钮。
      skill: { list: true, reason: null, install: false },
      plugin: { list: true, reason: null },
    })
    expect(snapshot.items.find((item) => item.id === 'pinned')).toMatchObject({
      source: { kind: 'npm', locator: '@acme/mcp', reference: '1.0.0' },
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      update: { state: 'update-available', checkedAt: '2026-07-24T08:00:00.000Z' },
    })
    expect(snapshot.items.find((item) => item.id === 'floating')).toMatchObject({
      source: { kind: 'npm', locator: '@acme/floating', reference: null },
      latestVersion: null,
      update: { state: 'unsupported', reason: 'MCP 来源未固定版本，无法确定当前实际版本' },
    })
    expect(snapshot.items.find((item) => item.id === 'local')).toMatchObject({
      source: { kind: 'source-unknown' },
      update: { state: 'source-unknown' },
    })
    expect(snapshot.items.find((item) => item.name === 'Git Skill')).toMatchObject({
      source: { kind: 'git', locator: 'https://github.com/acme/skill.git', reference: 'aaaaaaaa' },
      currentVersion: 'aaaaaaaa',
      latestVersion: 'bbbbbbbb',
      update: { state: 'update-available' },
    })
    // Like `plugin list --available` on 2.1.330, an installed plugin is not offered again from the catalog, so the
    // catalog's version is not taken as the latest one.
    expect(snapshot.items.find((item) => item.id === 'sample@official')).toMatchObject({
      installed: true, currentVersion: '1.0.0', latestVersion: null, update: { state: 'unsupported' },
    })
    expect(snapshot.items.find((item) => item.id === 'helper@official')).toMatchObject({
      installed: false, description: 'Helps', latestVersion: '0.3.0',
    })
    expect(inspections).toEqual([
      'npm:@acme/mcp',
      `git:${skillDirectory}`,
    ])
  })

  it('matches Claude project MCP configuration across Windows path spelling differences', async () => {
    const home = temporaryDirectory()
    const repository = path.join(home, 'workspace', 'project')
    const projectKey = process.platform === 'win32'
      ? repository.replaceAll('\\', '/').toUpperCase()
      : `${repository}${path.sep}`
    write(path.join(home, '.claude.json'), JSON.stringify({
      projects: {
        [projectKey]: {
          mcpServers: {
            projectScoped: { command: 'npx', args: ['-y', '@acme/project-mcp@1.0.0'] },
          },
        },
      },
    }))
    const service = new ProviderExtensionService({
      homeDirectory: home,
      repositoryRoot: repository,
      invoke: async () => '[]',
      inspectSource: async (input) => ({
        currentVersion: input.currentVersion,
        latestVersion: '1.0.0',
      }),
    })

    const snapshot = await service.list('claude')

    expect(snapshot.items.find((item) => item.id === 'projectScoped')).toMatchObject({
      kind: 'mcp',
      source: { kind: 'npm', locator: '@acme/project-mcp', reference: '1.0.0' },
    })
  })

  it('degrades failed categories independently and never reports a guessed latest version', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.grok', 'skills', 'local', 'SKILL.md'), '---\nname: Local\n---\n')
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      if (argv[0] === 'mcp') return 'not-json'
      throw new Error('plugin output unavailable')
    })
    const service = new ProviderExtensionService({ homeDirectory: home, invoke })

    const snapshot = await service.list('grok')

    expect(snapshot.capabilities.mcp.list).toBe(false)
    expect(snapshot.capabilities.plugin.list).toBe(false)
    expect(snapshot.capabilities.skill.list).toBe(true)
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        kind: 'skill',
        name: 'Local',
        latestVersion: null,
        update: expect.objectContaining({ state: 'unsupported' }),
      }),
    ])
    expect(snapshot.warnings).toHaveLength(2)
  })

  it('uses Gemini CLI as the authoritative Skill status source in the selected workspace', async () => {
    const home = temporaryDirectory()
    const repository = path.join(home, 'workspace')
    fs.mkdirSync(repository)
    const skillPath = path.join(repository, '.gemini', 'skills', 'sample', 'SKILL.md')
    const calls: Array<{ argv: readonly string[]; cwd?: string }> = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv, options) => {
      calls.push({ argv: [...argv], cwd: options?.cwd })
      if (argv[0] === 'skills') {
        return [
          'Discovered Agent Skills:',
          '',
          'Sample [Disabled]',
          '  Description: Native status',
          `  Location:    ${skillPath}`,
          '',
        ].join('\n')
      }
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: home, repositoryRoot: repository, invoke })

    const snapshot = await service.list('gemini')

    expect(calls).toEqual([
      { argv: ['skills', 'list', '--all'], cwd: repository },
      { argv: ['extensions', 'list', '--output-format', 'json'], cwd: repository },
    ])
    expect(snapshot.items.find((item) => item.kind === 'skill')).toMatchObject({
      name: 'Sample',
      enabled: false,
      scope: 'workspace',
    })
  })

  it('marks Gemini Skill listing unavailable when the native status command fails', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.gemini', 'skills', 'stale', 'SKILL.md'), '---\nname: Stale\n---\n')
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      if (argv[0] === 'skills') throw new Error('Gemini CLI failed')
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: home, invoke })

    const snapshot = await service.list('gemini')

    expect(snapshot.capabilities.skill.list).toBe(false)
    expect(snapshot.capabilities.skill.reason).toContain('Gemini CLI Skill 状态读取失败：Gemini CLI failed')
    expect(snapshot.items.some((item) => item.kind === 'skill')).toBe(false)
    expect(snapshot.warnings.some((warning) => warning.includes('Gemini CLI Skill 状态读取失败：Gemini CLI failed'))).toBe(true)
  })

  it('appends the last lines of the command output to a failed provider CLI listing', async () => {
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      if (argv[0] !== 'mcp') return '[]'
      throw new CommandRunnerError('命令执行失败（退出码 1）：codex', {
        code: 'EXIT_NON_ZERO',
        executable: 'codex',
        argv: ['mcp', 'list', '--json'],
        exitCode: 1,
        signal: null,
        stdout: '',
        stderr: 'Usage: codex mcp\n\nError: config.toml is not valid TOML\n',
        outputBytes: 64,
        maxOutputBytes: 1024,
        durationMs: 12,
      })
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    const snapshot = await service.list('codex')

    expect(snapshot.capabilities.mcp.reason).toBe(
      'MCP 列表读取失败：命令执行失败（退出码 1）：codex'
      + '（命令输出：Usage: codex mcp / Error: config.toml is not valid TOML）',
    )
    expect(snapshot.warnings).toContain(`Codex CLI ${snapshot.capabilities.mcp.reason}`)
  })

  it('includes the original provider CLI failure in plugin capability diagnostics', async () => {
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      if (argv[0] === 'plugin') throw new Error('registry lookup timed out')
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.plugin).toEqual({
      list: false,
      reason: 'Claude Code Plugin 列表读取失败：registry lookup timed out',
    })
    expect(snapshot.warnings).toContain('Claude Code Plugin 列表读取失败：registry lookup timed out')
  })

  it.runIf(process.platform === 'win32')('reports user-writable provider CLIs as unavailable instead of executing them', async () => {
    const home = temporaryDirectory()
    const prefix = path.join(home, 'npm')
    const packageRoot = path.join(prefix, 'node_modules', '@anthropic-ai', 'claude-code')
    write(path.join(prefix, 'claude.cmd'), '@echo off\n')
    write(path.join(prefix, 'node.exe'), '')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code',
      bin: { claude: 'cli.js' },
    }))
    write(path.join(packageRoot, 'cli.js'), '#!/usr/bin/env node\n')
    const service = new ProviderExtensionService({
      homeDirectory: home,
      env: {
        PATH: prefix,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
      },
    })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.plugin.list).toBe(false)
    expect(snapshot.capabilities.plugin.reason).toContain('Claude Code 扩展管理')
    expect(snapshot.capabilities.plugin.reason).toContain('运行时位于用户可写目录')
  })

  it.runIf(process.platform === 'win32')('reads provider extensions through a user CLI in confirmed same-user mode', async () => {
    const home = temporaryDirectory()
    const prefix = path.join(home, 'npm')
    const packageRoot = path.join(prefix, 'node_modules', '@openai', 'codex')
    write(path.join(prefix, 'codex.cmd'), '@echo off\n')
    write(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: '@openai/codex',
      bin: { codex: 'bin/codex.js' },
    }))
    write(path.join(packageRoot, 'bin', 'codex.js'), 'console.log("[]")\n')
    const service = new ProviderExtensionService({
      homeDirectory: home,
      env: {
        ...process.env,
        PATH: `${prefix}${path.delimiter}${process.env.PATH ?? ''}`,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
      },
      windowsExecutionMode: 'same-user',
    })

    const snapshot = await service.list('codex')

    expect(snapshot.capabilities.mcp.list).toBe(true)
    expect(snapshot.capabilities.plugin.list).toBe(true)
    expect(snapshot.warnings).toEqual([])
  })

  it.runIf(process.platform === 'win32')('does not fall back to a user npm shim for source update checks', async () => {
    const home = temporaryDirectory()
    const userBin = path.join(home, 'bin')
    write(path.join(userBin, 'npm.cmd'), '@echo off\n')
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        pinned: { command: 'npx', args: ['-y', '@acme/mcp@1.0.0'] },
      },
    }))
    const fetchImplementation = vi.fn(async (url: string | URL | Request) => {
      const body = JSON.stringify({ version: '1.1.0' })
      const response = new Response(body, { status: 200 })
      Object.defineProperty(response, 'url', { value: String(url) })
      return response
    }) as typeof globalThis.fetch
    const service = new ProviderExtensionService({
      homeDirectory: home,
      env: {
        PATH: userBin,
        USERPROFILE: home,
        APPDATA: path.join(home, 'AppData', 'Roaming'),
      },
      invoke: async () => '[]',
      sourceUpdateDependencies: { fetch: fetchImplementation },
    })

    const snapshot = await service.list('claude')
    const item = snapshot.items.find((entry) => entry.id === 'pinned')

    expect(item?.update).toMatchObject({
      state: 'update-available',
    })
    expect(item?.latestVersion).toBe('1.1.0')
    expect(fetchImplementation).toHaveBeenCalledWith(
      'https://registry.npmjs.org/%40acme%2Fmcp/latest',
      expect.objectContaining({ redirect: 'error' }),
    )
  })
})

describe('ProviderExtensionService native mutations', () => {
  it('uses inert argv and marks MCP environment values as sensitive', async () => {
    const calls: Array<{ provider: string; argv: readonly string[]; options: unknown }> = []
    const secret = 'secret; never-execute'
    const invoke: ProviderCliInvoker = vi.fn(async (provider, argv, options) => {
      calls.push({ provider, argv: [...argv], options })
      if (argv[0] === 'extensions') return '[]'
      return ''
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
    })

    await service.mutate({
      provider: 'gemini',
      kind: 'mcp',
      action: 'install',
      id: 'safe_server',
      scope: 'user',
      mcp: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@acme/server', '--flag=a&b'],
        env: { API_TOKEN: secret },
      },
    })

    expect(calls[0]).toMatchObject({
      provider: 'gemini',
      argv: [
        'mcp', 'add', '--scope', 'user', '--transport', 'stdio',
        '--env', `API_TOKEN=${secret}`,
        'safe_server', 'npx', '--', '-y', '@acme/server', '--flag=a&b',
      ],
      options: expect.objectContaining({
        timeoutMs: 120_000,
        maxOutputBytes: 2 * 1024 * 1024,
        sensitiveValues: [secret],
      }),
    })
  })

  it('passes request headers where each CLI reads them and marks their values as sensitive', async () => {
    const calls: Array<{ provider: string; argv: readonly string[]; sensitiveValues: readonly string[] }> = []
    const invoke: ProviderCliInvoker = vi.fn(async (provider, argv, options) => {
      calls.push({ provider, argv: [...argv], sensitiveValues: options?.sensitiveValues ?? [] })
      return argv.join(' ') === 'mcp list --json' ? '[]' : ''
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })
    const headers = { Authorization: 'Bearer sk-secret', 'X-Region': 'cn' }

    for (const provider of ['claude', 'grok'] as const) {
      await service.mutate({
        provider,
        kind: 'mcp',
        action: 'install',
        id: 'docs',
        scope: 'user',
        mcp: { type: 'http', url: 'https://example.com/mcp', headers },
      })
    }

    const adds = calls.filter((call) => call.argv[1] === 'add')
    // Claude Code 2.1.310 的 --header 一次能吃好几个值，要放在名字和地址后面；Grok 1.0.70 一个开关一个值、
    // 地址后面的会当成服务参数，所以放在前面。两家都在沙箱里实测写进了自己的配置。
    expect(adds.map((call) => [call.provider, call.argv])).toEqual([
      ['claude', ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'docs', 'https://example.com/mcp',
        '--header', 'Authorization: Bearer sk-secret', '--header', 'X-Region: cn']],
      ['grok', ['mcp', 'add', '--transport', 'http', '--scope', 'user',
        '--header', 'Authorization: Bearer sk-secret', '--header', 'X-Region: cn', 'docs', 'https://example.com/mcp']],
    ])
    for (const call of adds) expect(call.sensitiveValues).toEqual(['Bearer sk-secret', 'cn'])
  })

  it('refuses a header that could break out of its line or read as a flag, before running anything', async () => {
    const invoke: ProviderCliInvoker = vi.fn(async () => '')
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })
    const refused: Array<Record<string, string>> = [
      { Authorization: 'Bearer a\r\nX-Injected: 1' },
      { '-X': 'value' },
      { 'Bad Name': 'value' },
      { Authorization: '   ' },
    ]
    for (const headers of refused) {
      await expect(service.mutate({
        provider: 'claude',
        kind: 'mcp',
        action: 'install',
        id: 'docs',
        scope: 'user',
        mcp: { type: 'http', url: 'https://example.com/mcp', headers },
      })).rejects.toThrow('MCP 请求头格式错误')
    }
    // Codex 的请求头由 codex-extensions.ts 写 config.toml；已下线的 Gemini 没核过写法。都不在这里拼命令。
    for (const provider of ['codex', 'gemini'] as const) {
      await expect(service.mutate({
        provider,
        kind: 'mcp',
        action: 'install',
        id: 'docs',
        scope: 'user',
        mcp: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } },
      })).rejects.toThrow('不支持该原生操作')
    }
    expect(invoke).not.toHaveBeenCalled()
  })

  it('keeps option-looking MCP arguments behind the argv separator for every provider', async () => {
    const userArgs = ['--trust', '--scope', 'user', '--include-tools', 'shell']
    for (const provider of providerIds) {
      const calls: string[][] = []
      const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
        calls.push([...argv])
        if (argv[0] === 'extensions' || argv.join(' ') === 'mcp list --json') return '[]'
        return ''
      })
      const service = new ProviderExtensionService({
        homeDirectory: temporaryDirectory(),
        invoke,
      })

      await service.mutate({
        provider,
        kind: 'mcp',
        action: 'install',
        id: 'safe_server',
        scope: 'user',
        mcp: { type: 'stdio', command: 'npx', args: userArgs },
      })

      // Grok 加之前先列一遍查同名，看的是添加那一条。
      const argv = calls.find((call) => call[1] === 'add')!
      const separator = argv.indexOf('--')
      expect(separator).toBeGreaterThan(-1)
      const tail = argv.slice(separator + 1)
      expect(tail.slice(-userArgs.length)).toEqual(userArgs)
      // Gemini parses <name> <commandOrUrl> as positionals and only folds what
      // follows '--' back into the server arguments, so its separator sits one
      // token later than the other CLIs. Either way no user-supplied entry is
      // left in front of it.
      expect(tail.slice(0, -userArgs.length)).toEqual(provider === 'gemini' ? [] : ['npx'])
    }
  })

  // Windows 上 npm 装出来的 npx / npm / pnpm / yarn 是 .cmd 垫片，没有 npx.exe，所以
  // 「要不要替用户包一层 cmd /c」会被反复提起。答案是不包，四家 CLI 都在自己那一侧解析：
  // Claude Code 与 Gemini CLI 的 MCP stdio 传输走 cross-spawn（按 PATHEXT 解析后，非
  // .exe/.com 的结果一律自动转成 cmd.exe /d /s /c），Codex 的 rmcp-client 用 which crate
  // 解析成绝对路径，Grok 自己文档里写明了它解析后再 spawn。我们再包一层只会多一层引号
  // 转义，还让写进用户配置的命令跟四家官方写法对不上。逐条依据在 docs/CURATED-EXTENSIONS.md。
  it('writes the stdio command into every CLI configuration without a shell wrapper', async () => {
    for (const provider of providerIds) {
      const calls: string[][] = []
      const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
        calls.push([...argv])
        if (argv[0] === 'extensions' || argv.join(' ') === 'mcp list --json') return '[]'
        return ''
      })
      const service = new ProviderExtensionService({
        homeDirectory: temporaryDirectory(),
        invoke,
      })

      await service.mutate({
        provider,
        kind: 'mcp',
        action: 'install',
        id: 'safe_server',
        scope: 'user',
        mcp: { type: 'stdio', command: 'npx', args: ['-y', '@acme/server@1.2.3'] },
      })

      const argv = calls.find((call) => call[1] === 'add')!
      expect(argv.filter((entry) => entry === 'npx')).toHaveLength(1)
      for (const entry of argv) {
        expect(entry.toLowerCase()).not.toMatch(/^(?:cmd|cmd\.exe|powershell|powershell\.exe|\/c|\/k)$/)
      }
    }
  })

  it('uses native Gemini skill operations and rejects unsupported Codex updates', async () => {
    const repository = path.join(temporaryDirectory(), 'workspace')
    fs.mkdirSync(repository)
    const workspaceSkill = path.join(repository, '.gemini', 'skills', 'workspace-skill', 'SKILL.md')
    const calls: Array<{ argv: string[]; cwd?: string }> = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv, options) => {
      calls.push({ argv: [...argv], cwd: options?.cwd })
      if (argv[0] === 'extensions') return '[]'
      if (argv.join(' ') === 'skills list --all') {
        return ['workspace-skill [Enabled]', `  Location:    ${workspaceSkill}`, ''].join('\n')
      }
      return ''
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      repositoryRoot: repository,
      invoke,
    })

    await service.mutate({
      provider: 'gemini',
      kind: 'skill',
      action: 'install',
      source: 'https://github.com/acme/skill.git',
      scope: 'workspace',
    })
    await service.mutate({
      provider: 'gemini',
      kind: 'skill',
      action: 'disable',
      id: workspaceSkill,
      scope: 'workspace',
    })
    await expect(service.mutate({
      provider: 'codex',
      kind: 'plugin',
      action: 'update',
      id: 'sample@market',
    })).rejects.toThrow('不支持该原生操作')

    expect(calls[0]).toEqual({
      argv: [
        'skills', 'install', 'https://github.com/acme/skill.git',
        '--scope', 'workspace', '--consent',
      ],
      cwd: repository,
    })
    expect(calls.some((call) => (
      call.cwd === repository
      && call.argv.join(' ') === 'skills disable workspace-skill --scope workspace'
    ))).toBe(true)
  })

  it('uses the workspace scope when disabling a Gemini extension and reconciles the returned snapshot', async () => {
    const repository = path.join(temporaryDirectory(), 'workspace')
    fs.mkdirSync(repository)
    const calls: Array<{ argv: string[]; cwd?: string }> = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv, options) => {
      calls.push({ argv: [...argv], cwd: options?.cwd })
      if (argv[0] === 'extensions') return '[]'
      return ''
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      repositoryRoot: repository,
      invoke,
    })

    const snapshot = await service.mutate({
      provider: 'gemini',
      kind: 'plugin',
      action: 'disable',
      id: 'sample-extension',
      scope: 'workspace',
    })

    expect(calls[0]).toEqual({
      argv: ['extensions', 'disable', 'sample-extension', '--scope', 'workspace'],
      cwd: repository,
    })
    expect(calls).toContainEqual({
      argv: ['extensions', 'list', '--output-format', 'json'],
      cwd: repository,
    })
    expect(snapshot.provider).toBe('gemini')
  })

  it.each(['claude', 'grok'] as const)(
    'prefers the stable plugin id over a marketplace locator for %s installs',
    async (provider) => {
      const calls: string[][] = []
      const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
        calls.push([...argv])
        return argv[1] === 'marketplace' ? registeredMarketplaceList : '[]'
      })
      const service = new ProviderExtensionService({
        homeDirectory: temporaryDirectory(),
        invoke,
        // 市场已在册就不该碰 Git；返回 null 让「碰了」当场失败。
        findExecutable: async () => null,
      })

      const snapshot = await service.mutate({
        provider,
        kind: 'plugin',
        action: 'install',
        id: 'sample@official',
        source: 'official',
      })

      expect(calls).toContainEqual(['plugin', 'install', 'sample@official'])
      expect(snapshot.provider).toBe(provider)
    },
  )

  it.each([
    { provider: 'grok' as const, trust: true, expected: ['plugin', 'install', 'owner/repo', '--trust'] },
    { provider: 'grok' as const, trust: undefined, expected: ['plugin', 'install', 'owner/repo'] },
    { provider: 'grok' as const, trust: false, expected: ['plugin', 'install', 'owner/repo'] },
    // Only Grok has a --trust gate; other CLIs never get the flag even if a caller sends it.
    { provider: 'claude' as const, trust: true, expected: ['plugin', 'install', 'owner/repo'] },
  ])('builds the $provider plugin install argv for trust $trust', async ({ provider, trust, expected }) => {
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      return argv[1] === 'marketplace' ? registeredMarketplaceList : '[]'
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
      findExecutable: async () => null,
    })

    await service.mutate({
      provider,
      kind: 'plugin',
      action: 'install',
      source: 'owner/repo',
      ...(trust === undefined ? {} : { trust }),
    })

    expect(calls.filter((argv) => argv[1] === 'install')).toEqual([expected])
  })

  it('never adds --trust to Grok plugin operations other than install', async () => {
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    for (const action of ['uninstall', 'enable', 'disable', 'update'] as const) {
      await service.mutate({ provider: 'grok', kind: 'plugin', action, id: 'demo-plugin', trust: true })
    }

    expect(calls.filter((argv) => argv.includes('--trust'))).toEqual([])
  })

  it('never turns a Codex plugin switch into a CLI command, least of all plugin remove', async () => {
    // Codex has no plugin enable/disable command; the switch goes through plugins:toggle,
    // which edits config.toml. The shared mutation path only knows add and remove.
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    for (const action of ['enable', 'disable'] as const) {
      await expect(service.mutate({ provider: 'codex', kind: 'plugin', action, id: 'sample@market' }))
        .rejects.toThrow('不支持该原生操作')
    }

    expect(calls).toEqual([])
  })
})

describe('Claude Code official marketplace', () => {
  it('reads marketplace names from the CLI list and rejects an unsupported shape', () => {
    expect(parseClaudeMarketplaceNames(registeredMarketplaceList)).toEqual(['claude-plugins-official'])
    expect(parseClaudeMarketplaceNames('[]')).toEqual([])
    expect(parseClaudeMarketplaceNames(JSON.stringify({
      marketplaces: [{ name: 'claude-plugins-official' }, { name: '  ' }, 'ignored'],
    }))).toEqual(['claude-plugins-official'])
    expect(() => parseClaudeMarketplaceNames('not json')).toThrow('未返回有效 JSON')
    expect(() => parseClaudeMarketplaceNames('"text"')).toThrow('格式不受支持')
  })

  it('falls back to the marketplaces the CLI itself declared in user settings', () => {
    const home = temporaryDirectory()
    expect(readClaudeSettingsMarketplaceNames(home)).toEqual([])
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      extraKnownMarketplaces: { 'claude-plugins-official': { source: { source: 'github' } } },
    }))
    expect(readClaudeSettingsMarketplaceNames(home)).toEqual(['claude-plugins-official'])
    write(path.join(home, '.claude', 'settings.json'), '{ broken')
    expect(readClaudeSettingsMarketplaceNames(home)).toEqual([])
  })

  it('names a platform-appropriate way to install Git', () => {
    expect(claudeMarketplaceGitMissingMessage('win32')).toContain('「安装 Git」')
    expect(claudeMarketplaceGitMissingMessage('darwin')).toContain('「安装 Git」')
    // Linux 版拆分 ⑩：原来是「请用系统的包管理器装上 Git」，小白看不懂；Linux 只出 deb，改成照抄就能用的 apt 命令。
    expect(claudeMarketplaceGitMissingMessage('linux')).toContain(gitLinuxInstallCommand)
    expect(claudeMarketplaceGitMissingMessage('linux')).not.toContain('包管理器')
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      expect(claudeMarketplaceGitMissingMessage(platform)).toContain('Git')
    }
  })

  it('only marks network-bound mutations as needing the current route', () => {
    const base = { provider: 'claude', kind: 'plugin' } as const
    expect(isNetworkBoundExtensionMutation({ ...base, action: 'install' })).toBe(true)
    expect(isNetworkBoundExtensionMutation({ ...base, action: 'update' })).toBe(true)
    expect(isNetworkBoundExtensionMutation({ ...base, action: 'uninstall' })).toBe(false)
    expect(isNetworkBoundExtensionMutation({
      provider: 'claude', kind: 'mcp', action: 'install',
    })).toBe(false)
  })

  it('adds the official marketplace before the first plugin install', async () => {
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      // 加之前市场为空，加过之后才有；install 本身返回空清单。
      if (argv[1] === 'marketplace' && argv[2] === 'list') {
        return calls.some((entry) => entry[2] === 'add') ? registeredMarketplaceList : '[]'
      }
      return '[]'
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
      findExecutable: async () => '/usr/bin/git',
    })

    await service.mutate({
      provider: 'claude',
      kind: 'plugin',
      action: 'install',
      id: 'code-review@claude-plugins-official',
    })

    expect(calls[0]).toEqual(['plugin', 'marketplace', 'list', '--json'])
    expect(calls[1]).toEqual(claudeOfficialMarketplaceAddArgv())
    expect(calls[2]).toEqual(['plugin', 'install', 'code-review@claude-plugins-official'])
  })

  it('does not add the marketplace again once it is registered', async () => {
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      return argv[1] === 'marketplace' ? registeredMarketplaceList : '[]'
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
      findExecutable: async () => '/usr/bin/git',
    })

    await service.mutate({
      provider: 'claude',
      kind: 'plugin',
      action: 'install',
      id: 'code-review@claude-plugins-official',
    })

    expect(calls.filter((argv) => argv[2] === 'add')).toEqual([])
    expect(calls).toContainEqual(['plugin', 'install', 'code-review@claude-plugins-official'])
  })

  it('tells the customer to install Git instead of running a command that cannot work', async () => {
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      return '[]'
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
      findExecutable: async () => null,
    })

    await expect(service.mutate({
      provider: 'claude',
      kind: 'plugin',
      action: 'install',
      id: 'code-review@claude-plugins-official',
    })).rejects.toThrow(claudeMarketplaceGitMissingMessage())
    expect(calls.some((argv) => argv[2] === 'add' || argv[1] === 'install')).toBe(false)
  })

  it('trusts the CLI-declared marketplace when its list command fails', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      extraKnownMarketplaces: { 'claude-plugins-official': { source: { source: 'github' } } },
    }))
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      if (argv[1] === 'marketplace') throw new Error('unknown option --json')
      return '[]'
    })
    const service = new ProviderExtensionService({
      homeDirectory: home,
      invoke,
      findExecutable: async () => null,
    })

    await service.mutate({
      provider: 'claude',
      kind: 'plugin',
      action: 'install',
      id: 'code-review@claude-plugins-official',
    })

    expect(calls.some((argv) => argv[2] === 'add')).toBe(false)
    expect(calls).toContainEqual(['plugin', 'install', 'code-review@claude-plugins-official'])
  })

  it('reports the marketplace state on the Claude snapshot only', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async (_provider, argv) => (argv[1] === 'marketplace' ? '[]' : '[]'),
      findExecutable: async () => null,
    })

    const claude = await service.list('claude')
    expect(claude.marketplace).toEqual({
      name: 'claude-plugins-official',
      registered: false,
      reason: null,
    })
    expect((await service.list('grok')).marketplace).toBeUndefined()

    const registered = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async (_provider, argv) => (argv[1] === 'marketplace' ? registeredMarketplaceList : '[]'),
      findExecutable: async () => null,
    })
    expect((await registered.list('claude')).marketplace).toMatchObject({ registered: true })
  })

  it('hands the current route to the marketplace and install commands, and to nothing else', async () => {
    const runCalls: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> = []
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      windowsExecutionMode: 'same-user',
      env: { PATH: '/usr/bin' },
      resolveCommand: async () => ({ executable: '/trusted/claude', argv: [] }),
      runCommand: async (command, options) => {
        runCalls.push({ argv: [...command.argv], env: options?.env ?? {} })
        return {
          executable: command.executable,
          argv: [...command.argv],
          exitCode: 0,
          signal: null,
          stdout: '[]',
          stderr: '',
          outputBytes: 2,
          durationMs: 1,
        }
      },
      findExecutable: async () => '/usr/bin/git',
      resolveSubprocessProxyEnvironment: async () => ({ HTTPS_PROXY: 'http://127.0.0.1:7890' }),
      inspectSource: async (input) => ({
        currentVersion: input.currentVersion,
        latestVersion: input.currentVersion,
      }),
    })

    await service.mutate({
      provider: 'claude',
      kind: 'plugin',
      action: 'install',
      id: 'code-review@claude-plugins-official',
    })

    const proxied = runCalls.filter((call) => call.env.HTTPS_PROXY === 'http://127.0.0.1:7890')
    expect(proxied.map((call) => call.argv)).toEqual([
      claudeOfficialMarketplaceAddArgv(),
      ['plugin', 'install', 'code-review@claude-plugins-official'],
    ])
    // 读清单不出网，不该带上线路。
    expect(runCalls.find((call) => call.argv[2] === 'list')?.env.HTTPS_PROXY).toBeUndefined()
  })
})

describe('official marketplace as a standalone action', () => {
  it('adds the marketplace on request and returns the refreshed catalog', async () => {
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      calls.push([...argv])
      if (argv[1] === 'marketplace' && argv[2] === 'list') {
        return calls.some((entry) => entry[2] === 'add') ? registeredMarketplaceList : '[]'
      }
      return '[]'
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
      findExecutable: async () => '/usr/bin/git',
    })

    const snapshot = await service.ensureMarketplace('claude')

    expect(calls[1]).toEqual(claudeOfficialMarketplaceAddArgv())
    expect(snapshot.marketplace).toMatchObject({ registered: true })
  })

  it('refuses a provider that has no official marketplace', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async () => '[]',
      findExecutable: async () => '/usr/bin/git',
    })

    await expect(service.ensureMarketplace('grok')).rejects.toThrow('没有官方插件市场')
  })

  it('explains the macOS git shim instead of letting the marketplace add summon the system dialog', async () => {
    const calls: string[][] = []
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async (_provider, argv) => {
        calls.push([...argv])
        return '[]'
      },
      platform: 'darwin',
      findExecutable: async () => '/usr/bin/git',
      isCommandLineToolsShimBacked: async () => false,
    })

    const message = claudeMarketplaceGitMissingMessage('darwin', { commandLineToolsShim: true })
    expect(message).toContain('需先安装苹果的「命令行开发者工具」')
    expect(message).toContain('「安装 Git」')
    await expect(service.ensureMarketplace('claude')).rejects.toThrow(message)
    expect(calls.some((argv) => argv.includes('add'))).toBe(false)
  })

  it('says the Xcode agreement is pending instead of asking for developer tools that are already there', async () => {
    const calls: string[][] = []
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async (_provider, argv) => {
        calls.push([...argv])
        return '[]'
      },
      platform: 'darwin',
      findExecutable: async () => '/usr/bin/git',
      isCommandLineToolsShimBacked: async () => false,
      inspectCommandLineToolsShim: async () => 'license-pending',
    })

    const message = claudeMarketplaceGitMissingMessage('darwin', { commandLineToolsShim: true, xcodeLicensePending: true })
    expect(message).toContain('点击「同意」')
    expect(message).not.toMatch(/空壳|xcode-select|xcodebuild|sudo|许可协议/)
    await expect(service.ensureMarketplace('claude')).rejects.toThrow(message)
    expect(calls.some((argv) => argv.includes('add'))).toBe(false)
  })

  it('reports the missing Git rather than adding the marketplace', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async () => '[]',
      findExecutable: async () => null,
    })

    await expect(service.ensureMarketplace('claude'))
      .rejects.toThrow(claudeMarketplaceGitMissingMessage())
  })
})

describe('Codex official plugin catalog', () => {
  function seedCatalog(codexHome: string): void {
    write(path.join(codexHome, '.tmp', 'plugins', '.agents', 'plugins', 'marketplace.json'), '{"name":"openai-curated","plugins":[]}')
    write(path.join(codexHome, '.tmp', 'plugins', '.agents', 'plugins', 'api_marketplace.json'), '{"name":"openai-api-curated","plugins":[]}')
    write(path.join(codexHome, '.tmp', 'plugins.sha'), 'export-backup\n')
  }

  it('tells the page whether the catalog Codex reads is on disk', async () => {
    const home = temporaryDirectory()
    const service = new ProviderExtensionService({ homeDirectory: home, invoke: async () => '[]' })

    expect((await service.list('codex')).marketplace)
      .toEqual({ name: 'openai-api-curated', registered: false, reason: null })
    seedCatalog(path.join(home, '.codex'))
    expect((await service.list('codex')).marketplace).toMatchObject({ registered: true })
  })

  it('names official catalog plugins from their own manifest and leaves other marketplaces alone', async () => {
    const home = temporaryDirectory()
    const codexHome = path.join(home, '.codex')
    seedCatalog(codexHome)
    write(path.join(codexHome, '.tmp', 'plugins', 'plugins', 'game-studio', '.codex-plugin', 'plugin.json'), JSON.stringify({
      name: 'game-studio',
      interface: { displayName: 'Game Studio', shortDescription: 'Design and prototype browser games' },
    }))
    const listing = JSON.stringify({
      installed: [],
      available: [
        { pluginId: 'game-studio@openai-api-curated', name: 'game-studio', marketplaceName: 'openai-api-curated' },
        { pluginId: 'game-studio@team', name: 'game-studio', marketplaceName: 'team' },
      ],
    })
    const service = new ProviderExtensionService({
      homeDirectory: home,
      invoke: async (_provider, argv) => argv[0] === 'plugin' ? listing : '[]',
    })

    const plugins = (await service.list('codex')).items.filter((item) => item.kind === 'plugin')

    expect(plugins.find((item) => item.id === 'game-studio@openai-api-curated'))
      .toMatchObject({ name: 'Game Studio', description: 'Design and prototype browser games' })
    expect(plugins.find((item) => item.id === 'game-studio@team')).toMatchObject({ name: 'game-studio', description: '' })
  })

  it('downloads once for concurrent requests and always returns the acceleration lease', async () => {
    const fetchCalls: string[] = []
    const release = vi.fn(async () => undefined)
    const service = new ProviderExtensionService({
      homeDirectory: fs.realpathSync(temporaryDirectory()),
      invoke: async () => '[]',
      downloadFetch: async (input) => {
        fetchCalls.push(String(input))
        throw new TypeError('fetch failed')
      },
      acquireDownloadAcceleration: async () => ({ endpoint: null, accelerated: false, release }),
    })

    const results = await Promise.allSettled([service.ensureMarketplace('codex'), service.ensureMarketplace('codex')])

    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(fetchCalls).toHaveLength(1)
    expect(release).toHaveBeenCalledTimes(1)
    await expect(service.ensureMarketplace('codex')).rejects.toThrow(codexPluginCatalogNetworkMessage)
    expect(fetchCalls).toHaveLength(2)
  })

  it('asks the bucket first without a line and only borrows one for GitHub', async () => {
    const fetchCalls: string[] = []
    const events: string[] = []
    const service = new ProviderExtensionService({
      homeDirectory: fs.realpathSync(temporaryDirectory()),
      invoke: async () => '[]',
      downloadFetch: async (input) => {
        fetchCalls.push(String(input))
        events.push(`fetch:${String(input) === codexPluginCatalogBucketIndexUrl() ? 'bucket' : 'github'}`)
        if (String(input) === codexPluginCatalogBucketIndexUrl()) return new Response('<Error/>', { status: 404 })
        throw new TypeError('fetch failed')
      },
      acquireDownloadAcceleration: async () => {
        events.push('acquire')
        return { endpoint: null, accelerated: false, release: async () => { events.push('release') } }
      },
      codexCatalogBucket: { onFallback: (detail) => events.push(`fallback:${detail}`) },
    })

    await expect(service.ensureMarketplace('codex')).rejects.toThrow(codexPluginCatalogNetworkMessage)

    expect(fetchCalls[0]).toBe(codexPluginCatalogBucketIndexUrl())
    expect(events).toEqual(['fetch:bucket', expect.stringMatching(/^fallback:codex-plugin-catalog：.*HTTP 404/), 'acquire', 'fetch:github', 'release'])
  })

  it('does not touch the network when the catalog is already there', async () => {
    const home = temporaryDirectory()
    seedCatalog(path.join(home, '.codex'))
    const downloadFetch = vi.fn<typeof fetch>()
    const service = new ProviderExtensionService({ homeDirectory: home, invoke: async () => '[]', downloadFetch })

    await expect(service.ensureMarketplace('codex')).resolves.toMatchObject({ marketplace: { registered: true } })
    expect(downloadFetch).not.toHaveBeenCalled()
  })
})

/**
 * 两段样例都是 2026-09-22 在沙箱里跑真实 CLI 抄下来的：
 * Claude Code 2.1.278 的 `claude mcp list` 与 Gemini CLI 0.60.0 的 `gemini mcp list`。
 * 状态词按两家源码里的字面量逐条覆盖，不是照着文档猜的。
 */
const claudeMcpListOutput = [
  'Checking MCP server health…',
  '',
  'good: node -e setInterval(()=>{},1000) - ✓ Connected',
  'broken: uvx mcp-server-fetch - ✗ Failed to connect — MCP server "broken" connection timed out after 30000ms',
  'remote: https://api.githubcopilot.com/mcp/ (HTTP) - ! Needs authentication',
  'partial: npx -y demo - ! Connected · tools fetch failed — listTools failed',
  'waiting: npx -y pending - ⏸ Pending approval (run `claude` to approve)',
  'paused: npx -y paused - ⊘ Disabled for this project (re-enable via /mcp)',
  'empty: https://example.test - - Not configured',
].join('\n')

const geminiMcpListOutput = [
  'Configured MCP servers:',
  '',
  '✓ good: node -e setInterval(()=>{},1000) (stdio) - Connected',
  '✗ missing: definitely-not-a-real-binary  (stdio) - Disconnected',
  '⛔ walled: npx -y blocked  (stdio) - Blocked',
  '○ off: npx -y paused  (stdio) - Disabled',
  '… slow (from demo-extension): https://example.test (http) - Connecting',
].join('\n')

describe('MCP connection health', () => {
  it('reads every Claude Code status word and keeps the CLI issue text', () => {
    expect(parseClaudeMcpHealth(claudeMcpListOutput)).toEqual([
      { id: 'good', state: 'connected', detail: null },
      {
        id: 'broken',
        state: 'failed',
        detail: '启动失败：MCP server "broken" connection timed out after 30000ms',
      },
      { id: 'remote', state: 'failed', detail: '尚未登录该服务' },
      { id: 'partial', state: 'failed', detail: '已连接，但无法读取其提供的工具：listTools failed' },
      { id: 'waiting', state: 'unknown', detail: '该连接尚未在工具中确认，本次未检测' },
      { id: 'paused', state: 'unknown', detail: '该连接在当前目录下已停用，本次未检测' },
      { id: 'empty', state: 'failed', detail: '该连接未填写地址' },
    ])
  })

  it('does not mistake a dash inside the launch command for the status separator', () => {
    expect(parseClaudeMcpHealth('demo: npx -y pkg - extra - ✓ Connected')).toEqual([
      { id: 'demo', state: 'connected', detail: null },
    ])
  })

  it('reads every Gemini CLI status word and drops the extension suffix from the name', () => {
    expect(parseGeminiMcpHealth(geminiMcpListOutput)).toEqual([
      { id: 'good', state: 'connected', detail: null },
      { id: 'missing', state: 'failed', detail: '连不上' },
      { id: 'walled', state: 'failed', detail: '被当前工具的策略拦下了' },
      { id: 'off', state: 'unknown', detail: '这条连接已在工具里停用，本次没有检测' },
      { id: 'slow', state: 'unknown', detail: '还在连接中，稍后再检测一次' },
    ])
  })

  it('explains that an untrusted folder, not the user, disabled every Gemini connection', () => {
    const untrusted = [
      'Warning: MCP servers are configured but disabled because this folder is untrusted.',
      '',
      'Configured MCP servers:',
      '',
      '○ good: node demo (stdio) - Disabled',
    ].join('\n')
    expect(parseGeminiMcpHealth(untrusted)).toEqual([
      {
        id: 'good',
        state: 'unknown',
        detail: '当前工具把这个目录当作不受信任的目录，连接被一并停用，本次没有检测',
      },
    ])
  })

  it('reports Codex and Grok as unchecked instead of guessing from their configuration', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async () => {
        throw new Error('未检测的工具不该调用 CLI')
      },
    })
    for (const provider of ['codex', 'grok'] as const) {
      const report = await service.checkMcpHealth(provider)
      expect(report).toMatchObject({ provider, supported: false, entries: [] })
      expect(report.reason).toContain('未提供连接状态')
    }
  })

  it('asks the CLI itself and gives it a budget longer than its own per-server wait', async () => {
    const calls: Array<{ argv: string[]; timeoutMs: number | undefined }> = []
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async (_provider, argv, options) => {
        calls.push({ argv: [...argv], timeoutMs: options?.timeoutMs })
        return claudeMcpListOutput
      },
    })
    const report = await service.checkMcpHealth('claude')
    expect(calls).toEqual([{ argv: ['mcp', 'list'], timeoutMs: 120_000 }])
    expect(report.supported).toBe(true)
    expect(report.reason).toBeNull()
    expect(report.entries[0]).toEqual({ id: 'good', state: 'connected', detail: null })
  })

  it('turns a failed probe into one explained reason instead of calling every connection broken', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async () => {
        throw new Error('命令执行超时')
      },
    })
    const report = await service.checkMcpHealth('gemini')
    expect(report.entries).toEqual([])
    expect(report.supported).toBe(true)
    expect(report.reason).toContain('命令执行超时')
  })
})

describe('extension runtime availability', () => {
  it('reports Python and uv separately so a uvx connection is not blamed on a missing Python', async () => {
    const home = temporaryDirectory()
    const asked: string[] = []
    const service = new ProviderExtensionService({
      homeDirectory: home,
      invoke: async () => '[]',
      findExecutable: async (command) => {
        asked.push(command)
        return command === 'uvx' ? '/usr/bin/uvx' : null
      },
    })
    const snapshot = await service.list('claude')
    expect(snapshot.runtimes).toEqual({ python: false, uv: true })
    expect(asked).toEqual(expect.arrayContaining(['python3', 'python', 'py', 'uvx', 'uv']))
  })

  it('counts any Python spelling as installed', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async () => '[]',
      findExecutable: async (command) => (command === 'py' ? 'C:/Windows/py.exe' : null),
    })
    expect((await service.list('claude')).runtimes).toEqual({ python: true, uv: false })
  })

  it('does not count the macOS python3 shim as Python while the developer tools are missing', async () => {
    const probed: string[] = []
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async () => '[]',
      platform: 'darwin',
      findExecutable: async (command) => (command === 'python3' ? '/usr/bin/python3' : null),
      isCommandLineToolsShimBacked: async (shim) => {
        probed.push(shim)
        return false
      },
    })
    expect((await service.list('claude')).runtimes).toEqual({ python: false, uv: false })
    expect(probed).toEqual(['/usr/bin/python3'])
  })

  it('counts the macOS python3 shim once the developer tools behind it exist', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke: async () => '[]',
      platform: 'darwin',
      findExecutable: async (command) => (command === 'python3' ? '/usr/bin/python3' : null),
      isCommandLineToolsShimBacked: async () => true,
    })
    expect((await service.list('claude')).runtimes).toEqual({ python: true, uv: false })
  })
})

describe('local Git metadata on a relocated profile', () => {
  afterEach(() => setRelocatedFolderPolicy(null))

  function relocatedSkill(): { home: string; skill: string } {
    const root = fs.realpathSync.native(temporaryDirectory())
    const home = path.join(root, 'Users', 'alice')
    const movedHome = path.join(root, 'D', 'alice')
    fs.mkdirSync(path.dirname(home), { recursive: true })
    const movedSkill = path.join(movedHome, '.claude', 'skills', 'demo')
    write(path.join(movedSkill, '.git', 'HEAD'), `${'e'.repeat(40)}\n`)
    write(path.join(movedSkill, '.git', 'config'), '[remote "origin"]\nurl = https://github.com/acme/demo.git\n')
    // Junctions need no privilege on Windows; POSIX ignores the type argument.
    fs.symlinkSync(movedHome, home, 'junction')
    return { home, skill: path.join(home, '.claude', 'skills', 'demo') }
  }

  it('reads a Git-installed skill after the user folder was moved to another disk', () => {
    const { home, skill } = relocatedSkill()
    setRelocatedFolderPolicy({ homeDirectories: [home], acceptsTarget: () => true })

    expect(readLocalGitMetadata(skill)).toEqual({
      currentVersion: 'e'.repeat(40),
      locator: 'https://github.com/acme/demo.git',
    })
  })

  it('keeps refusing the moved Git directory while no policy accepts it', () => {
    const { skill } = relocatedSkill()

    expect(() => readLocalGitMetadata(skill)).toThrow('不能经过符号链接或目录联接')
  })
})

describe('ProviderExtensionService scope-preserving mutations', () => {
  function recordingInvoke(responses: (argv: readonly string[]) => string | undefined) {
    const calls: Array<{ provider: ProviderId; argv: string[]; cwd?: string }> = []
    const invoke: ProviderCliInvoker = vi.fn(async (provider, argv, options) => {
      calls.push({ provider, argv: [...argv], cwd: options?.cwd })
      return responses(argv) ?? ''
    })
    return { calls, invoke }
  }

  it('maps listed Gemini skill paths back to the skill name and the scope it lives in', async () => {
    const home = temporaryDirectory()
    const repository = path.join(temporaryDirectory(), 'workspace')
    fs.mkdirSync(repository)
    const userSkill = path.join(home, '.gemini', 'skills', 'demo', 'SKILL.md')
    const workspaceSkill = path.join(repository, '.gemini', 'skills', 'demo', 'SKILL.md')
    const listing = [
      'Discovered Agent Skills:',
      '',
      'demo [Enabled]',
      '  Description: user copy',
      `  Location:    ${userSkill}`,
      '',
      'demo [Disabled]',
      '  Description: workspace copy',
      `  Location:    ${workspaceSkill}`,
      '',
    ].join('\n')
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'skills list --all') return listing
      if (argv[0] === 'extensions') return '[]'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: home, repositoryRoot: repository, invoke })

    const snapshot = await service.list('gemini')
    const skills = snapshot.items.filter((item) => item.kind === 'skill')
    const user = skills.find((item) => item.id === path.resolve(userSkill))!
    const workspace = skills.find((item) => item.id === path.resolve(workspaceSkill))!
    expect(user.scope).toBe('user')
    expect(workspace.scope).toBe('workspace')

    const mutations: Array<{ id: string; action: 'enable' | 'disable' | 'uninstall' }> = [
      { id: user.id, action: 'disable' },
      { id: workspace.id, action: 'disable' },
      { id: workspace.id, action: 'enable' },
      { id: user.id, action: 'uninstall' },
      { id: workspace.id, action: 'uninstall' },
    ]
    for (const mutation of mutations) {
      calls.length = 0
      const item = mutation.id === user.id ? user : workspace
      await service.mutate({ provider: 'gemini', kind: 'skill', action: mutation.action, id: item.id })
      const mutating = calls.filter((call) => call.argv[0] === 'skills' && call.argv[1] === mutation.action)
      expect(mutating).toHaveLength(1)
      expect(mutating[0].argv[2]).toBe('demo')
      expect(mutating[0].cwd).toBe(repository)
      if (mutation.action === 'enable') expect(mutating[0].argv).toEqual(['skills', 'enable', 'demo'])
      else expect(mutating[0].argv).toEqual(['skills', mutation.action, 'demo', '--scope', item.scope])
    }
  })

  it('refuses to change a project copy that was listed in another project', async () => {
    const [projectA, projectB] = ['project-a', 'project-b'].map((name) => path.join(temporaryDirectory(), name))
    fs.mkdirSync(projectA)
    const { calls, invoke } = recordingInvoke(() => undefined)
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: projectA, invoke })
    const removal = { provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'orders', scope: 'project', expectedRepositoryRoot: projectA } as const
    service.setRepositoryRoot(projectB)
    await expect(service.mutate(removal)).rejects.toThrow('工作文件夹已更换')
    service.setRepositoryRoot(null)
    await expect(service.mutate(removal)).rejects.toThrow('工作文件夹已更换')
    expect(calls).toEqual([])
    service.setRepositoryRoot(projectA)
    await service.mutate(removal)
    expect(calls[0]).toMatchObject({ argv: ['mcp', 'remove', '--scope', 'project', 'orders'], cwd: path.resolve(projectA) })
    expect(service.getRepositoryRoot()).toBe(path.resolve(projectA))
  })

  it('lists one project from start to end when the folder changes in the middle', async () => {
    const [projectA, projectB] = ['project-a', 'project-b'].map((name) => path.join(temporaryDirectory(), name))
    for (const [project, name] of [[projectA, 'from-a'], [projectB, 'from-b']]) {
      const directory = path.join(project, '.grok', 'skills', name)
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\n`)
    }
    let service!: ProviderExtensionService
    const { invoke } = recordingInvoke(() => {
      service.setRepositoryRoot(projectB)
      return '[]'
    })
    service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: projectA, invoke })
    const { items } = await service.list('grok')
    expect(items.filter(({ kind }) => kind === 'skill').map(({ name }) => name)).toEqual(['from-a'])
  })

  it('keeps a Gemini skill operation inside the project it started in when the folder changes mid-flight', async () => {
    const home = temporaryDirectory()
    const projectA = path.join(temporaryDirectory(), 'project-a')
    const projectB = path.join(temporaryDirectory(), 'project-b')
    fs.mkdirSync(projectA)
    const workspaceSkill = path.join(projectA, '.gemini', 'skills', 'demo', 'SKILL.md')
    const listing = [
      'demo [Enabled]',
      `  Location:    ${workspaceSkill}`,
      '',
    ].join('\n')
    let service!: ProviderExtensionService
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'skills list --all') {
        // The user picks another project while the listing is still in flight.
        service.setRepositoryRoot(projectB)
        return listing
      }
      return undefined
    })
    service = new ProviderExtensionService({ homeDirectory: home, repositoryRoot: projectA, invoke })

    await service.mutate({
      provider: 'gemini',
      kind: 'skill',
      action: 'uninstall',
      id: path.resolve(workspaceSkill),
      scope: 'workspace',
    })
    const uninstall = calls.find((call) => call.argv[1] === 'uninstall')!
    expect(uninstall.argv).toEqual(['skills', 'uninstall', 'demo', '--scope', 'workspace'])
    expect(uninstall.cwd).toBe(path.resolve(projectA))
  })

  it('refuses to uninstall a Gemini skill whose location it cannot place instead of defaulting to user', async () => {
    const stray = path.join(temporaryDirectory(), 'elsewhere', 'demo', 'SKILL.md')
    const listing = ['demo [Enabled]', `  Location:    ${stray}`, ''].join('\n')
    const { calls, invoke } = recordingInvoke((argv) => (argv.join(' ') === 'skills list --all' ? listing : undefined))
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    await expect(service.mutate({ provider: 'gemini', kind: 'skill', action: 'uninstall', id: path.resolve(stray) }))
      .rejects.toThrow('无法确定该技能的安装位置')
    expect(calls.some((call) => call.argv[1] === 'uninstall')).toBe(false)
  })

  it('passes the credentials of a private Git source to the runner as sensitive values', async () => {
    const sensitive: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, _argv, options) => {
      sensitive.push([...(options?.sensitiveValues ?? [])])
      return ''
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })
    const token = 'fake-private-token-%2Fvalue'

    await service.mutate({
      provider: 'gemini',
      kind: 'plugin',
      action: 'install',
      source: `git+https://fake-user:${token}@git.example.invalid/acme/demo.git`,
    })
    const install = sensitive.find((values) => values.length > 0)!
    expect(install).toEqual(expect.arrayContaining(['fake-user', token, 'fake-private-token-/value']))
  })

  it('refuses a Gemini skill the CLI no longer lists instead of passing the path through', async () => {
    const { calls, invoke } = recordingInvoke((argv) => (argv[0] === 'extensions' ? '[]' : undefined))
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })
    const stale = path.join(temporaryDirectory(), 'gone', 'SKILL.md')

    await expect(service.mutate({ provider: 'gemini', kind: 'skill', action: 'disable', id: stale }))
      .rejects.toThrow('没有找到这个技能')
    expect(calls.some((call) => call.argv[1] === 'disable')).toBe(false)
  })

  it('keeps user and project copies of one Claude plugin apart and runs project operations inside the project', async () => {
    const repository = temporaryDirectory()
    const otherProject = temporaryDirectory()
    const pluginList = JSON.stringify([
      { id: 'demo@market', scope: 'project', enabled: true, projectPath: repository },
      { id: 'demo@market', scope: 'user', enabled: false },
      { id: 'elsewhere@market', scope: 'project', enabled: true, projectPath: otherProject },
    ])
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'plugin list --json') return pluginList
      if (argv.join(' ') === 'plugin marketplace list --json') return registeredMarketplaceList
      if (argv.join(' ') === 'mcp list') return ''
      return undefined
    })
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      repositoryRoot: repository,
      invoke,
    })

    const plugins = (await service.list('claude')).items.filter((item) => item.kind === 'plugin')
    expect(plugins.map((item) => [item.id, item.scope, item.enabled])).toEqual([
      ['demo@market', 'project', true],
      ['demo@market', 'user', false],
    ])

    for (const item of plugins) {
      calls.length = 0
      await service.mutate({
        provider: 'claude',
        kind: 'plugin',
        action: 'uninstall',
        id: item.id,
        scope: item.scope === 'project' ? 'project' : 'user',
      })
      const uninstall = calls.find((call) => call.argv[1] === 'uninstall')!
      expect(uninstall.argv).toEqual(['plugin', 'uninstall', 'demo@market', '--scope', item.scope])
      expect(uninstall.cwd).toBe(repository)
    }
  })

  it('reports each Claude MCP configuration layer and removes from the layer that was picked', async () => {
    const home = temporaryDirectory()
    const repository = temporaryDirectory()
    write(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { shared: { command: 'user-server' } },
      projects: { [repository]: { mcpServers: { mine: { command: 'local-server' } } } },
    }))
    write(path.join(repository, '.mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'project-server' } } }))
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'plugin list --json') return '[]'
      if (argv.join(' ') === 'plugin marketplace list --json') return registeredMarketplaceList
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: home, repositoryRoot: repository, invoke })

    const servers = (await service.list('claude')).items.filter((item) => item.kind === 'mcp')
    expect(servers.map((item) => [item.id, item.scope]).sort()).toEqual([
      ['mine', 'local'],
      ['shared', 'project'],
      ['shared', 'user'],
    ])
    // 2.1.310 has no enable/disable command and keeps its own switch per project folder in ~/.claude.json,
    // which a list row standing for every project cannot represent.
    expect(servers.some((item) => item.operations.enable || item.operations.disable)).toBe(false)
    await expect(service.mutate({ provider: 'claude', kind: 'mcp', action: 'disable', id: 'shared', scope: 'user' }))
      .rejects.toThrow('不支持该原生操作')

    calls.length = 0
    await service.mutate({ provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'shared', scope: 'project' })
    const remove = calls.find((call) => call.argv[1] === 'remove')!
    expect(remove.argv).toEqual(['mcp', 'remove', '--scope', 'project', 'shared'])
    expect(remove.cwd).toBe(repository)
  })

  it('leaves out Claude MCP entries written into settings.json, which Claude Code never loads', async () => {
    // 2.1.302: `mcp list` / `mcp get` skip both settings.json files and `mcp remove` reports
    // "No MCP server named …" in every scope, so a row from there could never be removed.
    const home = temporaryDirectory()
    const repository = temporaryDirectory()
    const userSettings = JSON.stringify({ mcpServers: { ghost: { command: 'ignored' }, shared: { command: 'settings-copy' } } })
    const projectSettings = JSON.stringify({ mcpServers: { 'project-ghost': { command: 'ignored' } } })
    write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { shared: { command: 'real-server' } } }))
    write(path.join(home, '.claude', 'settings.json'), userSettings)
    write(path.join(repository, '.claude', 'settings.json'), projectSettings)
    const { invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'plugin list --json') return '[]'
      if (argv.join(' ') === 'plugin marketplace list --json') return registeredMarketplaceList
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: home, repositoryRoot: repository, invoke })

    const snapshot = await service.list('claude')
    const servers = snapshot.items.filter((item) => item.kind === 'mcp')
    expect(servers.map((item) => [item.id, item.scope])).toEqual([['shared', 'user']])
    expect(servers[0].description).toContain('real-server')
    expect(servers[0].operations.uninstall).toBe(true)
    expect(snapshot.warnings.filter((warning) => warning.includes('MCP'))).toEqual([])
    expect(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).toBe(userSettings)
    expect(fs.readFileSync(path.join(repository, '.claude', 'settings.json'), 'utf8')).toBe(projectSettings)
  })

  it('asks for the project folder before touching a project-scoped item', async () => {
    const { calls, invoke } = recordingInvoke(() => undefined)
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    await expect(service.mutate({
      provider: 'claude',
      kind: 'plugin',
      action: 'disable',
      id: 'demo@market',
      scope: 'project',
    })).rejects.toThrow('请先选择该项目的文件夹')
    expect(calls).toHaveLength(0)
  })

  // Shapes copied from `grok mcp list --json` / `grok plugin list --available --json` on 1.0.52 and 1.0.62:
  // MCP rows carry their own layer, plugin rows carry none because every plugin lives under ~/.grok.
  const grokMcpList = JSON.stringify([
    { command: 'echo', args: ['hi'], enabled: true, name: 'mine', scope: 'user' },
    { command: 'echo', args: ['proj'], enabled: true, name: 'shared', scope: 'project' },
    { url: 'https://example.com/mcp', enabled: true, name: 'remote', scope: 'project' },
    { command: 'echo', args: [], enabled: true, name: 'legacy' },
  ])
  const grokPluginList = JSON.stringify([
    { status: 'installed', name: 'demo', repo_key: 'demo-99a3b289', version: '0.1.0', path: '/home/u/.grok/installed-plugins/demo-99a3b289', source: 'owner/demo', marketplace: null },
  ])

  it.each([
    { provider: 'claude', kind: 'plugin', action: 'install', source: 'docs@claude-plugins-official' },
    { provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'docs', scope: 'user' },
    { provider: 'grok', kind: 'mcp', action: 'install', id: 'docs', scope: 'user', mcp: { type: 'stdio', command: 'echo' } },
    { provider: 'grok', kind: 'mcp', action: 'disable', id: 'docs', scope: 'user' },
  ] as const)('keeps $provider $kind $action available for the user after a folder rename', async (mutation) => {
    const repository = path.join(temporaryDirectory(), 'project')
    fs.mkdirSync(repository)
    const { calls, invoke } = recordingInvoke((argv) => argv[1] === 'marketplace' ? registeredMarketplaceList : '[]')
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })
    fs.renameSync(repository, repository + '-moved')

    await service.mutate(mutation)

    const command = mutation.kind === 'plugin' ? 'install' : { install: 'add', uninstall: 'remove', disable: 'disable' }[mutation.action]
    expect(calls.some(({ argv }) => argv[0] === mutation.kind && argv[1] === command)).toBe(true)
    if (mutation.provider === 'grok' && mutation.action === 'install') {
      expect(calls.slice(0, 2).map(({ argv }) => argv[1])).toEqual(['list', 'add'])
    }
    expect(calls.every(({ cwd }) => cwd === undefined)).toBe(true)
    expect(service.getRepositoryRoot()).toBe(repository)
    expect(fs.existsSync(repository)).toBe(false)
  })

  it('keeps the Grok name check when the original folder has been replaced by a file', async () => {
    const repository = path.join(temporaryDirectory(), 'project')
    write(repository, 'unchanged')
    const { calls, invoke } = recordingInvoke(() => grokMcpList)
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })
    await expect(service.applyMutation({
      provider: 'grok', kind: 'mcp', action: 'install', id: 'mine', scope: 'user', mcp: { type: 'stdio', command: 'echo' },
    })).rejects.toThrow('已有同名连接，未覆盖')
    expect(calls).toEqual([{ provider: 'grok', argv: ['mcp', 'list', '--json'], cwd: undefined }])
    expect(fs.readFileSync(repository, 'utf8')).toBe('unchanged')
  })

  it.each([
    { provider: 'claude', kind: 'plugin', action: 'install', source: 'docs@claude-plugins-official', scope: 'project' },
    { provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'docs', scope: 'local' },
    { provider: 'grok', kind: 'mcp', action: 'install', id: 'docs', scope: 'project', mcp: { type: 'stdio', command: 'echo' } },
    { provider: 'grok', kind: 'mcp', action: 'disable', id: 'docs', scope: 'project' },
  ] as const)('rejects $provider $kind $action before any command when its project is gone', async (mutation) => {
    const repository = path.join(temporaryDirectory(), 'missing')
    const { calls, invoke } = recordingInvoke((argv) => argv[1] === 'marketplace' ? registeredMarketplaceList : '[]')
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })

    await expect(service.applyMutation({ ...mutation, expectedRepositoryRoot: repository }))
      .rejects.toThrow('原工作文件夹已不存在，请重新选择文件夹')
    expect(calls).toEqual([])
    expect(fs.existsSync(repository)).toBe(false)
  })

  it('does not change a different project when the folder disappears during the Grok name check', async () => {
    const repository = path.join(temporaryDirectory(), 'project')
    fs.mkdirSync(repository)
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv[1] === 'list') fs.renameSync(repository, repository + '-moved')
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })
    await expect(service.applyMutation({
      provider: 'grok', kind: 'mcp', action: 'install', id: 'docs', scope: 'project', mcp: { type: 'stdio', command: 'echo' },
    })).rejects.toThrow('原工作文件夹已不存在，请重新选择文件夹')
    expect(calls).toEqual([{ provider: 'grok', argv: ['mcp', 'list', '--json'], cwd: repository }])
  })

  it('explains a project missing while the Grok name check is queued without blaming the connection list', async () => {
    const repository = path.join(temporaryDirectory(), 'project')
    fs.mkdirSync(repository)
    const { calls, invoke } = recordingInvoke(() => '[]')
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke,
      queueCliCommand: async (_provider, run) => {
        if (calls.length === 0) fs.renameSync(repository, repository + '-moved')
        return run()
      },
    })
    await expect(service.applyMutation({
      provider: 'grok', kind: 'mcp', action: 'install', id: 'docs', scope: 'project', mcp: { type: 'stdio', command: 'echo' },
    })).rejects.toThrow('原工作文件夹已不存在，请重新选择文件夹')
    expect(calls).toEqual([])
  })

  it.each(['claude', 'gemini'] as const)('uses only a live working folder for %s health checks', async (provider) => {
    const repository = path.join(temporaryDirectory(), 'project')
    fs.mkdirSync(repository)
    const { calls, invoke } = recordingInvoke(() => '')
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke,
      queueCliCommand: async (_provider, run) => {
        if (calls.length === 1) fs.renameSync(repository, repository + '-moved')
        return run()
      },
    })
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await service.checkMcpHealth(provider)).toMatchObject({ supported: true, reason: null })
    }
    expect(calls.map(({ cwd }) => cwd)).toEqual([repository, undefined, undefined])
  })

  it.each(['project', 'user'] as const)('rechecks the %s command directory after resolving the executable and releases it', async (scope) => {
    const repository = path.join(temporaryDirectory(), 'project')
    fs.mkdirSync(repository)
    const release = vi.fn(async () => {})
    const directories: Array<string | undefined> = []
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(), repositoryRoot: repository, windowsExecutionMode: 'same-user',
      resolveCommand: async () => {
        fs.renameSync(repository, repository + '-moved')
        return { executable: '/trusted/claude', argv: [], release }
      },
      runCommand: async (command, options) => {
        directories.push(options?.cwd)
        return {
          executable: command.executable, argv: [...command.argv], exitCode: 0, signal: null,
          stdout: '', stderr: '', outputBytes: 0, durationMs: 1,
        }
      },
    })
    const change = service.applyMutation({ provider: 'claude', kind: 'mcp', action: 'uninstall', id: 'docs', scope })
    if (scope === 'project') {
      await expect(change).rejects.toThrow('原工作文件夹已不存在，请重新选择文件夹')
      expect(directories).toEqual([])
    } else {
      await change
      expect(directories).toEqual([undefined])
    }
    expect(release).toHaveBeenCalledOnce()
  })

  it('lists Grok MCP servers from inside the project and removes each one from the layer it lives in', async () => {
    const repository = temporaryDirectory()
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return grokMcpList
      if (argv.join(' ') === 'plugin list --available --json') return '[]'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })

    const servers = (await service.list('grok')).items.filter((item) => item.kind === 'mcp')
    expect(calls.find((call) => call.argv.join(' ') === 'mcp list --json')!.cwd).toBe(repository)
    expect(servers.map((item) => [item.id, item.scope]).sort()).toEqual([
      ['legacy', 'user'],
      ['mine', 'user'],
      ['remote', 'project'],
      ['shared', 'project'],
    ])

    for (const item of servers.filter((server) => server.id === 'shared' || server.id === 'mine')) {
      calls.length = 0
      await service.mutate({ provider: 'grok', kind: 'mcp', action: 'uninstall', id: item.id, scope: item.scope === 'project' ? 'project' : 'user' })
      const remove = calls.find((call) => call.argv[1] === 'remove')!
      expect(remove.argv).toEqual(['mcp', 'remove', '--scope', item.scope, item.id])
      expect(remove.cwd).toBe(repository)
    }
  })

  it('asks Grok right before adding and leaves a same-named server in that layer alone', async () => {
    const repository = temporaryDirectory()
    const { calls, invoke } = recordingInvoke((argv) => (argv.join(' ') === 'mcp list --json' ? grokMcpList : undefined))
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })
    const add = (id: string, scope: 'user' | 'project') => service.mutate({
      provider: 'grok', kind: 'mcp', action: 'install', id, scope, mcp: { type: 'stdio', command: 'npx', args: ['-y', 'server'] },
    })

    // `grok mcp add` 遇到同名会把那一层原来那条整条换掉；没带层的条目按 Grok 自己的缺省 user 算。
    for (const [id, scope] of [['mine', 'user'], ['legacy', 'user'], ['shared', 'project']] as const) {
      await expect(add(id, scope)).rejects.toThrow('已有同名连接，未覆盖。请重新加载后核对。')
    }
    expect(calls.filter((call) => call.argv[1] === 'add')).toEqual([])
    // 问的跟加的在同一个目录里，看得见同一份项目配置。
    expect(calls.every((call) => call.cwd === repository)).toBe(true)

    // 别的那一层有同名不算：写进的是另一个文件。
    await add('shared', 'user')
    expect(calls.filter((call) => call.argv[1] === 'add').map((call) => call.argv)).toEqual([
      ['mcp', 'add', '--scope', 'user', 'shared', '--', 'npx', '-y', 'server'],
    ])
  })

  it('does not add to Grok when it cannot tell whether the name is taken', async () => {
    const { calls, invoke } = recordingInvoke((argv) => (argv.join(' ') === 'mcp list --json' ? 'not json' : undefined))
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    await expect(service.mutate({
      provider: 'grok', kind: 'mcp', action: 'install', id: 'docs', scope: 'user', mcp: { type: 'stdio', command: 'npx' },
    })).rejects.toThrow('Grok CLI 的连接列表未能完整读取，本次未添加。请重新加载后重试。')
    expect(calls.filter((call) => call.argv[1] === 'add')).toEqual([])
  })

  // 1.0.52 and 1.0.70: `grok mcp enable|disable <name>` takes no --scope and finds a project server from the
  // folder it runs in; disabling one records the name in ~/.grok/config.toml, and repeating either is a no-op exit 0.
  it('offers the switch on every Grok MCP server and flips it from inside the project', async () => {
    const repository = temporaryDirectory()
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return grokMcpList
      if (argv.join(' ') === 'plugin list --available --json') return '[]'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })

    const servers = (await service.list('grok')).items.filter((item) => item.kind === 'mcp')
    expect(servers.every((item) => item.operations.enable && item.operations.disable)).toBe(true)

    for (const [id, scope, action] of [['shared', 'project', 'disable'], ['mine', 'user', 'enable']] as const) {
      calls.length = 0
      await service.mutate({ provider: 'grok', kind: 'mcp', action, id, scope })
      const toggle = calls.find((call) => call.argv[1] === action)!
      expect(toggle.argv).toEqual(['mcp', action, id])
      expect(toggle.cwd).toBe(repository)
    }

    calls.length = 0
    service.setRepositoryRoot(null)
    await expect(service.mutate({ provider: 'grok', kind: 'mcp', action: 'disable', id: 'shared', scope: 'project' }))
      .rejects.toThrow('请先选择该项目的文件夹')
    expect(calls).toHaveLength(0)
  })

  it('adds a project Grok MCP server inside the project and asks for the project folder when none is picked', async () => {
    const repository = temporaryDirectory()
    const { calls, invoke } = recordingInvoke(() => '[]')
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })

    await service.mutate({
      provider: 'grok',
      kind: 'mcp',
      action: 'install',
      id: 'project-db',
      scope: 'project',
      mcp: { type: 'stdio', command: 'npx', args: ['-y', 'demo-mcp'] },
    })
    const add = calls.find((call) => call.argv[1] === 'add')!
    expect(add.argv).toEqual(['mcp', 'add', '--scope', 'project', 'project-db', '--', 'npx', '-y', 'demo-mcp'])
    expect(add.cwd).toBe(repository)

    calls.length = 0
    service.setRepositoryRoot(null)
    await expect(service.mutate({
      provider: 'grok',
      kind: 'mcp',
      action: 'install',
      id: 'project-db',
      scope: 'project',
      mcp: { type: 'http', url: 'https://example.com/mcp' },
    })).rejects.toThrow('请先选择该项目的文件夹')
    expect(calls).toHaveLength(0)
  })

  it('files every Grok plugin under the user layer and refuses a project layer the CLI cannot honour', async () => {
    const repository = temporaryDirectory()
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'plugin list --available --json') return grokPluginList
      if (argv.join(' ') === 'mcp list --json') return '[]'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), repositoryRoot: repository, invoke })

    const plugins = (await service.list('grok')).items.filter((item) => item.kind === 'plugin')
    expect(plugins.map((item) => [item.id, item.scope])).toEqual([['demo', 'user']])

    calls.length = 0
    await expect(service.mutate({
      provider: 'grok',
      kind: 'plugin',
      action: 'install',
      source: 'owner/demo',
      scope: 'project',
      trust: true,
    })).rejects.toThrow('不支持该原生操作')
    expect(calls).toHaveLength(0)

    await service.mutate({ provider: 'grok', kind: 'plugin', action: 'disable', id: 'demo', scope: 'user' })
    const disable = calls.find((call) => call.argv[1] === 'disable')!
    expect(disable.argv).toEqual(['plugin', 'disable', 'demo'])
    expect(disable.cwd).toBeUndefined()
  })

  // Shape copied from `codex mcp list --json` on 0.162.1: user, trusted-project and plugin servers come back merged,
  // with no layer, and `codex mcp remove` only reaches the user config.toml.
  function codexMcpList(...names: string[]): string {
    return JSON.stringify(names.map((name) => ({
      name,
      enabled: true,
      disabled_reason: null,
      transport: { type: 'stdio', command: 'echo', args: [name], env: null, env_vars: [], cwd: null },
      startup_timeout_sec: null,
      tool_timeout_sec: null,
      auth_status: 'unsupported',
    })))
  }

  it('lists Codex MCP servers inside the project, files trusted-project ones under project and removes only user ones', async () => {
    const codexHome = temporaryDirectory()
    const repository = temporaryDirectory()
    const workspace = path.join(repository, 'app')
    write(
      path.join(codexHome, 'config.toml'),
      '[mcp_servers.mine]\ncommand = "echo"\nargs = ["mine"]\n\n[mcp_servers.shared]\ncommand = "echo"\n\n'
        + '[mcp_servers.same]\ncommand = "echo"\nargs = ["same"]\n\n'
        + '[mcp_servers.twin]\ncommand = "echo"\nargs = ["twin"]\nenv = { MODE = "user" }\n',
    )
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true })
    write(path.join(repository, '.codex', 'config.toml'), '[mcp_servers.shared]\ncommand = "echo"\n\n[mcp_servers.repo-db]\ncommand = "echo"\n')
    write(
      path.join(workspace, '.codex', 'config.toml'),
      '[mcp_servers.deep]\ncommand = "echo"\n\n[mcp_servers.same]\ncommand = "other"\n\n'
        + '[mcp_servers.twin]\ncommand = "echo"\nargs = ["twin"]\nenv = { MODE = "project" }\n',
    )
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return codexMcpList('mine', 'shared', 'repo-db', 'deep', 'same', 'twin', 'from-plugin')
      if (argv[0] === 'plugin') return '[]'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), codexHome, repositoryRoot: workspace, invoke })

    const servers = (await service.list('codex')).items.filter((item) => item.kind === 'mcp')
    expect(calls.find((call) => call.argv.join(' ') === 'mcp list --json')!.cwd).toBe(workspace)
    expect(servers.map((item) => [item.id, item.scope, item.operations.uninstall]).sort()).toEqual([
      ['deep', 'project', false],
      ['from-plugin', 'user', false],
      ['mine', 'user', true],
      ['repo-db', 'project', false],
      // Listed exactly as the user wrote it: the project layer holding the same name is not trusted.
      ['same', 'user', true],
      // Listed unlike the user copy: the project one shadows it, and remove would only reach the user one.
      ['shared', 'project', false],
      // Both copies share the command and arguments and differ only in what the comparison does not look at,
      // so nothing says which one Codex picked: keep it under project and out of reach of remove.
      ['twin', 'project', false],
    ])

    calls.length = 0
    await service.mutate({ provider: 'codex', kind: 'mcp', action: 'uninstall', id: 'mine', scope: 'user' })
    expect(calls.find((call) => call.argv[1] === 'remove')!.argv).toEqual(['mcp', 'remove', 'mine'])

    calls.length = 0
    await expect(service.mutate({ provider: 'codex', kind: 'mcp', action: 'uninstall', id: 'repo-db', scope: 'project' }))
      .rejects.toThrow('不支持该原生操作')
    expect(calls).toHaveLength(0)
  })

  // Codex 0.162.1 has no `mcp enable|disable`; the switch is the entry's `enabled` in the user config.toml,
  // written by codex-extensions.ts. Whatever remove cannot reach, the switch cannot either.
  it('switches only the user copies of Codex MCP servers, through config.toml rather than a command', async () => {
    const codexHome = temporaryDirectory()
    const repository = temporaryDirectory()
    fs.mkdirSync(path.join(repository, '.git'), { recursive: true })
    write(path.join(codexHome, 'config.toml'), '[mcp_servers.mine]\ncommand = "echo"\nargs = ["mine"]\n')
    write(path.join(repository, '.codex', 'config.toml'), '[mcp_servers.repo-db]\ncommand = "echo"\n')
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return codexMcpList('mine', 'repo-db', 'from-plugin')
      if (argv[0] === 'plugin') return '[]'
      return undefined
    })
    const setCodexMcpServerEnabled = vi.fn(async () => undefined)
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      codexHome,
      repositoryRoot: repository,
      invoke,
      setCodexMcpServerEnabled,
    })

    const servers = (await service.list('codex')).items.filter((item) => item.kind === 'mcp')
    expect(servers.map((item) => [item.id, item.operations.enable, item.operations.disable]).sort()).toEqual([
      ['from-plugin', false, false],
      ['mine', true, true],
      ['repo-db', false, false],
    ])

    calls.length = 0
    const snapshot = await service.mutate({ provider: 'codex', kind: 'mcp', action: 'disable', id: 'mine', scope: 'user' })
    expect(setCodexMcpServerEnabled).toHaveBeenCalledWith('mine', false)
    expect(calls.map((call) => call.argv.join(' '))).not.toContain('mcp disable mine')
    expect(snapshot.provider).toBe('codex')

    await expect(service.mutate({ provider: 'codex', kind: 'mcp', action: 'enable', id: 'repo-db', scope: 'project' }))
      .rejects.toThrow('不支持该原生操作')
    expect(setCodexMcpServerEnabled).toHaveBeenCalledTimes(1)
  })

  it('offers no Codex MCP switch when nothing can write config.toml for it', async () => {
    const codexHome = temporaryDirectory()
    write(path.join(codexHome, 'config.toml'), '[mcp_servers.mine]\ncommand = "echo"\nargs = ["mine"]\n')
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return codexMcpList('mine')
      if (argv[0] === 'plugin') return '[]'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), codexHome, invoke })

    const [server] = (await service.list('codex')).items.filter((item) => item.kind === 'mcp')
    expect(server.operations).toMatchObject({ uninstall: true, enable: false, disable: false })

    calls.length = 0
    await expect(service.mutate({ provider: 'codex', kind: 'mcp', action: 'disable', id: 'mine', scope: 'user' }))
      .rejects.toThrow('不支持该原生操作')
    expect(calls).toHaveLength(0)
  })

  it('reads only the folder itself as the Codex project layer when no Git root sits above it', async () => {
    const codexHome = temporaryDirectory()
    const parent = temporaryDirectory()
    const workspace = path.join(parent, 'project')
    write(path.join(codexHome, 'config.toml'), '[mcp_servers.mine]\ncommand = "echo"\n')
    write(path.join(parent, '.codex', 'config.toml'), '[mcp_servers.parent-one]\ncommand = "echo"\n')
    write(path.join(workspace, '.codex', 'config.toml'), '[mcp_servers.own]\ncommand = "echo"\n')
    const { invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return codexMcpList('mine', 'own', 'parent-one')
      if (argv[0] === 'plugin') return '[]'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), codexHome, repositoryRoot: workspace, invoke })

    const servers = (await service.list('codex')).items.filter((item) => item.kind === 'mcp')
    expect(servers.map((item) => [item.id, item.scope, item.operations.uninstall]).sort()).toEqual([
      ['mine', 'user', true],
      ['own', 'project', false],
      ['parent-one', 'user', false],
    ])
  })

  it('still lists Codex and Grok MCP servers when the chosen project folder is gone', async () => {
    const codexHome = temporaryDirectory()
    write(path.join(codexHome, 'config.toml'), '[mcp_servers.mine]\ncommand = "echo"\n')
    const { calls, invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return codexMcpList('mine')
      if (argv[0] === 'plugin') return '[]'
      return undefined
    })
    const missing = path.join(temporaryDirectory(), 'deleted-project')
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), codexHome, repositoryRoot: missing, invoke })

    for (const provider of ['codex', 'grok'] as const) {
      const snapshot = await service.list(provider)
      expect(snapshot.capabilities.mcp.list).toBe(true)
      expect(snapshot.items.filter((item) => item.kind === 'mcp').map((item) => [item.id, item.scope])).toEqual([['mine', 'user']])
    }
    expect(calls.filter((call) => call.argv.join(' ') === 'mcp list --json').map((call) => call.cwd)).toEqual([undefined, undefined])
  })

  // 只装了 Codex 桌面端：没有 CLI 可跑，外接工具照用户那份 config.toml 列，插件交给桌面端自己的插件页。
  it('lists Codex from the user config.toml without running a command when only the desktop app is installed', async () => {
    const home = temporaryDirectory()
    const codexHome = temporaryDirectory()
    const repository = temporaryDirectory()
    write(
      path.join(codexHome, 'config.toml'),
      '[mcp_servers.files]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-filesystem@1.2.0"]\nenabled = false\n\n'
        + '[mcp_servers.github]\nurl = "https://api.example.test/mcp"\n',
    )
    write(path.join(repository, '.codex', 'config.toml'), '[mcp_servers.repo-db]\ncommand = "echo"\n')
    write(path.join(home, '.agents', 'skills', 'notes', 'SKILL.md'), '---\nname: Notes\n---\n')
    const { calls, invoke } = recordingInvoke(() => '[]')
    const service = new ProviderExtensionService({
      homeDirectory: home,
      codexHome,
      repositoryRoot: repository,
      invoke,
      codexCliInstalled: async () => false,
      inspectSource: async (input) => ({ currentVersion: input.currentVersion, latestVersion: input.currentVersion }),
    })

    const snapshot = await service.list('codex')
    expect(calls.filter((call) => call.provider === 'codex')).toEqual([])
    expect(snapshot.warnings).toEqual([])
    expect(snapshot.capabilities.mcp.list).toBe(true)
    expect(snapshot.items.filter((item) => item.kind === 'mcp').map((item) => [item.id, item.scope, item.enabled, item.operations.uninstall]))
      .toEqual([
        ['files', 'user', false, true],
        ['github', 'user', true, true],
      ])
    expect(snapshot.items.filter((item) => item.kind === 'skill').map((item) => item.name)).toEqual(['Notes'])
    expect(snapshot.items.filter((item) => item.kind === 'plugin')).toEqual([])
    // 别的工具照旧跑自己的命令。
    await service.list('grok')
    expect(calls.filter((call) => call.provider === 'grok').map((call) => call.argv.join(' '))).toContain('mcp list --json')
  })

  it('switches a Codex MCP server back on when only the desktop app is installed', async () => {
    const codexHome = temporaryDirectory()
    write(path.join(codexHome, 'config.toml'), '[mcp_servers.files]\ncommand = "npx"\nenabled = false\n')
    const { calls, invoke } = recordingInvoke(() => '[]')
    const setCodexMcpServerEnabled = vi.fn(async () => undefined)
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      codexHome,
      invoke,
      codexCliInstalled: async () => false,
      setCodexMcpServerEnabled,
    })

    const [server] = (await service.list('codex')).items.filter((item) => item.kind === 'mcp')
    expect([server.enabled, server.operations.enable]).toEqual([false, true])
    await service.mutate({ provider: 'codex', kind: 'mcp', action: 'enable', id: 'files', scope: 'user' })
    expect(setCodexMcpServerEnabled).toHaveBeenCalledWith('files', true)
    expect(calls.filter((call) => call.provider === 'codex')).toEqual([])
  })

  it('shows Codex skills disabled in config.toml as disabled', async () => {
    const home = temporaryDirectory()
    const codexHome = temporaryDirectory()
    const disabled = path.join(home, '.agents', 'skills', 'quiet', 'SKILL.md')
    write(disabled, '---\nname: Quiet\n---\n')
    write(path.join(home, '.agents', 'skills', 'loud', 'SKILL.md'), '---\nname: Loud\n---\n')
    write(path.join(codexHome, 'config.toml'), `[[skills.config]]\npath = ${JSON.stringify(disabled)}\nenabled = false\n`)
    const { invoke } = recordingInvoke((argv) => {
      if (argv.join(' ') === 'mcp list --json') return '[]'
      if (argv[0] === 'plugin') return '{"installed":[],"available":[]}'
      return undefined
    })
    const service = new ProviderExtensionService({ homeDirectory: home, codexHome, invoke })

    const skills = (await service.list('codex')).items.filter((item) => item.kind === 'skill')
    expect(skills.map((item) => [item.name, item.enabled]).sort()).toEqual([
      ['Loud', true],
      ['Quiet', false],
    ])
  })
})

describe('Claude Code and Grok CLI skills managed in the app', () => {
  function skillSource(name: string, description = 'demo'): string {
    const directory = path.join(temporaryDirectory(), name)
    write(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`)
    return directory
  }

  function managedService(home: string, repository: string | null = null) {
    const trash = path.join(temporaryDirectory(), 'trash', 'skills')
    const invoke: ProviderCliInvoker = vi.fn(async () => '[]')
    const service = new ProviderExtensionService({
      homeDirectory: home,
      repositoryRoot: repository ?? undefined,
      invoke,
      skillTrashDirectory: trash,
    })
    return { service, invoke, trash }
  }

  it('imports a skill folder into each tool\'s own skills folder without running the CLI', async () => {
    const home = temporaryDirectory()
    const { service, invoke } = managedService(home)
    const source = skillSource('reviewer')

    for (const provider of ['claude', 'grok'] as const) {
      const snapshot = await service.mutate({ provider, kind: 'skill', action: 'install', source, scope: 'user' })
      const definition = path.resolve(home, `.${provider}`, 'skills', 'reviewer', 'SKILL.md')
      expect(fs.readFileSync(definition, 'utf8')).toContain('name: reviewer')
      expect(snapshot.capabilities.skill).toMatchObject({ list: true, install: true })
      expect(snapshot.items.find((item) => item.kind === 'skill' && item.id === definition)).toMatchObject({
        name: 'reviewer',
        scope: 'user',
        operations: { uninstall: true },
      })
    }
    // 源文件夹原样留着：导入是复制，不是挪走。
    expect(fs.existsSync(path.join(source, 'SKILL.md'))).toBe(true)
    expect(vi.mocked(invoke).mock.calls.some(([, argv]) => argv.includes('skills'))).toBe(false)
  })

  it('imports a skill folder named in Chinese into Claude Code and Grok under a renamed folder', async () => {
    const home = temporaryDirectory()
    const { service } = managedService(home)
    const source = path.join(temporaryDirectory(), '写作助手 (1)')
    write(path.join(source, 'SKILL.md'), '---\nname: writing-helper\ndescription: 写作\n---\n')

    for (const provider of ['claude', 'grok'] as const) {
      const snapshot = await service.mutate({ provider, kind: 'skill', action: 'install', source, scope: 'user' })
      const definition = path.resolve(home, `.${provider}`, 'skills', 'writing-helper', 'SKILL.md')
      expect(fs.readFileSync(definition, 'utf8')).toContain('name: writing-helper')
      expect(snapshot.items.find((item) => item.kind === 'skill' && item.id === definition)).toMatchObject({
        name: 'writing-helper',
        operations: { uninstall: true },
      })
      await expect(service.mutate({ provider, kind: 'skill', action: 'install', source, scope: 'user' }))
        .rejects.toThrow('Skill 已存在：writing-helper')
    }
  })

  it('accepts the SKILL.md file itself as the import source', async () => {
    const home = temporaryDirectory()
    const { service } = managedService(home)
    const source = skillSource('writer')

    await service.mutate({ provider: 'claude', kind: 'skill', action: 'install', source: path.join(source, 'SKILL.md') })

    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'writer', 'SKILL.md'))).toBe(true)
  })

  it('imports into the project folder only when a project is chosen', async () => {
    const home = temporaryDirectory()
    const repository = path.join(temporaryDirectory(), 'workspace')
    fs.mkdirSync(repository, { recursive: true })
    const source = skillSource('project-only')

    await managedService(home, repository).service.mutate({
      provider: 'grok', kind: 'skill', action: 'install', source, scope: 'project',
    })
    expect(fs.existsSync(path.join(repository, '.grok', 'skills', 'project-only', 'SKILL.md'))).toBe(true)
    expect(fs.existsSync(path.join(home, '.grok', 'skills', 'project-only'))).toBe(false)

    await expect(managedService(home).service.mutate({
      provider: 'grok', kind: 'skill', action: 'install', source, scope: 'project',
    })).rejects.toThrow('请先选择该项目的文件夹')
  })

  it.each(['claude', 'grok'] as const)('never recreates a missing project for a %s skill operation', async (provider) => {
    const home = temporaryDirectory()
    const repository = path.join(temporaryDirectory(), 'project')
    const { service } = managedService(home, repository)
    const source = skillSource('review')
    const id = path.join(repository, '.' + provider, 'skills', 'review', 'SKILL.md')
    await expect(service.applyMutation({ provider, kind: 'skill', action: 'install', source, scope: 'project' }))
      .rejects.toThrow('原工作文件夹已不存在，请重新选择文件夹')
    await expect(service.applyMutation({ provider, kind: 'skill', action: 'uninstall', id, scope: 'project' }))
      .rejects.toThrow('原工作文件夹已不存在，请重新选择文件夹')
    expect(fs.existsSync(repository)).toBe(false)
    await service.applyMutation({ provider, kind: 'skill', action: 'install', source, scope: 'user' })
    expect(fs.existsSync(path.join(home, '.' + provider, 'skills', 'review', 'SKILL.md'))).toBe(true)
  })

  it('refuses a relative source, a name already taken and an unknown scope', async () => {
    const home = temporaryDirectory()
    const { service } = managedService(home)
    const source = skillSource('taken')
    write(path.join(home, '.claude', 'skills', 'taken', 'SKILL.md'), '---\nname: taken\ndescription: mine\n---\n')

    await expect(service.mutate({ provider: 'claude', kind: 'skill', action: 'install', source: 'taken' }))
      .rejects.toThrow('Skill 导入路径必须是绝对路径')
    await expect(service.mutate({ provider: 'claude', kind: 'skill', action: 'install', source }))
      .rejects.toThrow('Skill 已存在：taken')
    expect(fs.readFileSync(path.join(home, '.claude', 'skills', 'taken', 'SKILL.md'), 'utf8')).toContain('mine')
    await expect(service.mutate({ provider: 'claude', kind: 'skill', action: 'install', source, scope: 'local' }))
      .rejects.toThrow('当前 Provider 不支持该原生操作')
    await expect(service.mutate({ provider: 'claude', kind: 'skill', action: 'enable', id: source }))
      .rejects.toThrow('当前 Provider 不支持该原生操作')
  })

  // 0.2.25 复查第三轮第 3 条：跟 Codex 同一套，临时文件夹删不掉时照旧报原来的原因，留下的那份不列、开机清掉。
  it('keeps the real reason when the staging folder cannot be removed, and sweeps it later', async () => {
    for (const provider of ['claude', 'grok'] as const) {
      const home = temporaryDirectory()
      const { service } = managedService(home)
      const source = skillSource('taken')
      const skillsRoot = path.resolve(home, `.${provider}`, 'skills')
      write(path.join(skillsRoot, 'taken', 'SKILL.md'), '---\nname: taken\ndescription: mine\n---\n')
      const originalRm = fs.promises.rm.bind(fs.promises)
      const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
        if (isSkillImportStagingName(path.basename(String(target)))) {
          throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' })
        }
        await originalRm(target, options)
      })

      try {
        await expect(service.mutate({ provider, kind: 'skill', action: 'install', source, scope: 'user' }))
          .rejects.toThrow('Skill 已存在：taken')
      } finally {
        spy.mockRestore()
      }

      expect(fs.readdirSync(skillsRoot).filter(isSkillImportStagingName)).toHaveLength(1)
      const listed = (await service.list(provider)).items.filter((item) => item.kind === 'skill')
      expect(listed.map((item) => item.id)).toEqual([path.join(skillsRoot, 'taken', 'SKILL.md')])
      expect(await service.discardSkillImportLeftovers()).toEqual({ removed: 1, remaining: 0 })
      expect(fs.readdirSync(skillsRoot)).toEqual(['taken'])
    }
  })

  it('sweeps a skills folder once when the chosen project is the home folder itself', async () => {
    const home = temporaryDirectory()
    const leftover = path.join(home, '.claude', 'skills', '.xingmang-import-0b6f3c2e-4a1d-4c8e-9f00-123456789abc')
    write(path.join(leftover, 'SKILL.md'), '---\nname: Copy\n---\n')

    expect(await managedService(home, home).service.discardSkillImportLeftovers()).toEqual({ removed: 1, remaining: 0 })
    expect(fs.existsSync(leftover)).toBe(false)
  })

  // O17: Claude Code and Grok share Codex's import, so a folder swapped during
  // the copy is refused the same way and nothing lands in their skills folders.
  it('refuses a subfolder swapped for an outside link during the copy, as Codex does', async () => {
    for (const provider of ['claude', 'grok'] as const) {
      const home = temporaryDirectory()
      const { service } = managedService(home)
      const source = skillSource('swapped')
      write(path.join(source, 'sub', 'notes.txt'), 'inside')
      const outside = temporaryDirectory()
      write(path.join(outside, 'notes.txt'), 'OUTSIDE-MARKER')
      const skillsRoot = path.resolve(home, `.${provider}`, 'skills')
      const originalMkdir = fs.mkdirSync.bind(fs)
      let swapped = false
      const spy = vi.spyOn(fs, 'mkdirSync').mockImplementation(((target: fs.PathLike, options?: fs.MakeDirectoryOptions | fs.Mode | null) => {
        const created = originalMkdir(target, options as fs.MakeDirectoryOptions)
        if (!swapped && path.basename(String(target)) === 'sub' && path.resolve(String(target)).startsWith(skillsRoot)) {
          swapped = true
          fs.renameSync(path.join(source, 'sub'), path.join(path.dirname(source), 'sub-away'))
          fs.symlinkSync(outside, path.join(source, 'sub'), process.platform === 'win32' ? 'junction' : 'dir')
        }
        return created
      }) as typeof fs.mkdirSync)

      await expect(service.mutate({ provider, kind: 'skill', action: 'install', source, scope: 'user' }))
        .rejects.toThrow('导入过程中文件夹内容发生变化')
      spy.mockRestore()

      expect(swapped).toBe(true)
      expect(fs.existsSync(skillsRoot) ? fs.readdirSync(skillsRoot) : []).toEqual([])
    }
  })

  it.runIf(process.platform !== 'win32')('refuses a source reached through a symbolic link', async () => {
    const home = temporaryDirectory()
    const { service } = managedService(home)
    const source = skillSource('linked')
    const link = path.join(temporaryDirectory(), 'linked')
    fs.symlinkSync(source, link)

    await expect(service.mutate({ provider: 'grok', kind: 'skill', action: 'install', source: link }))
      .rejects.toThrow('符号链接')
    expect(fs.existsSync(path.join(home, '.grok', 'skills', 'linked'))).toBe(false)
  })

  it('moves a removed skill into the app trash instead of deleting it', async () => {
    const home = temporaryDirectory()
    const { service, trash } = managedService(home)
    const definition = path.join(home, '.claude', 'skills', 'old', 'SKILL.md')
    write(definition, '---\nname: old\n---\n')

    const snapshot = await service.mutate({ provider: 'claude', kind: 'skill', action: 'uninstall', id: definition, scope: 'user' })

    expect(fs.existsSync(path.dirname(definition))).toBe(false)
    const trashed = fs.readdirSync(trash)
    expect(trashed).toHaveLength(1)
    expect(trashed[0]).toMatch(/^old-/)
    expect(fs.existsSync(path.join(trash, trashed[0], 'SKILL.md'))).toBe(true)
    expect(snapshot.items.some((item) => item.kind === 'skill')).toBe(false)
  })

  it('leaves the skills Grok shares with Codex to the Codex tab', async () => {
    const home = temporaryDirectory()
    const { service } = managedService(home)
    const shared = path.join(home, '.agents', 'skills', 'shared', 'SKILL.md')
    write(shared, '---\nname: shared\n---\n')
    write(path.join(home, '.grok', 'skills', 'own', 'SKILL.md'), '---\nname: own\n---\n')

    const skills = (await service.list('grok')).items.filter((item) => item.kind === 'skill')
    expect(skills.map((item) => [item.name, item.operations.uninstall]).sort()).toEqual([
      ['own', true],
      ['shared', false],
    ])
    await expect(service.mutate({ provider: 'grok', kind: 'skill', action: 'uninstall', id: shared }))
      .rejects.toThrow('Skill 路径不在受管目录中')
    expect(fs.existsSync(shared)).toBe(true)
  })

  it('refuses to remove a path that is not a listed skill', async () => {
    const home = temporaryDirectory()
    const { service } = managedService(home)
    const outside = path.join(temporaryDirectory(), 'elsewhere', 'SKILL.md')
    write(outside, '---\nname: elsewhere\n---\n')

    await expect(service.mutate({ provider: 'claude', kind: 'skill', action: 'uninstall', id: outside }))
      .rejects.toThrow('Skill 路径不在受管目录中')
    await expect(service.mutate({ provider: 'claude', kind: 'skill', action: 'uninstall', id: 'old/SKILL.md' }))
      .rejects.toThrow('Skill 路径必须是绝对路径')
    expect(fs.existsSync(outside)).toBe(true)
  })

  it('keeps Claude Code and Grok CLI skills read-only without an app trash', async () => {
    const home = temporaryDirectory()
    write(path.join(home, '.claude', 'skills', 'mine', 'SKILL.md'), '---\nname: mine\n---\n')
    const service = new ProviderExtensionService({ homeDirectory: home, invoke: async () => '[]' })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.skill.install).toBe(false)
    expect(snapshot.items.find((item) => item.kind === 'skill')?.operations.uninstall).toBe(false)
    await expect(service.mutate({ provider: 'claude', kind: 'skill', action: 'install', source: skillSource('later') }))
      .rejects.toThrow('当前 Provider 不支持该原生操作')
    expect(fs.existsSync(path.join(home, '.claude', 'skills', 'later'))).toBe(false)
  })

  it('leaves the capability of other tools\' skills untouched', async () => {
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      codexHome: temporaryDirectory(),
      invoke: async (_provider, argv) => (argv[0] === 'plugin' ? '{"installed":[],"available":[]}' : '[]'),
      skillTrashDirectory: path.join(temporaryDirectory(), 'trash'),
    })

    expect((await service.list('codex')).capabilities.skill.install).toBeUndefined()
  })
})

describe('provider CLI mutation failures', () => {
  it('carries the recognisable command output into the error the window shows', async () => {
    const failure = new CommandRunnerError('命令执行失败（退出码 1）：claude', {
      code: 'EXIT_NON_ZERO',
      executable: 'claude',
      argv: ['mcp', 'add', 'demo'],
      exitCode: 1,
      signal: null,
      stdout: '',
      stderr: 'Usage: claude mcp add [options]\nMCP server demo already exists in local config\n',
      outputBytes: 96,
      maxOutputBytes: 1024,
      durationMs: 9,
    })
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      if (argv[0] === 'mcp' && argv[1] === 'add') throw failure
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    const error = await service.mutate({
      provider: 'claude',
      kind: 'mcp',
      action: 'install',
      id: 'demo',
      scope: 'user',
      mcp: { type: 'http', url: 'https://example.com/mcp' },
    }).then(() => null, (reason: unknown) => reason)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe(
      '命令执行失败（退出码 1）：claude（命令输出：MCP server demo already exists in local config）',
    )
    expect((error as Error).cause).toBe(failure)
  })

  it('passes other failures through unchanged', async () => {
    const failure = new Error('spawn claude ETIMEDOUT')
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      if (argv[0] === 'plugin' && argv[1] === 'uninstall') throw failure
      return '[]'
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    await expect(service.mutate({ provider: 'grok', kind: 'plugin', action: 'uninstall', id: 'demo' })).rejects.toBe(failure)
  })
})

// 同类对比 备选 5：「也装到别的工具」读的是 Claude Code、Codex 全局那份里原样写的连接，值不回界面。
describe('ProviderExtensionService.readUserMcpConnection', () => {
  it('reads a Claude Code connection from ~/.claude.json and a Codex one from config.toml, secrets included', async () => {
    const home = temporaryDirectory()
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: { acme: { type: 'stdio', command: 'npx', args: ['-y', '@acme/mcp'], env: { ACME_TOKEN: 'secret' } } },
      projects: { '/work': { mcpServers: { local: { command: 'local-only' } } } },
    }))
    const codexHome = path.join(home, '.codex')
    fs.mkdirSync(codexHome)
    fs.writeFileSync(path.join(codexHome, 'config.toml'), '[mcp_servers.remote]\nurl = "https://mcp.example.com"\n\n[mcp_servers.remote.http_headers]\nAuthorization = "Bearer secret"\n')
    const service = new ProviderExtensionService({ homeDirectory: home, codexHome, invoke: async () => '[]' })

    await expect(service.readUserMcpConnection('claude', 'acme')).resolves.toEqual({ type: 'stdio', command: 'npx', args: ['-y', '@acme/mcp'], env: { ACME_TOKEN: 'secret' } })
    await expect(service.readUserMcpConnection('codex', 'remote')).resolves.toEqual({ type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer secret' } })
    // 项目里那份（local）不是全局那份，不给搬。
    await expect(service.readUserMcpConnection('claude', 'local')).rejects.toThrow('未找到该连接')
    await expect(service.readUserMcpConnection('claude', 'constructor')).rejects.toThrow('未找到该连接')
  })

  it('does not read Grok connections, whose list carries no environment or headers', async () => {
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke: async () => '[]' })
    await expect(service.readUserMcpConnection('grok', 'acme')).rejects.toThrow('星芒无法完整读取该工具的连接，请在目标工具中手动添加。')
  })
})

describe('Claude Code plugin catalog', () => {
  function manifest(name: string, plugins: unknown[]): string {
    return JSON.stringify({ name, owner: { name: 'someone' }, plugins })
  }

  function claudeInvoke(installed: unknown[], marketplaces: unknown[]) {
    const calls: string[][] = []
    const invoke: ProviderCliInvoker = vi.fn(async (provider, argv) => {
      if (provider === 'claude') calls.push([...argv])
      const command = argv.join(' ')
      if (command === 'plugin marketplace list --json') return JSON.stringify(marketplaces)
      if (command === 'plugin list --json') return JSON.stringify(installed)
      if (command === 'mcp list') return ''
      throw new Error(`unexpected command: ${command}`)
    })
    return { calls, invoke }
  }

  it('reads installed plugins and each registered marketplace catalog instead of asking the CLI for every available plugin', async () => {
    // Claude Code 2.1.330 lists its built-in plugin directory (3784 entries on 2026-11-29, 2.27 MB) under
    // `plugin list --available --json` even with no marketplace added, which ran past the output limit and
    // took the installed plugins down with it.
    const home = temporaryDirectory()
    const outside = temporaryDirectory()
    const official = path.join(home, '.claude', 'plugins', 'marketplaces', 'claude-plugins-official')
    write(path.join(official, '.claude-plugin', 'marketplace.json'), manifest('claude-plugins-official', [
      { name: 'commit-commands', description: 'Commit helpers', source: './plugins/commit-commands' },
      { name: 'frontend-design', description: 'Design help', version: '1.0.0', source: './plugins/frontend-design' },
      { name: 'atomic', source: { source: 'url', url: 'https://github.com/acme/atomic.git', path: 'plugin', sha: 'a'.repeat(40) } },
    ]))
    const local = path.join(outside, 'local-market')
    write(path.join(local, '.claude-plugin', 'marketplace.json'), manifest('local-mkt', [{ name: 'hello', description: 'Hi there', version: '0.1.0', source: './plugins/hello' }]))
    const declaredFile = path.join(outside, 'file-market', 'sub', 'mk.json')
    write(declaredFile, manifest('file-mkt', [{ name: 'from-file', source: './plugins/from-file' }]))
    const downloaded = path.join(home, '.claude', 'plugins', 'marketplaces', 'url-mkt')
    write(downloaded, manifest('url-mkt', [{ name: 'from-url', source: './plugins/from-url' }]))
    const { calls, invoke } = claudeInvoke(
      [{ id: 'commit-commands@claude-plugins-official', version: '1.0.1', scope: 'user', enabled: true }],
      [
        { name: 'claude-plugins-official', source: 'github', repo: 'anthropics/claude-plugins-official', installLocation: official },
        { name: 'file-mkt', source: 'file', path: declaredFile, installLocation: path.join(outside, 'file-market') },
        { name: 'local-mkt', source: 'directory', path: local, installLocation: local },
        { name: 'url-mkt', source: 'url', url: 'http://127.0.0.1:8765/marketplace.json', installLocation: downloaded },
      ],
    )
    const service = new ProviderExtensionService({ homeDirectory: home, invoke })

    const snapshot = await service.list('claude')

    expect(calls.some((argv) => argv.includes('--available'))).toBe(false)
    expect(snapshot.capabilities.plugin).toEqual({ list: true, reason: null })
    expect(snapshot.warnings).toEqual([])
    expect(snapshot.marketplace).toEqual({ name: 'claude-plugins-official', registered: true, reason: null })
    const plugins = snapshot.items.filter((item) => item.kind === 'plugin')
    expect(plugins.map((item) => [item.id, item.installed])).toEqual([
      ['commit-commands@claude-plugins-official', true],
      ['atomic@claude-plugins-official', false],
      ['from-file@file-mkt', false],
      ['from-url@url-mkt', false],
      ['frontend-design@claude-plugins-official', false],
      ['hello@local-mkt', false],
    ])
    expect(plugins[0]).toMatchObject({ currentVersion: '1.0.1', latestVersion: null, scope: 'user', enabled: true })
    expect(plugins.find((item) => item.id === 'hello@local-mkt')).toMatchObject({
      name: 'hello', description: 'Hi there', latestVersion: '0.1.0', operations: { install: true },
    })
    expect(plugins.find((item) => item.id === 'atomic@claude-plugins-official')!.source).toMatchObject({
      kind: 'git', locator: 'https://github.com/acme/atomic.git',
    })
  })

  it('keeps installed plugins and the other marketplaces when one catalog cannot be read', async () => {
    const home = temporaryDirectory()
    const good = path.join(home, 'good')
    write(path.join(good, '.claude-plugin', 'marketplace.json'), manifest('good', [{ name: 'fine', source: './fine' }]))
    const broken = path.join(home, 'broken')
    write(path.join(broken, '.claude-plugin', 'marketplace.json'), '{ not json')
    const { invoke } = claudeInvoke(
      [{ id: 'kept@gone', scope: 'user', enabled: false }],
      [
        { name: 'broken', source: 'directory', path: broken, installLocation: broken },
        { name: 'gone', source: 'github', repo: 'acme/gone', installLocation: path.join(home, 'gone') },
        { name: 'good', source: 'directory', path: good, installLocation: good },
      ],
    )
    const service = new ProviderExtensionService({ homeDirectory: home, invoke })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.plugin).toEqual({ list: true, reason: null })
    expect(snapshot.warnings).toEqual([
      'Claude Code 插件市场「broken」的插件清单读取失败：插件清单格式无法识别',
      'Claude Code 插件市场「gone」的插件清单读取失败：未找到插件清单',
    ])
    expect(snapshot.items.filter((item) => item.kind === 'plugin').map((item) => [item.id, item.installed, item.enabled])).toEqual([
      ['kept@gone', true, false],
      ['fine@good', false, false],
    ])
  })

  it.runIf(process.platform !== 'win32')('refuses a marketplace catalog reached through a symbolic link', async () => {
    const home = temporaryDirectory()
    const market = path.join(home, 'market')
    const elsewhere = path.join(home, 'elsewhere.json')
    write(elsewhere, manifest('linked', [{ name: 'planted', source: './planted' }]))
    fs.mkdirSync(path.join(market, '.claude-plugin'), { recursive: true })
    fs.symlinkSync(elsewhere, path.join(market, '.claude-plugin', 'marketplace.json'))
    const { invoke } = claudeInvoke([], [{ name: 'linked', source: 'directory', path: market, installLocation: market }])
    const service = new ProviderExtensionService({ homeDirectory: home, invoke })

    const snapshot = await service.list('claude')

    expect(snapshot.items.filter((item) => item.kind === 'plugin')).toEqual([])
    expect(snapshot.warnings).toEqual([expect.stringMatching(/^Claude Code 插件市场「linked」的插件清单读取失败：插件市场清单/)])
  })

  it('lists no catalog when the marketplace list cannot be read, and still lists what is installed', async () => {
    const invoke: ProviderCliInvoker = vi.fn(async (_provider, argv) => {
      const command = argv.join(' ')
      if (command === 'plugin marketplace list --json') throw new Error("error: unknown option '--json'")
      if (command === 'plugin list --json') return JSON.stringify([{ id: 'mine@market', scope: 'user', enabled: true }])
      return ''
    })
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.plugin).toEqual({ list: true, reason: null })
    expect(snapshot.items.filter((item) => item.kind === 'plugin').map((item) => item.id)).toEqual(['mine@market'])
    expect(snapshot.marketplace).toMatchObject({ registered: false, reason: expect.stringContaining('插件市场列表读取失败') })
  })

  it('reads the marketplace location the way Claude Code stores each source kind', () => {
    const root = path.resolve(temporaryDirectory(), 'market')
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'github', installLocation: root, path: null })).toEqual([
      path.join(root, '.claude-plugin', 'marketplace.json'),
      root,
    ])
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'git', installLocation: root, path: 'catalog/market.json' }))
      .toEqual([path.join(root, 'catalog', 'market.json')])
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'file', installLocation: root, path: path.join(root, 'x.json') }))
      .toEqual([path.join(root, 'x.json')])
    // A Git catalog pointing outside its own clone, or a location that is not absolute, is not read at all.
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'github', installLocation: root, path: '../other/marketplace.json' })).toEqual([])
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'git', installLocation: root, path: path.join(root, 'abs.json') })).toEqual([])
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'github', installLocation: root, path: '..' })).toEqual([])
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'directory', installLocation: 'relative/market', path: null })).toEqual([])
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'file', installLocation: root, path: 'relative.json' })).toEqual([])
    expect(claudeMarketplaceManifestCandidates({ name: 'm', source: 'url', installLocation: null, path: null })).toEqual([])
  })

  it('parses marketplace locations and keeps the name-only reader working', () => {
    const output = JSON.stringify([
      { name: 'official', source: 'GitHub', repo: 'anthropics/claude-plugins-official', installLocation: '/home/me/.claude/plugins/marketplaces/official' },
      { name: '  ', source: 'directory' },
      'not a record',
      { name: 'local', source: 'directory', path: '/work/market', installLocation: '/work/market' },
    ])
    expect(parseClaudeMarketplaces(output)).toEqual([
      { name: 'official', source: 'github', installLocation: '/home/me/.claude/plugins/marketplaces/official', path: null },
      { name: 'local', source: 'directory', installLocation: '/work/market', path: '/work/market' },
    ])
    expect(parseClaudeMarketplaceNames(output)).toEqual(['official', 'local'])
  })

  it('takes only the fields the plugin page uses and skips names that could pass for options', () => {
    const entries = parseClaudeMarketplaceManifest('market', manifest('market', [
      { name: 'good', description: 'Fine', version: '1.0.0', source: './plugins/good', author: { name: 'x' }, hooks: { a: 1 } },
      { name: '-rf', source: './x' },
      { name: 'two@markets', source: './x' },
      { name: 'has space', source: './x' },
      { name: 'x'.repeat(129), source: './x' },
      { description: 'nameless' },
      'not a record',
      { name: 'bare' },
    ]))
    expect(entries).toEqual([
      { pluginId: 'good@market', name: 'good', marketplaceName: 'market', description: 'Fine', version: '1.0.0', source: './plugins/good' },
      { pluginId: 'bare@market', name: 'bare', marketplaceName: 'market' },
    ])
    expect(() => parseClaudeMarketplaceManifest('market', '[]')).toThrow('插件清单格式无法识别')
    expect(() => parseClaudeMarketplaceManifest('market', '{')).toThrow('插件清单格式无法识别')
  })

  // `claude plugin list --json` from 2.1.333 with no plugin installed and no marketplace added (2026-12-01, sandbox,
  // base URL on a local stub). 2.1.332 prints the same three; 2.1.331 and earlier print [].
  const builtinPlugins = [
    { id: 'cc-plugin-agents-md@builtin', version: 'unknown', scope: 'user', enabled: true, hasUserConfig: true },
    { id: 'cc-plugin-plugin-authoring@builtin', version: 'unknown', scope: 'user', enabled: true },
    { id: 'cc-plugin-privacy@builtin', version: 'unknown', scope: 'user', enabled: false, hasUserConfig: true },
  ]

  it('does not list the plugins Claude Code ships with as plugins the customer installed', async () => {
    const home = temporaryDirectory()
    const official = path.join(home, '.claude', 'plugins', 'marketplaces', 'claude-plugins-official')
    write(path.join(official, '.claude-plugin', 'marketplace.json'), manifest('claude-plugins-official', [
      { name: 'commit-commands', source: './plugins/commit-commands' },
      { name: 'frontend-design', source: './plugins/frontend-design' },
    ]))
    const { invoke } = claudeInvoke(
      [...builtinPlugins, { id: 'commit-commands@claude-plugins-official', version: '1.0.1', scope: 'user', enabled: true }],
      [{ name: 'claude-plugins-official', source: 'github', repo: 'anthropics/claude-plugins-official', installLocation: official }],
    )
    const service = new ProviderExtensionService({ homeDirectory: home, invoke })

    const snapshot = await service.list('claude')

    expect(snapshot.warnings).toEqual([])
    expect(snapshot.items.filter((item) => item.kind === 'plugin').map((item) => [item.id, item.installed])).toEqual([
      ['commit-commands@claude-plugins-official', true],
      ['frontend-design@claude-plugins-official', false],
    ])
  })

  it('lists nothing installed when Claude Code only reports its own plugins', async () => {
    const { invoke } = claudeInvoke(builtinPlugins, [])
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    const snapshot = await service.list('claude')

    expect(snapshot.capabilities.plugin).toEqual({ list: true, reason: null })
    expect(snapshot.items.filter((item) => item.kind === 'plugin')).toEqual([])
  })

  it('drops built-in Claude Code plugins from either half of a full list, and only for Claude Code', () => {
    const list = JSON.stringify({
      installed: [...builtinPlugins, { id: 'mine@market', scope: 'user', enabled: true }],
      available: [{ pluginId: 'cc-plugin-tips@builtin', name: 'cc-plugin-tips', marketplaceName: 'builtin' }],
    })
    expect(parseProviderPluginList('claude', list).map((item) => item.id)).toEqual(['mine@market'])
    // A name@marketplace entry without an explicit id is keyed the same way.
    expect(parseProviderPluginList('claude', JSON.stringify([
      { status: 'installed', name: 'cc-plugin-easel', marketplace: 'builtin' },
    ]))).toEqual([])
    // Other CLIs never reserved that marketplace name, so their entries stay.
    expect(parseProviderPluginList('grok', list).map((item) => item.id)).toContain('cc-plugin-privacy@builtin')
    expect(isClaudeBuiltinPluginId('claude', 'cc-plugin-privacy@builtin')).toBe(true)
    expect(isClaudeBuiltinPluginId('claude', 'builtin-tools@market')).toBe(false)
    expect(isClaudeBuiltinPluginId('claude', null)).toBe(false)
    expect(isClaudeBuiltinPluginId('codex', 'cc-plugin-privacy@builtin')).toBe(false)
  })

  it('never hands a built-in Claude Code plugin to the CLI to remove, toggle or install', async () => {
    // 2.1.333 answers `plugin uninstall cc-plugin-privacy@builtin` with "not found in installed plugins" (exit 1),
    // while `plugin disable` / `enable` succeed and write enabledPlugins in ~/.claude/settings.json.
    const invoke: ProviderCliInvoker = vi.fn(async () => '[]')
    const service = new ProviderExtensionService({ homeDirectory: temporaryDirectory(), invoke })

    for (const action of ['uninstall', 'disable', 'enable', 'update'] as const) {
      await expect(service.mutate({ provider: 'claude', kind: 'plugin', action, id: 'cc-plugin-privacy@builtin', scope: 'user' }))
        .rejects.toThrow('当前 Provider 不支持该原生操作')
    }
    await expect(service.mutate({ provider: 'claude', kind: 'plugin', action: 'install', source: 'cc-plugin-privacy@builtin' }))
      .rejects.toThrow('当前 Provider 不支持该原生操作')
    await expect(service.mutate({ provider: 'claude', kind: 'plugin', action: 'install', id: 'cc-plugin-privacy@builtin' }))
      .rejects.toThrow('当前 Provider 不支持该原生操作')
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe('provider CLI commands and the installation queue', () => {
  function queuedService(home: string, invoke: ProviderCliInvoker) {
    // 同 SystemService.enqueueExtensionCommand：分道的那条队列，每条命令一个不重复的 key。
    const queue = new InstallationQueue({ claimsOf: resolveInstallationQueueClaims })
    let sequence = 0
    const queued: ProviderId[] = []
    const service = new ProviderExtensionService({
      homeDirectory: home,
      invoke,
      queueCliCommand: (provider, run) => {
        queued.push(provider)
        return queue.enqueue(extensionCommandQueueKey(provider, ++sequence), run)
      },
    })
    return { queue, queued, service }
  }

  it('waits for an install of that tool before running any of its commands, while other tools carry on', async () => {
    // C4-41：首页正在更新 Claude Code 时，插件页读 Claude Code 的列表不能同时起 `claude …`。
    const invoked: Array<{ provider: ProviderId; argv: string }> = []
    const invoke: ProviderCliInvoker = vi.fn(async (provider, argv) => {
      invoked.push({ provider, argv: argv.join(' ') })
      return '[]'
    })
    const { queue, service } = queuedService(temporaryDirectory(), invoke)
    let releaseUpdate!: () => void
    const update = queue.enqueue('cli:install:claude', () => new Promise<void>((resolve) => { releaseUpdate = resolve }))

    const claudeList = service.list('claude')
    const claudeHealth = service.checkMcpHealth('claude')
    await service.list('grok')
    expect(invoked.length).toBeGreaterThan(0)
    expect(invoked.every((call) => call.provider === 'grok')).toBe(true)
    expect(queue.snapshot().activeKeys).toEqual(['cli:install:claude'])

    releaseUpdate()
    await update
    await expect(claudeList).resolves.toMatchObject({ provider: 'claude' })
    await expect(claudeHealth).resolves.toMatchObject({ provider: 'claude', supported: true })
    expect(invoked.filter((call) => call.provider === 'claude').map((call) => call.argv)).toEqual(expect.arrayContaining([
      'plugin marketplace list --json',
      'mcp list',
    ]))
    expect(queue.busy).toBe(false)
  })

  it('queues every command a change runs, each as its own entry under the tool it runs', async () => {
    let inQueue = 0
    const invoked: string[] = []
    const invoke: ProviderCliInvoker = vi.fn(async (provider, argv) => {
      // 一条命令都不许绕过队列直接跑。
      expect(inQueue).toBeGreaterThan(0)
      invoked.push(`${provider} ${argv.join(' ')}`)
      return argv[0] === 'plugin' && argv[1] === 'marketplace' ? registeredMarketplaceList : '[]'
    })
    const queued: ProviderId[] = []
    const service = new ProviderExtensionService({
      homeDirectory: temporaryDirectory(),
      invoke,
      queueCliCommand: async (provider, run) => {
        queued.push(provider)
        inQueue++
        try {
          return await run()
        } finally {
          inQueue--
        }
      },
    })

    await service.mutate({ provider: 'claude', kind: 'plugin', action: 'install', source: 'docs@claude-plugins-official', scope: 'user' })
    await service.mutate({ provider: 'grok', kind: 'mcp', action: 'install', id: 'docs', scope: 'user', mcp: { type: 'http', url: 'https://example.com/mcp' } })

    expect(invoked).toEqual(expect.arrayContaining([
      'claude plugin install docs@claude-plugins-official --scope user',
      'grok mcp list --json',
      'grok mcp add --transport http --scope user docs https://example.com/mcp',
    ]))
    // 改完回的那份列表也是一条条排进来的，每条命令一项。
    expect(queued).toHaveLength(invoked.length)
    expect(queued).toEqual(invoked.map((call) => call.split(' ')[0]))
  })

  it('runs a queued change once its turn comes, from a mutation started while the tool was being installed', async () => {
    const invoked: string[] = []
    const invoke: ProviderCliInvoker = vi.fn(async (provider, argv) => {
      invoked.push(`${provider} ${argv.join(' ')}`)
      return '[]'
    })
    const { queue, service } = queuedService(temporaryDirectory(), invoke)
    let releaseUninstall!: () => void
    const uninstall = queue.enqueue('cli:uninstall:grok', () => new Promise<void>((resolve) => { releaseUninstall = resolve }))

    const adding = service.mutate({ provider: 'grok', kind: 'mcp', action: 'install', id: 'docs', scope: 'user', mcp: { type: 'http', url: 'https://example.com/mcp' } })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(invoked).toEqual([])
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:uninstall:grok'], pendingKeys: ['extension:grok:1'] })

    releaseUninstall()
    await uninstall
    await adding
    expect(invoked.slice(0, 2)).toEqual(['grok mcp list --json', 'grok mcp add --transport http --scope user docs https://example.com/mcp'])
  })
})
