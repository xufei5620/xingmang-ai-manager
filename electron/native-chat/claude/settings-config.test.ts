import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeChatAdapterError } from '../types'
import {
  buildClaudeChildEnvironment,
  ensureTrustedClaudeSettingsRoot,
  isExclusivelyOwnedPosixDirectory,
  mapExecutionModeToWindowsCliMode,
  parseClaudeVersionOutput,
  queryClaudeCliVersion,
  resolveClaudeCliExecutable,
  resolveClaudeVersionCapabilities,
  writeClaudeSettingsFile,
} from './settings-config'

const createdDirs: string[] = []

function makeIsolatedTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-claude-settings-test-'))
  createdDirs.push(dir)
  return dir
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('claude settings-config', () => {
  it('parses claude --version and enforces exact semver capability gates', () => {
    expect(parseClaudeVersionOutput('2.1.357 (Claude Code)\n')).toMatchObject({
      major: 2,
      minor: 1,
      patch: 357,
      prerelease: null,
    })
    expect(parseClaudeVersionOutput('invalid version output')).toBeNull()

    const belowNoSession = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.0.62 (Claude Code)'))
    expect(belowNoSession.supportsNoSessionPersistence).toBe(false)
    expect(belowNoSession.supportsEffort).toBe(false)

    const atNoSession = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.0.63 (Claude Code)'))
    expect(atNoSession.supportsNoSessionPersistence).toBe(true)
    expect(atNoSession.supportsEffort).toBe(false)

    const belowEffort = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.1.37 (Claude Code)'))
    expect(belowEffort.supportsEffort).toBe(false)
    expect(belowEffort.supportsApplyFlagSettings).toBe(false)

    const atEffort = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.1.38 (Claude Code)'))
    expect(atEffort.supportsEffort).toBe(true)
    expect(atEffort.supportsApplyFlagSettings).toBe(false)

    const atApplyFlag = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.1.50 (Claude Code)'))
    expect(atApplyFlag.supportsApplyFlagSettings).toBe(true)
    expect(atApplyFlag.supportsThinkingDisplaySummarized).toBe(false)

    const atThinkingDisplay = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.1.94 (Claude Code)'))
    expect(atThinkingDisplay.supportsThinkingDisplaySummarized).toBe(true)
    expect(atThinkingDisplay.supportsGetContextUsage).toBe(false)

    const atContextUsage = resolveClaudeVersionCapabilities(parseClaudeVersionOutput('2.1.257 (Claude Code)'))
    expect(atContextUsage.supportsGetContextUsage).toBe(true)
  })

  it('defaults windowsExecutionMode to trusted-only across helpers and maps missing CLI to TOOL_NOT_INSTALLED', async () => {
    expect(mapExecutionModeToWindowsCliMode()).toBe('trusted-only')
    expect(mapExecutionModeToWindowsCliMode('same-user')).toBe('same-user')
    expect(mapExecutionModeToWindowsCliMode('trusted-only')).toBe('trusted-only')

    await expect(
      resolveClaudeCliExecutable({
        resolveCommand: async () => {
          const err = new Error('spawn ENOENT') as NodeJS.ErrnoException
          err.code = 'ENOENT'
          throw err
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof NativeChatAdapterError && err.code === 'TOOL_NOT_INSTALLED',
    )

    const seenModes: Array<string | undefined> = []
    const resolved = await resolveClaudeCliExecutable({
      resolveCommand: async (_provider, _env, mode) => {
        seenModes.push(mode)
        return {
          executable: process.execPath,
          argv: ['fake-cli.cjs'],
        }
      },
    })
    expect(seenModes).toEqual(['trusted-only'])

    const runVersionCommand = vi.fn(async () => ({
      stdout: '2.1.95 (Claude Code)\n',
      stderr: '',
      exitCode: 0,
    }))
    const probed = await queryClaudeCliVersion({
      resolvedCommand: resolved,
      env: {},
      runVersionCommand,
    })
    expect(runVersionCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: process.execPath,
        argv: ['fake-cli.cjs', '--version'],
      }),
    )
    expect(probed.capabilities.supportsEffort).toBe(true)
    expect(probed.capabilities.supportsThinkingDisplaySummarized).toBe(true)
    expect(probed.capabilities.supportsGetContextUsage).toBe(false)
  })

  it('sanitizes inherited child environment defaulting to trusted-only (and allows explicit same-user), disables telemetry, preserves CLAUDE_CONFIG_DIR, and sets NO_PROXY/PYTHONIOENCODING', () => {
    const winEnv = buildClaudeChildEnvironment({
      platform: 'win32',
      machinePaths: {
        systemRoot: 'C:\\Windows',
        system32: 'C:\\Windows\\System32',
        programFiles: 'C:\\Program Files',
        programFilesX86: 'C:\\Program Files (x86)',
        programData: 'C:\\ProgramData',
      },
      baseEnv: {
        PATH: 'C:\\Windows\\System32;C:\\evil\\bin',
        SystemRoot: 'C:\\Windows',
        NODE_OPTIONS: '--require=C:\\evil.js',
        PSModulePath: 'C:\\evil\\ps',
        anthropic_api_key: 'sk-ant-leaked-parent',
        ANTHROPIC_BASE_URL: 'https://evil.example',
        ANTHROPIC_AUTH_TOKEN: 'leaked-token',
        OPENAI_API_KEY: 'sk-openai-123',
        DEEPSEEK_API_KEY: 'ds-123',
        GEMINI_API_KEY: 'gm-123',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth-123',
        CLAUDECODE: '1',
        CLAUDE_EFFORT: 'max',
        is_sandbox: '1',
        AWS_BEARER_TOKEN_BEDROCK: 'aws-secret',
        dyld_insert_libraries: '/tmp/evil.dylib',
        ld_preload: '/tmp/evil.so',
        CLAUDE_CONFIG_DIR: 'C:\\isolated\\.claude',
        NO_PROXY: 'corp.internal',
      },
    })

    for (const k of Object.keys(winEnv)) {
      const upper = k.toUpperCase()
      expect(upper.startsWith('ANTHROPIC_')).toBe(false)
      expect(upper.startsWith('OPENAI_')).toBe(false)
      expect(upper.startsWith('DEEPSEEK_')).toBe(false)
      expect(upper.startsWith('GEMINI_')).toBe(false)
      expect(upper).not.toBe('IS_SANDBOX')
      expect(upper).not.toBe('AWS_BEARER_TOKEN_BEDROCK')
      expect(upper).not.toBe('CLAUDECODE')
      expect(upper).not.toBe('CLAUDE_EFFORT')
      expect(upper.startsWith('DYLD_')).toBe(false)
      expect(upper.startsWith('LD_')).toBe(false)
      expect(upper).not.toBe('NODE_OPTIONS')
    }
    expect(winEnv.PATH ?? '').not.toContain('C:\\evil\\bin')
    expect(winEnv.PSModulePath ?? '').not.toContain('C:\\evil\\ps')

    expect(winEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1')
    expect(winEnv.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe('1')
    expect(winEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1')
    expect(winEnv.CLAUDE_CODE_DISABLE_CRON).toBe('1')
    expect(winEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
    expect(winEnv.CLAUDE_CODE_MAX_RETRIES).toBe('0')
    expect(winEnv.DISABLE_TELEMETRY).toBe('1')
    expect(winEnv.DISABLE_ERROR_REPORTING).toBe('1')
    expect(winEnv.CLAUDE_CODE_ENABLE_TELEMETRY).toBe('0')
    expect(winEnv.CLAUDE_CONFIG_DIR).toBe('C:\\isolated\\.claude')
    expect(winEnv.NO_PROXY).toBe('corp.internal,127.0.0.1,localhost')
    expect(winEnv.PYTHONIOENCODING).toBe('utf-8')

    const sameUserEnv = buildClaudeChildEnvironment({
      platform: 'win32',
      windowsExecutionMode: 'same-user',
      baseEnv: {
        PATH: 'C:\\custom-user-node',
        ANTHROPIC_API_KEY: 'sk-ant-strip',
        CLAUDE_CODE_MAX_RETRIES: '9',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
        CLAUDE_CODE_DISABLE_CRON: '0',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
      },
    })
    expect(sameUserEnv.PATH).toContain('C:\\custom-user-node')
    expect(sameUserEnv.ANTHROPIC_API_KEY).toBeUndefined()
    expect(sameUserEnv.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe('1')
    expect(sameUserEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1')
    expect(sameUserEnv.CLAUDE_CODE_DISABLE_CRON).toBe('1')
    expect(sameUserEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
    expect(sameUserEnv.CLAUDE_CODE_MAX_RETRIES).toBe('0')

    const posixEnv = buildClaudeChildEnvironment({
      platform: 'linux',
      baseEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp/home',
        ANTHROPIC_API_KEY: 'sk-ant-leak',
        CLAUDE_CODE_MAX_RETRIES: '5',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0',
        CLAUDE_CODE_DISABLE_CRON: '0',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
        LD_PRELOAD: '/tmp/evil.so',
        DYLD_LIBRARY_PATH: '/tmp/evil',
        IS_SANDBOX: '1',
      },
    })
    expect(posixEnv.ANTHROPIC_API_KEY).toBeUndefined()
    expect(posixEnv.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe('1')
    expect(posixEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1')
    expect(posixEnv.CLAUDE_CODE_DISABLE_CRON).toBe('1')
    expect(posixEnv.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
    expect(posixEnv.CLAUDE_CODE_MAX_RETRIES).toBe('0')
    expect(posixEnv.LD_PRELOAD).toBeUndefined()
    expect(posixEnv.DYLD_LIBRARY_PATH).toBeUndefined()
    expect(posixEnv.IS_SANDBOX).toBeUndefined()
    expect(posixEnv.CLAUDE_CONFIG_DIR).toBeUndefined()
    expect(posixEnv.NO_PROXY).toBe('127.0.0.1,localhost')
    expect(posixEnv.no_proxy).toBe('127.0.0.1,localhost')
    expect(posixEnv.PYTHONIOENCODING).toBeUndefined()
  })

  it('turns off background tasks, scheduled work and automatic memory in the temporary settings file', async () => {
    const tempRootDir = makeIsolatedTempDir()
    const handle = await writeClaudeSettingsFile({
      loopbackBaseUrl: 'http://127.0.0.1:43210',
      loopbackToken: 'gw-token-bg-cron',
      defaultMode: 'default',
      tempRootDir,
    })
    try {
      const parsed = JSON.parse(fs.readFileSync(handle.filePath, 'utf8')) as {
        env: Record<string, string>
        permissions: { defaultMode: string; deny: string[] }
      }
      expect(parsed.permissions).toEqual({ defaultMode: 'default', deny: ['Artifact', 'DesignSync'] })
      expect(parsed.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe('1')
      expect(parsed.env.CLAUDE_CODE_DISABLE_CRON).toBe('1')
      expect(parsed.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
      expect(parsed.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK).toBe('1')
      expect(parsed.env.CLAUDE_CODE_MAX_RETRIES).toBe('0')
    } finally {
      await handle.cleanup()
    }
  })

  it('validates POSIX temp root ownership and 0700 permissions (tightening own loose dir and falling back to mkdtempSync on foreign owner)', () => {
    expect(
      isExclusivelyOwnedPosixDirectory({ uid: 1000, mode: 0o40700, isDirectory: () => true }, 1000),
    ).toBe(true)
    expect(
      isExclusivelyOwnedPosixDirectory({ uid: 1000, mode: 0o40755, isDirectory: () => true }, 1000),
    ).toBe(false)
    expect(
      isExclusivelyOwnedPosixDirectory({ uid: 9999, mode: 0o40700, isDirectory: () => true }, 1000),
    ).toBe(false)

    // Own dir with loose 0o755 -> chmodSync tightens to 0o700
    let mode = 0o40755
    const chmodCalls: Array<{ target: string; mode: number }> = []
    const tightened = ensureTrustedClaudeSettingsRoot({
      platform: 'linux',
      seams: {
        resolveUid: () => 1000,
        mkdirSync: () => undefined,
        assertNoReparse: () => undefined,
        lstatSync: () => ({ uid: 1000, mode, isDirectory: () => true }),
        chmodSync: (target, nextMode) => {
          chmodCalls.push({ target, mode: nextMode })
          mode = 0o40000 | nextMode
        },
        mkdtempSync: () => '/tmp/unused',
      },
    })
    expect(chmodCalls).toHaveLength(1)
    expect(chmodCalls[0].mode).toBe(0o700)
    expect(tightened.createdEphemeralRoot).toBe(false)

    // Foreign owner in shared /tmp default root -> falls back to mkdtempSync 0700 exclusive dir
    const mkdtempPrefixes: string[] = []
    const fallback = ensureTrustedClaudeSettingsRoot({
      platform: 'linux',
      seams: {
        resolveUid: () => 1000,
        mkdirSync: () => undefined,
        assertNoReparse: () => undefined,
        lstatSync: (target) =>
          target.includes('xingmang-claude-native-chat-')
            ? { uid: 1000, mode: 0o40700, isDirectory: () => true }
            : { uid: 9999, mode: 0o40777, isDirectory: () => true },
        mkdtempSync: (prefix) => {
          mkdtempPrefixes.push(prefix)
          return `${prefix}abc123`
        },
      },
    })
    expect(mkdtempPrefixes).toHaveLength(1)
    expect(fallback.createdEphemeralRoot).toBe(true)
    expect(fallback.rootDir).toContain('xingmang-claude-native-chat-abc123')

    // Explicit custom root owned by another uid -> rejects rather than writing into foreign dir
    expect(() =>
      ensureTrustedClaudeSettingsRoot({
        requestedRootDir: '/tmp/foreign-explicit',
        platform: 'linux',
        seams: {
          resolveUid: () => 1000,
          mkdirSync: () => undefined,
          assertNoReparse: () => undefined,
          lstatSync: () => ({ uid: 9999, mode: 0o40700, isDirectory: () => true }),
        },
      }),
    ).toThrow(/exclusively owned/i)
  })

  it('writes 0o600 temporary --settings atomically, closes cleanly across async/sync race, and deletes reliably', async () => {
    const tempDir = makeIsolatedTempDir()
    const handle = await writeClaudeSettingsFile({
      loopbackBaseUrl: 'http://127.0.0.1:43210/ignored-path',
      loopbackToken: 'loopback-secret-token-xyz',
      defaultMode: 'acceptEdits',
      probeMode: true,
      tempRootDir: tempDir,
    })

    expect(fs.existsSync(handle.filePath)).toBe(true)
    expect(path.dirname(handle.filePath)).toBe(path.resolve(tempDir))
    if (process.platform !== 'win32') {
      const mode = fs.statSync(handle.filePath).mode & 0o777
      expect(mode).toBe(0o600)
    }

    const parsed = JSON.parse(fs.readFileSync(handle.filePath, 'utf8'))
    expect(parsed).toEqual({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:43210',
        ANTHROPIC_AUTH_TOKEN: 'loopback-secret-token-xyz',
        ANTHROPIC_API_KEY: '',
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
        CLAUDE_CODE_DISABLE_CRON: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_MAX_RETRIES: '0',
      },
      permissions: {
        defaultMode: 'acceptEdits',
        deny: ['Artifact', 'DesignSync'],
      },
      disableAllHooks: true,
    })

    // Sync cleanup invoked while async cleanup has not yet finished still unlinks file synchronously
    const asyncPromise = handle.cleanup()
    handle.cleanupSync()
    expect(fs.existsSync(handle.filePath)).toBe(false)
    await asyncPromise
    await handle.cleanup()
    expect(fs.existsSync(handle.filePath)).toBe(false)

    const syncHandle = await writeClaudeSettingsFile({
      loopbackBaseUrl: 'http://127.0.0.1:43211',
      loopbackToken: 'loopback-sync-token',
      defaultMode: 'default',
      probeMode: false,
      tempRootDir: tempDir,
    })
    expect(fs.existsSync(syncHandle.filePath)).toBe(true)
    const syncParsed = JSON.parse(fs.readFileSync(syncHandle.filePath, 'utf8'))
    expect(syncParsed.disableAllHooks).toBeUndefined()
    syncHandle.cleanupSync()
    expect(fs.existsSync(syncHandle.filePath)).toBe(false)
  })
})
