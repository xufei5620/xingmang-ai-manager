import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { ExternalClientOwnershipStore } from './external-client-ownership'
import type { ExternalToolId } from './external-tool-config'

const directories: string[] = []
const owner = 'solov:100000007'
const endpoint = 'https://xm.solov.cc/v1'
const apiKey = 'sk-external-ownership-test-secret'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-external-ownership-'))
  directories.push(root)
  const directory = path.join(root, 'ownership')
  const store = new ExternalClientOwnershipStore(directory)
  const recordPath = () => path.join(directory, fs.readdirSync(directory)[0])
  return { root, directory, store, recordPath }
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('external client configuration ownership', () => {
  it('only recognizes another account’s managed configuration with the original tool, route and credential', async () => {
    const f = fixture()
    const other = 'solov:100000008'
    expect(await f.store.readOtherAccountMatcher(owner)).toBeNull()
    expect(fs.existsSync(f.directory)).toBe(false)
    await f.store.write('workbuddy', other, endpoint, apiKey, 'configured')
    const matches = await f.store.readOtherAccountMatcher(owner)
    expect(matches?.('workbuddy', endpoint, apiKey)).toBe(true)
    expect(matches?.('workbuddy', endpoint + '/', apiKey)).toBe(true)
    expect(matches?.('claudeDesktop', endpoint, apiKey)).toBe(false)
    expect(matches?.('workbuddy', 'https://api.solov.cc/v1', apiKey)).toBe(false)
    fc.assert(fc.property(fc.string().filter((key) => key !== apiKey), (key) => {
      expect(matches?.('workbuddy', endpoint, key)).toBe(false)
    }))
    await f.store.write('workbuddy', owner, endpoint, apiKey, 'account')
    expect((await f.store.readOtherAccountMatcher(owner))?.('workbuddy', endpoint, apiKey)).not.toBe(true)
  })

  it('excludes manual, unknown, ambiguous and retired sources even if a saved identity matches', async () => {
    const f = fixture()
    await f.store.write('workbuddy', 'old', endpoint, apiKey, 'manual')
    await f.store.write('workbuddy', 'other', endpoint, apiKey, 'account')
    await f.store.write('claudeDesktop', 'old', endpoint, apiKey)
    await f.store.write('opencode', 'old', endpoint, apiKey, 'configured')
    const matches = await f.store.readOtherAccountMatcher(owner)
    for (const tool of ['workbuddy', 'claudeDesktop', 'opencode'] as const) {
      expect(matches?.(tool, endpoint, apiKey)).not.toBe(true)
    }
  })

  it('does not infer another account from invalid, renamed or unreadable records', async () => {
    const f = fixture()
    await f.store.write('workbuddy', owner, endpoint, apiKey, 'account')
    const original = f.recordPath()
    fs.copyFileSync(original, path.join(f.directory, 'copy.json'))
    fs.writeFileSync(original, '{broken')
    expect((await f.store.readOtherAccountMatcher('other'))?.('workbuddy', endpoint, apiKey)).not.toBe(true)
    expect(fs.readFileSync(original, 'utf8')).toBe('{broken')
  })

  // 自动连 WorkBuddy 只给从没写过的（yoyo 2026-11-18）：写过一次，不管现在那条还在不在、是哪把密钥，都算写过。
  it('remembers that this account was ever written for a client, whatever key or address, and per account', async () => {
    const f = fixture()
    expect(f.store.recorded('workbuddy', owner)).toBe(false)
    await f.store.write('workbuddy', owner, endpoint, apiKey, 'configured')
    expect(f.store.recorded('workbuddy', owner)).toBe(true)
    await f.store.rewrite('workbuddy', owner, 'https://xm-direct.solov.cc/v1', 'sk-other-key')
    expect(new ExternalClientOwnershipStore(f.directory).recorded('workbuddy', owner)).toBe(true)
    expect(f.store.recorded('opencode', owner)).toBe(false)
    expect(f.store.recorded('workbuddy', 'solov:100000008')).toBe(false)
  })

  it('counts an owner it cannot check, or a record it cannot read, as already written', async () => {
    const f = fixture()
    for (const bad of ['', ' padded ', 'line\nbreak', 'x'.repeat(1025)]) expect(f.store.recorded('workbuddy', bad), JSON.stringify(bad)).toBe(true)
    // @ts-expect-error only the three clients compile; anything else is refused at run time as well
    expect(f.store.recorded('notepad', owner)).toBe(true)
    await f.store.write('workbuddy', owner, endpoint, apiKey)
    fs.writeFileSync(f.recordPath(), 'not json', 'utf8')
    expect(f.store.recorded('workbuddy', owner)).toBe(true)
  })

  it.each(['workbuddy', 'opencode', 'claudeDesktop'] as const)('persists %s ownership across store reconstruction without plaintext credentials or owner', async (tool) => {
    const f = fixture()
    expect(f.store.matches(tool, owner, endpoint, apiKey)).toBe(false)
    expect(fs.existsSync(f.directory)).toBe(false)
    await f.store.write(tool, owner, endpoint, apiKey)
    expect(new ExternalClientOwnershipStore(f.directory).matches(tool, owner, endpoint, apiKey)).toBe(true)
    const filenames = fs.readdirSync(f.directory)
    expect(filenames).toHaveLength(1)
    expect(filenames[0]).toMatch(/^[a-f0-9]{64}\.json$/)
    const raw = fs.readFileSync(f.recordPath(), 'utf8')
    expect(JSON.parse(raw)).toEqual({ version: 1, tool, identity: expect.stringMatching(/^[a-f0-9]{64}$/) })
    for (const secret of [owner, apiKey, endpoint, '100000007']) {
      expect(raw).not.toContain(secret)
      expect(filenames.join('')).not.toContain(secret)
    }
    expect(raw.charCodeAt(0)).not.toBe(0xfeff)
  })

  it('separates tools, same-site accounts and cross-site accounts even when they share a credential', async () => {
    const f = fixture()
    await f.store.write('workbuddy', owner, endpoint, apiKey)
    expect(f.store.matches('workbuddy', 'solov:100000008', endpoint, apiKey)).toBe(false)
    expect(f.store.matches('workbuddy', 'solov-api:100000007', endpoint, apiKey)).toBe(false)
    expect(f.store.matches('opencode', owner, endpoint, apiKey)).toBe(false)
    await f.store.write('opencode', owner, endpoint, apiKey)
    await f.store.write('workbuddy', 'solov:100000008', endpoint, apiKey)
    expect(fs.readdirSync(f.directory)).toHaveLength(3)
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(true)
    expect(f.store.matches('workbuddy', 'solov:100000008', endpoint, apiKey)).toBe(true)
    expect(f.store.matches('opencode', owner, endpoint, apiKey)).toBe(true)
  })

  it('normalizes harmless URL differences while keeping credentials, schemes, hosts and API paths distinct', async () => {
    const f = fixture()
    await f.store.write('workbuddy', owner, ' HTTPS://XM.SOLOV.CC:443/v1/// ', apiKey)
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(true)
    for (const url of ['http://xm.solov.cc/v1', 'https://api.solov.cc/v1', 'https://xm.solov.cc/v2', 'https://xm.solov.cc/v1/chat/completions']) {
      expect(f.store.matches('workbuddy', owner, url, apiKey)).toBe(false)
    }
    expect(f.store.matches('workbuddy', owner, endpoint, 'sk-another-key')).toBe(false)
  })

  it('retains only the latest explicit credential for each account and tool', async () => {
    const f = fixture()
    await f.store.write('workbuddy', owner, endpoint, apiKey)
    await f.store.write('workbuddy', owner, endpoint, 'sk-rotated-test-secret')
    expect(fs.readdirSync(f.directory)).toHaveLength(1)
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(false)
    expect(f.store.matches('workbuddy', owner, endpoint, 'sk-rotated-test-secret')).toBe(true)
    await f.store.write('workbuddy', owner, 'https://api.solov.cc/v1', 'sk-rotated-test-secret')
    expect(fs.readdirSync(f.directory)).toHaveLength(1)
    expect(f.store.matches('workbuddy', owner, endpoint, 'sk-rotated-test-secret')).toBe(false)
    expect(f.store.matches('workbuddy', owner, 'https://api.solov.cc/v1', 'sk-rotated-test-secret')).toBe(true)
  })

  it.each(['{broken', 'null', '[]', '"text"', '{}', 'x'.repeat(4097)])('treats missing or corrupt records as unowned without modifying them (%#)', async (corrupt) => {
    const f = fixture()
    await f.store.write('workbuddy', owner, endpoint, apiKey)
    const file = f.recordPath()
    fs.writeFileSync(file, corrupt, 'utf8')
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(corrupt)
    fs.unlinkSync(file)
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(false)
    expect(fs.readdirSync(f.directory)).toEqual([])
  })

  it.each([{ version: 2 }, { tool: 'opencode' }, { identity: '' }, { identity: 1 }])('rejects incompatible ownership metadata: %j', async (change) => {
    const f = fixture()
    await f.store.write('workbuddy', owner, endpoint, apiKey)
    const file = f.recordPath()
    const record = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...record, ...change }), 'utf8')
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(false)
  })

  it.each([
    { owner: null }, { owner: '' }, { owner: '   ' }, { owner: ` ${owner}` }, { owner: 'bad\nowner' }, { owner: 'a'.repeat(1025) },
    { tool: 'unknown' }, { tool: '../workbuddy' }, { apiKey: '' }, { apiKey: '   ' }, { apiKey: 'bad\nkey' }, { apiKey: 'k'.repeat(16385) },
    { baseUrl: '' }, { baseUrl: 'not a url' }, { baseUrl: 'file:///tmp/config' }, { baseUrl: 'https://user:password@example.test/v1' },
    { baseUrl: 'https://example.test/v1?api_key=secret' }, { baseUrl: 'https://example.test/v1#secret' }, { baseUrl: 'https://example.test/\npath' },
  ])('fails closed for invalid input before creating files (%#)', async (overrides) => {
    const f = fixture()
    const value = { tool: 'workbuddy', owner, baseUrl: endpoint, apiKey, ...overrides }
    expect(f.store.matches(value.tool as ExternalToolId, value.owner, value.baseUrl, value.apiKey)).toBe(false)
    await expect(f.store.write(value.tool as ExternalToolId, value.owner as string, value.baseUrl, value.apiKey)).rejects.toThrow('参数无效')
    expect(fs.readdirSync(f.root)).toEqual([])
  })

  it('remembers where the key came from and keeps it when the same configuration moves (#1113)', async () => {
    const f = fixture()
    await f.store.write('claudeDesktop', owner, endpoint, apiKey, 'manual')
    expect(f.store.inspect('claudeDesktop', owner, endpoint, apiKey)).toEqual({ source: 'manual' })
    expect(f.store.inspect('claudeDesktop', owner, endpoint, 'sk-another-key')).toBeNull()
    await f.store.rewrite('claudeDesktop', owner, 'https://xm-direct.solov.cc/v1', apiKey)
    expect(f.store.matches('claudeDesktop', owner, endpoint, apiKey)).toBe(false)
    expect(f.store.inspect('claudeDesktop', owner, 'https://xm-direct.solov.cc/v1', apiKey)).toEqual({ source: 'manual' })
    expect(fs.readFileSync(f.recordPath(), 'utf8')).not.toContain(apiKey)

    // 0.2.20 以前写的没记来源：认得出归属，来源是空的。
    await f.store.write('claudeDesktop', owner, endpoint, apiKey)
    expect(f.store.inspect('claudeDesktop', owner, endpoint, apiKey)).toEqual({})
    await f.store.rewrite('claudeDesktop', owner, endpoint, 'sk-rotated-test-secret')
    expect(f.store.inspect('claudeDesktop', owner, endpoint, 'sk-rotated-test-secret')).toEqual({})
  })

  it('accepts both keys while a key change is staged and only the new one once it is recorded', async () => {
    const f = fixture()
    const nextKey = 'sk-rotated-test-secret'
    await f.store.write('claudeDesktop', owner, endpoint, apiKey, 'configured')
    await f.store.stageKey('claudeDesktop', owner, endpoint, apiKey, nextKey)
    expect(f.store.inspect('claudeDesktop', owner, endpoint, apiKey)).toEqual({ source: 'configured' })
    expect(f.store.inspect('claudeDesktop', owner, endpoint, nextKey)).toEqual({ source: 'configured' })
    expect(fs.readFileSync(f.recordPath(), 'utf8')).not.toContain(nextKey)
    await f.store.rewrite('claudeDesktop', owner, endpoint, nextKey)
    expect(f.store.matches('claudeDesktop', owner, endpoint, apiKey)).toBe(false)
    expect(f.store.inspect('claudeDesktop', owner, endpoint, nextKey)).toEqual({ source: 'configured' })
  })

  it('refuses to stage a key change for a configuration it does not own', async () => {
    const f = fixture()
    await f.store.write('claudeDesktop', owner, endpoint, apiKey)
    const before = fs.readFileSync(f.recordPath(), 'utf8')
    await expect(f.store.stageKey('claudeDesktop', owner, endpoint, 'sk-hand-edited', 'sk-next')).rejects.toThrow('归属已变化')
    await expect(f.store.stageKey('claudeDesktop', 'solov:100000008', endpoint, apiKey, 'sk-next')).rejects.toThrow('归属已变化')
    expect(fs.readFileSync(f.recordPath(), 'utf8')).toBe(before)
  })

  it('ignores an unknown recorded source without disowning the configuration', async () => {
    const f = fixture()
    await f.store.write('claudeDesktop', owner, endpoint, apiKey, 'manual')
    const record = JSON.parse(fs.readFileSync(f.recordPath(), 'utf8'))
    fs.writeFileSync(f.recordPath(), JSON.stringify({ ...record, source: 'robot' }), 'utf8')
    expect(f.store.inspect('claudeDesktop', owner, endpoint, apiKey)).toEqual({})
  })

  it('refuses hard-linked ownership records for reads and writes', async () => {
    const f = fixture()
    await f.store.write('workbuddy', owner, endpoint, apiKey)
    const file = f.recordPath()
    const copy = path.join(f.root, 'linked.json')
    const original = fs.readFileSync(file, 'utf8')
    fs.linkSync(file, copy)
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(false)
    await expect(f.store.write('workbuddy', owner, endpoint, 'sk-replacement')).rejects.toThrow('单链接普通文件')
    expect(fs.readFileSync(copy, 'utf8')).toBe(original)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('refuses directory links without reading or writing an outside ownership store', async () => {
    const f = fixture()
    const outside = path.join(f.root, 'outside')
    const outsideStore = new ExternalClientOwnershipStore(outside)
    await outsideStore.write('workbuddy', owner, endpoint, apiKey)
    const before = fs.readdirSync(outside).map((name) => [name, fs.readFileSync(path.join(outside, name), 'utf8')])
    fs.symlinkSync(outside, f.directory, process.platform === 'win32' ? 'junction' : 'dir')
    expect(f.store.matches('workbuddy', owner, endpoint, apiKey)).toBe(false)
    await expect(f.store.write('workbuddy', owner, endpoint, 'sk-replacement')).rejects.toThrow(/符号链接|目录联接/)
    expect(fs.readdirSync(outside).map((name) => [name, fs.readFileSync(path.join(outside, name), 'utf8')])).toEqual(before)
  })
})
