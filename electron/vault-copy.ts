import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { readBoundedFileDigest } from './bounded-file'
import { accountRealms, realmForExplicitSite, requireRealmUserId } from './realm-account'
import { assertNoReparseComponents, assertSafeDataFile, findReparseComponent, writeAtomicSafeBinaryFile } from './safe-local-data'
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

function location(directory: string): string {
  const stat = fs.lstatSync(directory, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('副本位置必须是普通目录')
  return stat.dev + ':' + stat.ino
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
  for (const original of [context.userData, context.legacyOutputRoot]) {
    const value = fs.existsSync(original) ? fs.realpathSync.native(original) : path.resolve(original)
    if (contains(canonical, value) || contains(value, canonical)) throw new Error('副本位置与原数据重叠')
  }
  const owner = path.join(root, realm, 'user-' + user)
  const copyId = randomUUID()
  const relative = 'copies/v1/' + copyId
  const destination = path.join(owner, relative)
  assertOriginal(owner)
  const directories = new Map([[root, location(root)], [owner, location(owner)]])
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
      const validate = () => { check(); lock.assertHeld() }
      function directory(folder: string, fresh = false) {
        validate()
        assertOriginal(folder)
        if (fresh || !fs.existsSync(folder)) fs.mkdirSync(folder, { mode: 0o700 })
        assertOriginal(folder)
        deepest = folder
        const id = location(folder)
        if (id.split(':')[0] !== directories.get(root)!.split(':')[0]) throw new Error('副本卷已变更')
        directories.set(folder, id)
      }
      directory(path.join(owner, 'copies'))
      directory(path.join(owner, 'copies', 'v1'))
      directory(destination, true)
      if (payload.files.length) directory(path.join(destination, 'assets'), true)

      const proofs = new Map<string, string>()
      const files = []
      for (const file of [...payload.files, { path: 'copy.json', bytes: content }]) {
        validate()
        const final = path.join(destination, file.path)
        const part = path.join(path.dirname(final), '.' + randomUUID() + '.part')
        const beforeReplace = () => {
          validate()
          assertOriginal(part)
          if (assertSafeDataFile(part, label) || assertSafeDataFile(final, label)) throw new Error('副本位置已占用')
        }
        beforeReplace()
        const sha256 = createHash('sha256').update(file.bytes).digest('hex')
        await writeAtomicSafeBinaryFile(part, file.bytes, label, { beforeReplace })
        validate()
        const staged = fileProof(part)
        // Same-directory, create-if-absent commit. rename could overwrite an
        // unrelated file. Unsupported filesystems fail closed. No catalogue
        // reader can see this copy until every file is single-link again.
        fs.linkSync(part, final)
        fs.unlinkSync(part)
        const proof = fileProof(final)
        if (proof.identity !== staged.identity) throw new Error('副本文件身份校验失败')
        const digest = await readBoundedFileDigest(final, file.bytes.length, label, 0, {
          originalPath: true, assertCurrent() { context.assertCurrent(); lock.assertHeld() },
        })
        validate()
        if (digest.size !== file.bytes.length || digest.sha256 !== sha256 || proof.snapshot !== fileProof(final).snapshot) {
          throw new Error('副本写入校验失败')
        }
        proofs.set(final, proof.snapshot)
        files.push({ path: file.path, bytes: file.bytes.length, sha256 })
      }
      const body = files.pop()!
      const record = {
        copyId, relativePath: relative + '/copy.json', bytes: body.bytes, sha256: body.sha256, assets: files,
      }
      validate()
      for (const [file, proof] of proofs) {
        if (proof !== fileProof(file).snapshot) throw new Error('副本内容已更改')
      }
      validate()
      if (lock.register(record) !== true) throw new Error('副本登记未确认')
      return record
    })
  }
  return { destination, copyId, check, publish }
}

function fileProof(file: string) {
  assertOriginal(file)
  const stat = fs.lstatSync(file, { bigint: true })
  if (stat.nlink !== 1n || !stat.isFile() || stat.isSymbolicLink()) throw new Error('副本不是单链接普通文件')
  const identity = [stat.dev, stat.ino, stat.size].join(':')
  return { identity, snapshot: [identity, stat.mtimeNs, stat.ctimeNs].join(':') }
}
