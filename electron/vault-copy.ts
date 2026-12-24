import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { readBoundedFileDigest } from './bounded-file'
import { accountRealms, realmForExplicitSite, requireRealmUserId } from './realm-account'
import { assertNoReparseComponents, assertSafeDataFile, findReparseComponent } from './safe-local-data'
import type { VaultContext } from './vault-context'
import type { buildVaultPayload } from './vault-payload'

export interface VaultCopyRecord {
  readonly copyId: string
  readonly relativePath: string
  readonly bytes: number
  readonly sha256: string
  readonly assets: readonly { path: string; bytes: number; sha256: string }[]
}

/** Main-process adapter for the active media root. Do not recreate the
 * shared root registry here. No delegate means no export. */
export interface VaultCopyTarget {
  readonly customRoot: string
  readonly siteId: string
  readonly userId: string
  /** Reject an unverified volume, inactive marker, new generation, read-only
   * root or any overlap with a legacy library, including project bindings. */
  assertActive(): void
  /** Recheck the same generation after acquiring the account's root lock. */
  withLock<T>(work: (lock: {
    assertHeld(): void
    /** Publish atomically or throw before publication. No asynchronous gap
     * between the last validity check and the catalogue's commit point. */
    register(record: VaultCopyRecord): true
  }) => Promise<T>): Promise<T>
}

const label = '历史副本'
const assetPath = /^assets\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.(?:png|jpg|webp|mp4|mp3|wav|ogg|m4a)$/

function assertOriginal(file: string): void {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || /[\0-\x1f]/.test(file)
    || /^(?:[/\\]{2})/.test(file)
    || (process.platform === 'win32' && (!/^[a-z]:\\/i.test(file) || file.slice(2).includes(':')))
    || findReparseComponent(file)) throw new Error('副本位置无效')
  assertNoReparseComponents(file, label)
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

// A missing library can still be under the chosen destination. Expand the
// existing prefix just as we do for the destination (notably Windows 8.3
// names), retaining only the missing tail. Never treat an I/O error or a
// dangling link as evidence that an unrelated directory is safe.
function originalLocation(original: string): string {
  assertOriginal(original)
  let current = original
  for (;;) {
    const stats = fs.lstatSync(current, { throwIfNoEntry: false })
    if (stats) {
      if (!stats.isDirectory()) throw new Error('原数据位置必须是普通目录')
      return path.join(fs.realpathSync.native(current), path.relative(current, original))
    }
    const parent = path.dirname(current)
    if (parent === current) throw new Error('无法核对原数据位置')
    current = parent
  }
}

