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
  it('uses the Flash limits for the legacy relay name with and without a bundled catalog', () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-flash-ctx-'))
    tempDirs.push(empty)
    for (const appRoot of [repoRoot, empty]) {
      expect(resolveCodexhostModelContext('xingmang-deepseek/deepseek-v4-flash', { appRoot }))
        .toEqual({ contextWindow: 1_048_576, maxTokens: 393_216 })
      expect(resolveCodexhostModelContext('deepseek-v4-flash', { appRoot, explicitMaxTokens: 100 }))
        .toEqual({ contextWindow: 1_048_576, maxTokens: 100 })
      expect(resolveCodexhostModelContext('deepseek-v4-flash-other', { appRoot })).toEqual({})
    }
  })

  it('reads deepseek-codex-models and codex-models bundled catalogs accurately', () => {
    expect(resolveCodexhostModelContext('deepseek-flash', { appRoot: repoRoot })).toEqual({
      contextWindow: 1_048_576,
      maxTokens: 393_216,
    })
    expect(resolveCodexhostModelContext('deepseek/deepseek-v4-pro', { appRoot: repoRoot })).toEqual({
      contextWindow: 1_048_576,
      maxTokens: 393_216,
    })
    expect(resolveCodexhostModelContext('gpt-6.3-astra', { appRoot: repoRoot })).toEqual({
      contextWindow: 272_000,
    })
  })

  it('normalizes provider prefixes, resolves active Claude/GPT fallbacks without guessing maxTokens, and leaves unlisted or retired models without maxTokens', () => {
    expect(normalizeCodexhostModelId('xingmang-gateway/deepseek-flash')).toBe('deepseek-flash')
    expect(resolveCodexhostModelContext('xingmang-gateway/deepseek-v4-pro', { appRoot: repoRoot })).toEqual({
      contextWindow: 1_048_576,
      maxTokens: 393_216,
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
    for (const retiredOrUnlisted of ['deepseek-v3', 'deepseek-r1', 'gpt-4o', 'o3', 'custom-unlisted-model-v9']) {
      expect(resolveCodexhostModelContext(retiredOrUnlisted, { appRoot: repoRoot })).toEqual({})
    }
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
