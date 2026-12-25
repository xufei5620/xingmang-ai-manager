import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  clearBundledModelContextCache,
  normalizeCodexhostModelId,
  resolveCodexhostModelContext,
} from './codexhost-model-context'

const repoRoot = path.resolve(__dirname, '..')
const tempDirs: string[] = []

afterEach(() => {
  clearBundledModelContextCache()
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('codexhost-model-context', () => {
  it('reads deepseek-codex-models and codex-models bundled catalogs accurately', () => {
    expect(resolveCodexhostModelContext('deepseek-flash', { appRoot: repoRoot })).toEqual({
      contextWindow: 1_048_576,
      maxTokens: 8_192,
    })
    expect(resolveCodexhostModelContext('deepseek/deepseek-v4-pro', { appRoot: repoRoot })).toEqual({
      contextWindow: 1_048_576,
      maxTokens: 8_192,
    })
    expect(resolveCodexhostModelContext('gpt-6.3-astra', { appRoot: repoRoot })).toEqual({
      contextWindow: 272_000,
    })
  })

  it('normalizes provider prefixes and resolves known DeepSeek, Claude, and GPT fallbacks', () => {
    expect(normalizeCodexhostModelId('xingmang-gateway/deepseek-chat')).toBe('deepseek-chat')
    expect(resolveCodexhostModelContext('xingmang-gateway/deepseek-reasoner', { appRoot: repoRoot })).toEqual({
      contextWindow: 131_072,
      maxTokens: 8_192,
    })
    expect(resolveCodexhostModelContext('anthropic/claude-sonnet-4-5-20250929', { appRoot: repoRoot })).toEqual({
      contextWindow: 200_000,
    })
    expect(resolveCodexhostModelContext('claude-opus-4-6', { appRoot: repoRoot })).toEqual({
      contextWindow: 200_000,
    })
    expect(resolveCodexhostModelContext('gpt-5.2', { appRoot: repoRoot })).toEqual({
      contextWindow: 400_000,
    })
  })

  it('prefers explicit bounds and returns empty object for completely unknown models', () => {
    expect(
      resolveCodexhostModelContext('deepseek-flash', {
        appRoot: repoRoot,
        explicitContextWindow: 65_536,
        explicitMaxTokens: 4_096,
      }),
    ).toEqual({
      contextWindow: 65_536,
      maxTokens: 4_096,
    })

    const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-model-ctx-empty-'))
    tempDirs.push(emptyRoot)
    expect(resolveCodexhostModelContext('custom-unlisted-model-v9', { appRoot: emptyRoot })).toEqual({})
    expect(resolveCodexhostModelContext(undefined, { appRoot: emptyRoot })).toEqual({})
  })
})