function location(directory: string): string {
  const stat = fs.lstatSync(directory, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino) throw new Error('副本位置必须是普通目录')
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

/** Capture before the confirmation dialog. Never accept a root from the window. */
export function pinVaultCopy(context: VaultContext, target: VaultCopyTarget) {
  context.assertCurrent()
  const { identity } = context
  const realm = realmForExplicitSite(identity.siteId)
  const user = requireRealmUserId(identity.userId)
  if (identity.realmId !== realm || identity.accountOrigin !== accountRealms[realm].origin
    || target.siteId !== identity.siteId || target.userId !== user) throw new Error('副本账号不匹配')
  const root = target.customRoot
  assertOriginal(root)
  target.assertActive()
  const canonical = fs.realpathSync.native(root)
  for (const original of new Set([context.userData, context.legacyOutputRoot, ...(context.legacyOutputRoots ?? [])])) {
    const value = originalLocation(original)
    if (contains(canonical, value) || contains(value, canonical)) throw new Error('副本位置与原数据重叠')
  }
  const realmDirectory = path.join(root, realm)
  const owner = path.join(realmDirectory, 'user-' + user)
  const copyId = randomUUID()
  const relative = 'copies/v1/' + copyId
  const destination = path.join(owner, relative)
  assertOriginal(owner)
  const directories = new Map([[root, location(root)], [realmDirectory, location(realmDirectory)], [owner, location(owner)]])
  let deepest = owner
  function check() {
    context.assertCurrent()
    if (root !== target.customRoot || target.siteId !== identity.siteId || target.userId !== user) throw new Error('副本目标已变更')
    target.assertActive()
    // All retained directories form one chain. A single full walk catches
    // reparse points. Also pin each component's identity, including Windows
    // paths with multiple possible spellings.
    assertOriginal(deepest)
    for (const [folder, id] of directories) {
      if (location(folder) !== id) throw new Error('副本位置已更改')
    }
  }
  check()
  let used = false
  async function publish(payload: ReturnType<typeof buildVaultPayload>): Promise<VaultCopyRecord> {
    if (used) throw new Error('副本已处理')
    used = true
    check()
    const content = Buffer.from(payload.content)
    if (content.length > 32 * 1024 * 1024 || JSON.parse(payload.content).copyId !== copyId
      || payload.files.length > 64 || payload.files.reduce((total, file) => total + file.bytes.length, 0) > 512 * 1024 * 1024
      || payload.files.some((file) => !assetPath.test(file.path) || !file.bytes.length)) throw new Error('副本内容无效')
    return target.withLock(async (lock) => {
      const validate = () => { lock.assertHeld(); check() }
      const created: string[] = []
      const owned = new Map<string, OwnedFile>()
      let finishLink: (() => void) | undefined
      function directory(folder: string, fresh = false) {
        validate()
        assertOriginal(folder)
        const create = fresh || !fs.existsSync(folder)
        if (create) fs.mkdirSync(folder, { mode: 0o700 })
        assertOriginal(folder)
        const id = location(folder)
        if (id.split(':')[0] !== directories.get(root)!.split(':')[0]) throw new Error('副本卷已变更')
        directories.set(folder, id)
        deepest = folder
        if (create) created.push(folder)
      }

      async function verifyFile(file: string, proof: OwnedFile, action: 'publish' | 'rollback') {
        const digest = await readBoundedFileDigest(file, Math.max(1, proof.bytes), label, 0, {
          originalPath: true, assertCurrent() { context.assertCurrent(); lock.assertHeld() },
        })
        validate()
        if (digest.size !== proof.bytes || digest.sha256 !== proof.sha256 || proof.snapshot !== fileProof(file).snapshot) {
          throw new Error('副本写入校验失败')
        }
        // Returning to an awaiting caller first would leave a microtask gap
        // between the last path/identity check and the destructive operation.
        if (action === 'rollback') fs.unlinkSync(file)
      }

      // Stay inside the same lock. Never enumerate a directory to decide what
      // belongs to us. An unverifiable name or an invalid lease stops cleanup.
      async function rollback() {
        finishLink?.()
        for (const [file, proof] of [...owned].reverse()) {
          validate()
          if (fileProof(file).snapshot !== proof.snapshot) return
          await verifyFile(file, proof, 'rollback')
        }
        for (const folder of created.reverse()) {
          validate()
          fs.rmdirSync(folder)
          directories.delete(folder)
          deepest = path.dirname(folder)
        }
      }

      try {
        directory(path.join(owner, 'copies'))
        directory(path.join(owner, 'copies', 'v1'))
        directory(destination, true)
        if (payload.files.length) directory(path.join(destination, 'assets'), true)

        const files = []
        for (const file of [...payload.files, { path: 'copy.json', bytes: content }]) {
          validate()
          const final = path.join(destination, file.path)
          const part = path.join(path.dirname(final), '.' + randomUUID() + '.part')
          assertOriginal(part)
          if (assertSafeDataFile(part, label) || assertSafeDataFile(final, label)) throw new Error('副本位置已占用')
          await stage(part, file.bytes, owned, validate)
          const staged = owned.get(part)!
          validate()
          if (fileProof(part).snapshot !== staged.snapshot) throw new Error('副本临时文件已更改')
          // Only the exact pair created by our successful link may temporarily
          // have two names. Never read through it. A failed unlink can be
          // retried during rollback only while both names still prove the pair.
          fs.linkSync(part, final)
          const linked = fileProof(final, 2n)
          finishLink = () => {
            validate()
            if (linked.content !== staged.content || fileProof(final, 2n).snapshot !== linked.snapshot
              || fileProof(part, 2n).snapshot !== linked.snapshot) throw new Error('副本链接校验失败')
            fs.unlinkSync(part)
            finishLink = undefined
            owned.delete(part)
            const proof = fileProof(final)
            if (proof.content !== staged.content) throw new Error('副本文件身份校验失败')
            owned.set(final, { ...staged, ...proof })
          }
          finishLink()
          await verifyFile(final, owned.get(final)!, 'publish')
          files.push({ path: file.path, bytes: file.bytes.length, sha256: staged.sha256 })
        }
        const body = files.pop()!
        const record = {
          copyId, relativePath: relative + '/copy.json', bytes: body.bytes, sha256: body.sha256, assets: files,
        }
        validate()
        for (const [file, proof] of owned) {
          if (proof.snapshot !== fileProof(file).snapshot) throw new Error('副本内容已更改')
        }
        validate()
        if (lock.register(record) !== true) throw new Error('副本登记未确认')
        return record
      } catch (error) {
        await rollback().catch(() => undefined)
        throw error
      }
    })
  }
  return { destination, copyId, check, publish }
}

interface OwnedFile {
  readonly bytes: number
  readonly sha256: string
  readonly content: string
  readonly snapshot: string
}

function fileIdentity(stat: fs.BigIntStats, links = 1n): string {
  if (stat.nlink !== links || !stat.isFile() || stat.isSymbolicLink() || !stat.ino) throw new Error('副本文件身份校验失败')
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}

function fileProof(file: string, links = 1n) {
  assertOriginal(file)
  const stat = fs.lstatSync(file, { bigint: true })
  const identity = fileIdentity(stat, links)
  const content = [identity, stat.size, stat.mtimeNs].join(':')
  return { identity, size: stat.size, content, snapshot: [content, stat.ctimeNs].join(':') }
}

// A successful atomic replacement alone does not tell us which inode we
// created. Pin the exclusive handle before writing and account for short
// writes so only a verified prefix can be removed on an I/O failure.
async function stage(part: string, bytes: Buffer, owned: Map<string, OwnedFile>, validate: () => void) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const handle = await fs.promises.open(part, 'wx', 0o600)
  let identity: string | undefined
  let written = 0
  try {
    identity = fileIdentity(await handle.stat({ bigint: true }))
    validate()
    const opened = fileProof(part)
    if (opened.identity !== identity || opened.size !== 0n) throw new Error('副本临时文件已更改')
    while (written < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, written)
      if (!bytesWritten) throw new Error('副本写入不完整')
      written += bytesWritten
    }
    await handle.sync()
  } finally {
    await handle.close()
    if (identity) {
      validate()
      const proof = fileProof(part)
      if (proof.identity !== identity || proof.size !== BigInt(written)) throw new Error('副本临时文件已更改')
      owned.set(part, {
        ...proof, bytes: written,
        sha256: written === bytes.length ? sha256 : createHash('sha256').update(bytes.subarray(0, written)).digest('hex'),
      })
    }
  }
}
