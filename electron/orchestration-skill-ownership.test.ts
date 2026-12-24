import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installOrchestrationSkill as install, uninstallOrchestrationSkill as uninstall, type OrchestrationSkillInput,
} from './orchestration-skill-ownership'
import { setRelocatedFolderPolicy } from './relocated-folders'

const roots: string[] = []
const content = '---\nname: orchestration\n---\n测试内容\r\n'
const owner = { realmId: 'xm-account', userId: '71' } as const

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-skill-owner-')))
  roots.push(root)
  const userDataPath = path.join(root, 'userData')
  const skillsDirectory = path.join(root, 'skills')
  const dir = path.join(skillsDirectory, 'orchestration')
  const file = path.join(dir, 'SKILL.md')
  const input: OrchestrationSkillInput = {
    userDataPath, skillsDirectory, toolId: 'codex', sourceId: 'bundled-v1', content, owner,
    l2Authorized: true, isCurrent: () => true,
  }
  const records = path.join(userDataPath, 'orchestration-skills', 'v1')
  const receipt = () => {
    const files = fs.readdirSync(records)
    expect(files).toHaveLength(1)
    return path.join(records, files[0])
  }
  return { root, input, file, dir, records, receipt }
}

function harnessFixture() {
  const { root, input, records, receipt } = fixture()
  function profile(userId: string) {
    const sourceId = 'xingmang-account'
    const skillsDirectory = path.join(input.userDataPath, 'orca', owner.realmId, 'user-' + userId, 'harness', sourceId, 'skills')
    return { ...input, owner: { ...owner, userId }, toolId: 'dsh', sourceId, skillsDirectory }
  }
  const original = profile(owner.userId)
  const file = path.join(original.skillsDirectory, 'orchestration', 'SKILL.md')
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  const legacy = path.join(records, digest('dsh') + '.json')
  // Reconstruct the old one-per-tool receipt, including the exact file and receipt identities.
  function useLegacyReceipt() {
    const current = receipt()
    if (current !== legacy) fs.renameSync(current, legacy)
    const record = JSON.parse(fs.readFileSync(legacy, 'utf8'))
    fs.writeFileSync(legacy, JSON.stringify({ ...record, receiptPathHash: digest(legacy) }))
    return current
  }
  return { original, other: profile('72'), file, legacy, useLegacyReceipt }
}

