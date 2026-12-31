import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CODEX_LOOPBACK_ENV_KEY,
  DEFAULT_CODEX_MODEL_PROVIDER,
  buildCodexLaunchEnv,
  buildCodexLaunchPrefixArgs,
  detectCodexModelProviderFromConfig,
  escapeTomlBasicString,
  isReservedCodexModelProvider,
  resolveCodexCliCommand,
  resolveCodexLaunchHome,
  resolveCodexModelProviderName,
} from './launch-config'

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('codex launch-config', () => {
  it('resolveCodexLaunchHome uses real CODEX_HOME or userHome/.codex without writing config.toml or auth.json', () => {
    const home = makeTempDir('xm-codex-home-')
    const custom = makeTempDir('xm-codex-custom-')

    const resolvedDefault = resolveCodexLaunchHome({
      isPackaged: true,
      userHome: home,
      env: {},
    })
    expect(resolvedDefault.codexHome).toBe(path.join(home, '.codex'))
    expect(fs.existsSync(resolvedDefault.codexHome)).toBe(false)

    const resolvedCustom = resolveCodexLaunchHome({
      isPackaged: true,
      userHome: home,
      env: { CODEX_HOME: custom },
    })
    expect(resolvedCustom.codexHome).toBe(custom)
    expect(fs.existsSync(path.join(custom, 'config.toml'))).toBe(false)
    expect(fs.existsSync(path.join(custom, 'auth.json'))).toBe(false)
  })

  it('detectCodexModelProviderFromConfig safely detects custom provider and ignores reserved/missing/corrupt config', () => {
    const missingDir = path.join(makeTempDir('xm-codex-cfg-'), 'missing')
    expect(detectCodexModelProviderFromConfig(missingDir)).toBe(DEFAULT_CODEX_MODEL_PROVIDER)

    const customDir = makeTempDir('xm-codex-cfg-')
    fs.writeFileSync(path.join(customDir, 'config.toml'), 'model_provider = "sub2api-relay"\nmodel = "gpt-5"\n', 'utf8')
    expect(detectCodexModelProviderFromConfig(customDir)).toBe('sub2api-relay')

    const toml11Dir = makeTempDir('xm-codex-cfg-')
    fs.writeFileSync(
      path.join(toml11Dir, 'config.toml'),
      '\uFEFFmodel_provider = "legacy-xm"\n[mcp_servers.demo]\nargs = [\n  "a",\n  "b",\n]\nenv = { A = "1", }\n',
      'utf8',
    )
    expect(detectCodexModelProviderFromConfig(toml11Dir)).toBe('legacy-xm')

    const corruptDir = makeTempDir('xm-codex-cfg-')
    fs.writeFileSync(path.join(corruptDir, 'config.toml'), '[[[[unclosed broken config', 'utf8')
    expect(detectCodexModelProviderFromConfig(corruptDir)).toBe(DEFAULT_CODEX_MODEL_PROVIDER)

    for (const reserved of ['openai', 'ollama', 'lmstudio']) {
      const reservedDir = makeTempDir('xm-codex-reserved-')
      fs.writeFileSync(path.join(reservedDir, 'config.toml'), `model_provider = "${reserved}"\n`, 'utf8')
      expect(detectCodexModelProviderFromConfig(reservedDir)).toBe(DEFAULT_CODEX_MODEL_PROVIDER)
      expect(isReservedCodexModelProvider(reserved)).toBe(true)
      expect(
        resolveCodexModelProviderName({
          codexHome: customDir,
          resumeModelProviderName: reserved,
        }),
      ).toBe('sub2api-relay')
    }

    // 2682-14: uppercase OpenAI is a distinct case-sensitive custom provider table and MUST stay "OpenAI"
    const upperOpenAiDir = makeTempDir('xm-codex-openai-upper-')
    fs.writeFileSync(path.join(upperOpenAiDir, 'config.toml'), 'model_provider = "OpenAI"\n', 'utf8')
    expect(isReservedCodexModelProvider('OpenAI')).toBe(false)
    expect(detectCodexModelProviderFromConfig(upperOpenAiDir)).toBe('OpenAI')
    expect(
      resolveCodexModelProviderName({
        codexHome: upperOpenAiDir,
        resumeModelProviderName: 'OpenAI',
      }),
    ).toBe('OpenAI')
    const upperPrefixArgs = buildCodexLaunchPrefixArgs({
      baseUrl: 'http://127.0.0.1:43123/v1',
      modelProviderName: 'OpenAI',
    })
    expect(upperPrefixArgs).toContain('model_provider="OpenAI"')
    expect(upperPrefixArgs.some((arg) => arg.startsWith('model_providers.OpenAI.base_url='))).toBe(true)

    expect(
      resolveCodexModelProviderName({
        codexHome: customDir,
        resumeModelProviderName: 'original-thread-provider',
      }),
    ).toBe('original-thread-provider')
  })

  it('buildCodexLaunchPrefixArgs produces strict valid TOML overrides with escaped keys and literals', () => {
    const providerName = 'my.provider "v2"\\slash'
    const args = buildCodexLaunchPrefixArgs({
      baseUrl: 'http://127.0.0.1:43123/v1',
      modelProviderName: providerName,
    })

    expect(args.length % 2).toBe(0)
    const tomlLines: string[] = []
    for (let i = 0; i < args.length; i += 2) {
      expect(args[i]).toBe('-c')
      tomlLines.push(args[i + 1]!)
    }

    const parsed = TOML.parse(tomlLines.join('\n')) as Record<string, unknown>
    expect(parsed.model_provider).toBe(providerName)
    expect(parsed.cli_auth_credentials_store).toBe('file')
    expect(parsed.check_for_update_on_startup).toBe(false)
    expect((parsed.otel as Record<string, unknown>).metrics_exporter).toBe('none')
    expect((parsed.features as Record<string, unknown>).daemon_auto_start).toBe(false)
    expect((parsed.features as Record<string, unknown>).goals).toBe(false)
    expect((parsed.features as Record<string, unknown>).memories).toBe(false)
    expect(parsed.sandbox_workspace_write).toEqual({
      network_access: false,
      writable_roots: [],
    })

    const providers = parsed.model_providers as Record<string, Record<string, unknown>>
    expect(providers[providerName]).toEqual({
      name: 'OpenAI',
      base_url: 'http://127.0.0.1:43123/v1',
      wire_api: 'responses',
      supports_websockets: false,
      requires_openai_auth: false,
      env_key: CODEX_LOOPBACK_ENV_KEY,
      request_max_retries: 0,
      stream_max_retries: 0,
    })

    expect(escapeTomlBasicString('a\nb"c\\d')).toBe('"a\\nb\\"c\\\\d"')
    expect(() =>
      buildCodexLaunchPrefixArgs({ baseUrl: 'https://api.openai.com/v1' }),
    ).toThrow(/Loopback gateway URL/)
    expect(() =>
      buildCodexLaunchPrefixArgs({
        baseUrl: 'http://127.0.0.1:43123/v1',
        modelProviderName: 'bad\nprovider',
      }),
    ).toThrow(/invalid/)

    const reservedPrefixArgs = buildCodexLaunchPrefixArgs({
      baseUrl: 'http://127.0.0.1:43123/v1',
      modelProviderName: 'openai',
    })
    expect(reservedPrefixArgs).toContain(`model_provider="${DEFAULT_CODEX_MODEL_PROVIDER}"`)
    expect(reservedPrefixArgs.some((arg) => arg.includes('model_providers.openai.'))).toBe(false)
  })

  it('buildCodexLaunchEnv strips OPENAI_*, dangerous CODEX_*, third-party keys case-insensitively and injects loopback token + NO_PROXY', () => {
    const codexHome = makeTempDir('xm-codex-env-')
    const realUpstreamKey = 'sk-real-upstream-secret-key-do-not-pass-999'
    const env = buildCodexLaunchEnv({
      codexHome,
      loopbackToken: 'xm-lb-loopback-only-token',
      platform: 'win32',
      baseEnv: {
        PATH: 'C:\\Windows\\System32',
        OPENAI_API_KEY: realUpstreamKey,
        OpenAI_Base_Url: 'https://evil.example/v1',
        XINGMANG_CODEX_LOOPBACK_TOKEN: 'stale-loopback-token',
        Codex_Api_Key: realUpstreamKey,
        CODEX_BASE_URL: 'https://evil.example/v1',
        CODEX_SANDBOX_DISABLE: '1',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        DeepSeek_Api_Key: 'sk-ds-secret',
        GEMINI_API_KEY: 'AIza-secret',
        OPENROUTER_API_KEY: 'sk-or-secret',
        NO_PROXY: 'corp.internal,127.0.0.1',
        SAFE_USER_LOCALE: 'zh-CN',
      },
    })

    expect(env[CODEX_LOOPBACK_ENV_KEY]).toBe('xm-lb-loopback-only-token')
    expect(env.CODEX_HOME).toBe(path.resolve(codexHome))
    expect(env.NO_PROXY).toBe('corp.internal,127.0.0.1,localhost')
    expect(env.no_proxy).toBe('corp.internal,127.0.0.1,localhost')
    expect(env.SAFE_USER_LOCALE).toBe('zh-CN')

    const joinedValues = Object.values(env).join('\n')
    expect(joinedValues).not.toContain(realUpstreamKey)
    expect(joinedValues).not.toContain('stale-loopback-token')
    expect(joinedValues).not.toContain('sk-ant-secret')
    expect(joinedValues).not.toContain('sk-ds-secret')
    expect(joinedValues).not.toContain('AIza-secret')
    expect(joinedValues).not.toContain('sk-or-secret')
    expect(Object.keys(env).some((k) => k.toLowerCase().startsWith('openai_'))).toBe(false)
    expect(env.Codex_Api_Key).toBeUndefined()
    expect(env.CODEX_BASE_URL).toBeUndefined()
    expect(env.CODEX_SANDBOX_DISABLE).toBeUndefined()
  })

  it('resolveCodexCliCommand supports custom test seam and delegates to resolveCliCommand with same-user mode', async () => {
    const seamRes = await resolveCodexCliCommand({
      resolveCommand: async () => ({ executable: '/custom/codex', argv: ['--seam'] }),
    })
    expect(seamRes).toEqual({ executable: '/custom/codex', argv: ['--seam'] })

    const calls: unknown[] = []
    const delegatedRes = await resolveCodexCliCommand({
      env: { TEST_VAR: '1' },
      resolveCliCommandFn: async (provider, env, mode, opts) => {
        calls.push({ provider, env, mode, opts })
        return { executable: 'node', argv: ['codex.js'] }
      },
    })
    expect(delegatedRes).toEqual({ executable: 'node', argv: ['codex.js'] })
    expect(calls[0]).toMatchObject({ provider: 'codex', mode: 'same-user' })
  })

  it('buildCodexLaunchEnv supports win32 trustedOnly mode cleanly with synthetic machinePaths', () => {
    const codexHome = makeTempDir('xm-codex-trusted-')
    const env = buildCodexLaunchEnv({
      codexHome,
      loopbackToken: 'xm-lb-trusted-token-1234',
      platform: 'win32',
      trustedOnly: true,
      machinePaths: {
        systemRoot: 'C:\\Windows',
        system32: 'C:\\Windows\\System32',
        programFiles: 'C:\\Program Files',
        programFilesX86: 'C:\\Program Files (x86)',
        programData: 'C:\\ProgramData',
      },
      trustedEnvDeps: {
        isTrustedMachinePath: (candidate) =>
          candidate.toLowerCase() === 'c:\\windows\\system32\\windowspowershell\\v1.0\\modules',
      },
      baseEnv: {
        NODE_OPTIONS: '--require=evil.js',
        PSModulePath: 'C:\\evil-ps',
        OPENAI_API_KEY: 'sk-should-be-stripped',
        SAFE_LOCALE: 'zh-CN',
      },
    })
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.PSModulePath).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env[CODEX_LOOPBACK_ENV_KEY]).toBe('xm-lb-trusted-token-1234')
    expect(env.CODEX_HOME).toBe(path.resolve(codexHome))

    const untrustedEnv = buildCodexLaunchEnv({
      codexHome,
      loopbackToken: 'xm-lb-trusted-token-1234',
      platform: 'win32',
      trustedOnly: true,
      machinePaths: {
        systemRoot: 'C:\\Windows',
        system32: 'C:\\Windows\\System32',
        programFiles: 'C:\\Program Files',
        programFilesX86: 'C:\\Program Files (x86)',
        programData: 'C:\\ProgramData',
      },
      trustedEnvDeps: {
        isTrustedMachinePath: () => false,
      },
    })
    expect(untrustedEnv.PSModulePath).toBe('')
  })
})