afterEach(() => {
  vi.restoreAllMocks()
  setRelocatedFolderPolicy(null)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('Orchestration skill ownership', () => {
  it('recognizes a verified legacy DSH receipt without claiming it for another profile', async () => {
    const { original, other, legacy, file, useLegacyReceipt } = harnessFixture()
    expect(await install(original)).toEqual({ status: 'installed' })
    useLegacyReceipt()
    const bytes = fs.readFileSync(legacy)
    expect(await install(other)).toEqual({ status: 'installed' })
    expect(await install(original)).toEqual({ status: 'already-installed' })
    expect(await uninstall(other)).toEqual({ status: 'uninstalled' })
    expect(fs.readFileSync(legacy)).toEqual(bytes)
    expect(await uninstall(original)).toEqual({ status: 'uninstalled' })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(legacy)).toBe(false)
  })

  it('preserves a legacy DSH installation on conflicting records or a missing original', async () => {
    const { original, file, legacy, useLegacyReceipt } = harnessFixture()
    await install(original)
    const current = useLegacyReceipt()
    const bytes = fs.readFileSync(legacy)
    expect(current).not.toBe(legacy)
    fs.writeFileSync(current, 'another receipt')
    expect(await uninstall(original)).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.readFileSync(current, 'utf8')).toBe('another receipt')
    fs.unlinkSync(current)
    fs.unlinkSync(file)
    fs.rmdirSync(path.dirname(file))
    expect(await install(original)).toEqual({ status: 'preserved' })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(legacy)).toEqual(bytes)
  })

  it('does not ignore ambiguous legacy DSH bindings when the original directory is missing', async () => {
    const { original, file, legacy, useLegacyReceipt } = harnessFixture()
    await install(original)
    useLegacyReceipt()
    const old = fs.readFileSync(legacy, 'utf8')
    // A second pair of fields must not disguise this receipt as another account's.
    const duplicate = old.slice(0, -1) + ',"ownerHash":"' + '0'.repeat(64) + '","destinationHash":"' + '0'.repeat(64) + '"}'
    fs.writeFileSync(legacy, duplicate)
    fs.unlinkSync(file)
    fs.rmdirSync(path.dirname(file))
    expect(await install(original)).toEqual({ status: 'preserved' })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(legacy, 'utf8')).toBe(duplicate)
  })

  it('rolls back an isolated install if a conflicting legacy installer publishes in the meantime', async () => {
    const { original, file, legacy } = harnessFixture()
    const link = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      link(from, to)
      if (path.dirname(String(to)) === path.dirname(legacy)) fs.writeFileSync(legacy, 'other installer')
    })
    expect(await install(original)).toEqual({ status: 'preserved' })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readdirSync(path.dirname(legacy))).toEqual([path.basename(legacy)])
    expect(fs.readFileSync(legacy, 'utf8')).toBe('other installer')
  })

  it('keeps a single outstanding receipt for shared DSH locations and other tools', async () => {
    for (const toolId of ['dsh', 'codex']) {
      const { root, input } = fixture()
      const shared = { ...input, toolId, sourceId: 'xingmang-account' }
      expect(await install(shared)).toEqual({ status: 'installed' })
      const moved = {
        ...shared, owner: { ...owner, userId: '72' }, sourceId: 'customer-own-credential',
        skillsDirectory: path.join(root, 'moved'),
      }
      expect(await install(moved)).toEqual({ status: 'preserved' })
      expect(await uninstall(moved)).toEqual({ status: 'preserved' })
      expect(fs.existsSync(moved.skillsDirectory)).toBe(false)
      expect(await uninstall(shared)).toEqual({ status: 'uninstalled' })
    }
  })

  it('requires a current L2 lease before touching either root and fails closed on invalid bindings', async () => {
    const { root, input } = fixture()
    for (const operation of [install, uninstall]) {
      for (const override of [
        { l2Authorized: false }, { isCurrent: () => false }, { isCurrent: () => { throw new Error(root) } },
      ]) {
        expect(await operation({ ...input, ...override })).toStrictEqual({ status: 'denied' })
      }
      for (const override of [
        { owner: { ...owner, userId: '007' } }, { toolId: '../codex' }, { sourceId: '' },
        { sourceId: 'bad\0source' }, { content: '' }, { content: 'x'.repeat(1024 * 1024 + 1) },
        { skillsDirectory: 'relative' }, { userDataPath: 'relative' }, { skillsDirectory: input.userDataPath },
        { userDataPath: path.join(input.skillsDirectory, 'orchestration') },
        { skillsDirectory: path.join(root, 'inside') + path.sep + '..' + path.sep + 'outside' },
      ]) {
        expect((await operation({ ...input, ...override })).status).toBe('failed')
      }
    }
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('creates the receipt only for its own exclusive install, can reopen it and removes no sibling files', async () => {
    const { root, input, receipt, file, dir, records } = fixture()
    expect(await uninstall(input)).toEqual({ status: 'absent' })
    expect(fs.readdirSync(root)).toEqual([])
    expect(await install(input)).toStrictEqual({ status: 'installed' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.readdirSync(dir)).toEqual(['SKILL.md'])
    const metadata = fs.readFileSync(receipt(), 'utf8')
    expect(metadata).toContain(createHash('sha256').update(content).digest('hex'))
    expect(metadata).not.toContain(content)
    expect(metadata).not.toContain('测试内容')
    expect(metadata).not.toContain('bundled-v1')
    expect(metadata).not.toContain('userData')
    const extra = path.join(dir, 'notes.txt')
    fs.writeFileSync(extra, 'customer')
    expect(await install({ ...input })).toEqual({ status: 'already-installed' })
    expect(fs.readFileSync(receipt(), 'utf8')).toBe(metadata)
    expect(await uninstall({ ...input })).toStrictEqual({ status: 'uninstalled' })
    expect(fs.readdirSync(dir)).toEqual(['notes.txt'])
    expect(fs.readFileSync(extra, 'utf8')).toBe('customer')
    expect(fs.readdirSync(records)).toEqual([])
  })

  it('allows only one creator and a fresh installation after complete removal', async () => {
    const { input, file, dir } = fixture()
    const second = { ...input, owner: { ...owner, userId: '72' } }
    expect(await Promise.all([install(input), install(second)])).toEqual([{ status: 'installed' }, { status: 'preserved' }])
    expect(await uninstall(second)).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(await uninstall(input)).toEqual({ status: 'uninstalled' })
    expect(fs.existsSync(dir)).toBe(false)
    expect(await install(second)).toEqual({ status: 'installed' })
  })

  it('never claims a pre-existing directory or file, even with identical bytes', async () => {
    const { input, file, dir } = fixture()
    fs.mkdirSync(dir, { recursive: true })
    expect(await install(input)).toEqual({ status: 'preserved' })
    for (const original of [content, 'customer version']) {
      fs.writeFileSync(file, original)
      for (const operation of [install, uninstall]) {
        expect(await operation(input)).toEqual({ status: 'preserved' })
        expect(fs.readFileSync(file, 'utf8')).toBe(original)
      }
    }
    expect(fs.existsSync(input.userDataPath)).toBe(false)
  })

  it('binds every decision to the original realm, account, tool, absolute path, source and exact text', async () => {
    const { root, input, file, receipt } = fixture()
    expect(await install(input)).toEqual({ status: 'installed' })
    const bytes = fs.readFileSync(receipt())
    const moved = path.join(root, 'other-skills')
    for (const operation of [install, uninstall]) {
      for (const override of [
        { owner: { realmId: 'api-account' as const, userId: owner.userId } }, { owner: { ...owner, userId: '72' } },
        { toolId: 'claude' }, { content: content.replace('\r\n', '\n') },
        { sourceId: undefined }, { sourceId: 'other' }, { skillsDirectory: moved },
      ]) {
        expect(await operation({ ...input, ...override })).toEqual({ status: 'preserved' })
      }
      expect(await operation({ ...input, l2Authorized: false })).toEqual({ status: 'denied' })
      expect(await operation({ ...input, isCurrent: () => false })).toEqual({ status: 'denied' })
    }
    expect(fs.existsSync(moved)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.readFileSync(receipt())).toEqual(bytes)
  })

  it('preserves renamed and recreated files or directories, including a byte-for-byte replacement', async () => {
    const { root, input, file, dir } = fixture()
    await install(input)
    const original = path.join(root, 'original')
    fs.renameSync(file, original)
    expect(await install(input)).toEqual({ status: 'preserved' })
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
    fs.writeFileSync(file, content)
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    fs.renameSync(dir, path.join(root, 'old-directory'))
    fs.mkdirSync(dir)
    fs.renameSync(original, file)
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
  })

  it('never infers ownership from missing, copied, malformed, oversized or extended records', async () => {
    const { root, input, file, receipt } = fixture()
    await install(input)
    const record = receipt()
    const backup = path.join(root, 'saved')
    fs.renameSync(record, backup)
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
    for (const text of [fs.readFileSync(backup, 'utf8'), '{', 'x'.repeat(65537), '{"version":1}']) {
      fs.writeFileSync(record, text)
      expect(await install(input)).toEqual({ status: 'preserved' })
      expect(await uninstall(input)).toEqual({ status: 'preserved' })
      expect(fs.readFileSync(record, 'utf8')).toBe(text)
    }
    fs.unlinkSync(record)
    fs.renameSync(backup, record)
    fs.appendFileSync(record, '\n')
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
  })

  it('refuses a moved private store even when both files keep their exact identities', async () => {
    const { root, input, file } = fixture()
    const userDataPath = path.join(root, 'relocated')
    await install(input)
    fs.renameSync(input.userDataPath, userDataPath)
    expect(await uninstall({ ...input, userDataPath })).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
  })

  it('refuses directory redirects on either side even with a broad relocation policy', async () => {
    for (const target of ['skills', 'child', 'data']) {
      const { root, input, dir } = fixture()
      const outside = path.join(root, 'outside')
      fs.mkdirSync(outside)
      if (target === 'child') fs.mkdirSync(input.skillsDirectory)
      const redirect = target === 'data' ? input.userDataPath : target === 'skills' ? input.skillsDirectory : dir
      fs.symlinkSync(outside, redirect, 'junction')
      setRelocatedFolderPolicy({ homeDirectories: [root], acceptsTarget: () => true })
      expect(await install(input)).toEqual({ status: 'preserved' })
      expect(await uninstall(input)).toEqual({ status: 'preserved' })
      expect(fs.readdirSync(outside)).toEqual([])
    }
  })

  it('leaves hard-linked skills and private receipts untouched', async () => {
    for (const subject of ['file', 'receipt']) {
      const { root, input, file, receipt } = fixture()
      await install(input)
      const link = path.join(root, 'link')
      const source = subject === 'file' ? file : receipt()
      fs.linkSync(source, link)
      const previous = fs.readFileSync(link)
      expect(await install(input)).toEqual({ status: 'preserved' })
      expect(await uninstall(input)).toEqual({ status: 'preserved' })
      expect(fs.readFileSync(file, 'utf8')).toBe(content)
      expect(fs.readFileSync(source)).toEqual(previous)
      expect(fs.readFileSync(link)).toEqual(previous)
    }
  })

  it('rolls back a revoked installation and a revoked removal without losing ownership', async () => {
    const { input, file, records, receipt } = fixture()
    expect(await install({ ...input, isCurrent: () => !fs.existsSync(file) })).toEqual({ status: 'denied' })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.existsSync(records) ? fs.readdirSync(records) : []).toEqual([])
    expect(await install(input)).toEqual({ status: 'installed' })
    const record = receipt()
    const data = fs.readFileSync(record)
    expect(await uninstall({ ...input, isCurrent: () => fs.existsSync(record) })).toEqual({ status: 'denied' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.readFileSync(record)).toEqual(data)
    expect(await uninstall(input)).toEqual({ status: 'uninstalled' })
  })

  it('does not replace a customer file created at the final install step', async () => {
    const { input, file, records } = fixture()
    const link = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
      if (target === file) fs.writeFileSync(file, content)
      link(source, target)
    })
    expect(await install(input)).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.existsSync(records) ? fs.readdirSync(records) : []).toEqual([])
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
  })

  it('never takes over a receipt won by another installer at the final step', async () => {
    const { input, records, receipt, file } = fixture()
    const link = fs.linkSync
    vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
      if (path.dirname(String(target)) === records) fs.writeFileSync(target, 'other installer')
      link(source, target)
    })
    expect(await install(input)).toEqual({ status: 'preserved' })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(receipt(), 'utf8')).toBe('other installer')
  })

  it('rolls back its own file, never a replacement, if publishing the receipt fails', async () => {
    for (const replaced of [false, true]) {
      const { input, file, records } = fixture()
      const link = fs.linkSync
      vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
        if (path.dirname(String(target)) === records) {
          if (replaced) {
            fs.renameSync(file, file + '.old')
            fs.writeFileSync(file, content)
          }
          throw new Error('simulated I/O failure')
        }
        link(source, target)
      })
      expect((await install(input)).status).not.toBe('installed')
      expect(fs.existsSync(file)).toBe(replaced)
      expect(fs.readdirSync(records)).toEqual([])
      vi.restoreAllMocks()
    }
  })

  it('leaves no unrecorded public skill when a publish acknowledgement is lost', async () => {
    for (const phase of ['link', 'unlink']) {
      const { input, file, dir } = fixture()
      const link = fs.linkSync
      const unlink = fs.unlinkSync
      let staging = ''
      vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
        link(source, target)
        if (target === file) {
          staging = String(source)
          if (phase === 'link') throw new Error('lost link acknowledgement')
        }
      })
      vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
        unlink(target)
        if (phase === 'unlink' && target === staging) throw new Error('lost unlink acknowledgement')
      })
      const result = await install(input)
      expect(staging).not.toBe('')
      expect(fs.existsSync(staging)).toBe(false)
      if (phase === 'link') {
        expect(result).toEqual({ status: 'failed' })
        expect(fs.existsSync(dir)).toBe(false)
      } else {
        expect(result).toEqual({ status: 'installed' })
        expect(await uninstall(input)).toEqual({ status: 'uninstalled' })
      }
      vi.restoreAllMocks()
    }
  })

  it('puts a concurrent same-byte replacement back after an uninstall rename race', async () => {
    const { input, file } = fixture()
    await install(input)
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementationOnce((source, target) => {
      expect(source).toBe(file)
      rename(source, file + '.old')
      fs.writeFileSync(file, content)
      rename(source, target)
    })
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.readFileSync(file + '.old', 'utf8')).toBe(content)
    expect(await uninstall(input)).toEqual({ status: 'preserved' })
  })

  it('never restores over a customer save during a failed uninstall', async () => {
    const { input, file, receipt } = fixture()
    await install(input)
    const record = receipt()
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (source === record) {
        fs.writeFileSync(file, 'saved concurrently')
        throw new Error('simulated failure')
      }
      rename(source, target)
    })
    expect((await uninstall(input)).status).not.toBe('uninstalled')
    expect(fs.readFileSync(file, 'utf8')).toBe('saved concurrently')
    expect(fs.existsSync(record)).toBe(true)
  })

  it('recovers the original pair when a rename succeeds but its acknowledgement fails', async () => {
    const { input, file, receipt } = fixture()
    await install(input)
    const record = receipt()
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      rename(source, target)
      if (source === record) throw new Error('lost acknowledgement')
    })
    expect(await uninstall(input)).toEqual({ status: 'failed' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.existsSync(record)).toBe(true)
    expect(await install(input)).toEqual({ status: 'already-installed' })
  })

  it('restores both files if the quarantined skill cannot be removed', async () => {
    const { input, file, receipt } = fixture()
    await install(input)
    const record = receipt()
    vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('busy') })
    expect(await uninstall(input)).toEqual({ status: 'failed' })
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.existsSync(record)).toBe(true)
    expect(await uninstall(input)).toEqual({ status: 'uninstalled' })
  })

  it('never promotes an unrelated file from a replaced rollback slot into an active skill', async () => {
    const { root, input, file, receipt } = fixture()
    await install(input)
    const record = receipt()
    let backup = ''
    const rename = fs.renameSync
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (source === record) {
        rename(backup, path.join(root, 'saved'))
        fs.writeFileSync(backup, 'unrelated replacement')
        throw new Error('simulated failure')
      }
      rename(source, target)
      if (source === file) backup = String(target)
    })
    expect(await uninstall(input)).toEqual({ status: 'failed' })
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.readFileSync(backup, 'utf8')).toBe('unrelated replacement')
    expect(fs.readFileSync(path.join(root, 'saved'), 'utf8')).toBe(content)
  })

  it('preserves arbitrary user edits with random inputs, including invalid UTF-8', async () => {
    const { input, file, receipt } = fixture()
    await install(input)
    const record = fs.readFileSync(receipt())
    await fc.assert(fc.asyncProperty(fc.uint8Array({ maxLength: 512 }), async (data) => {
      fs.writeFileSync(file, data)
      expect(await uninstall(input)).toEqual({ status: 'preserved' })
      expect(fs.readFileSync(file)).toEqual(Buffer.from(data))
      expect(fs.readFileSync(receipt())).toEqual(record)
    }), { numRuns: 20 })
  })
})
