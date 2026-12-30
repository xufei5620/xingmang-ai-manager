import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dialog, type BrowserWindow, type SaveDialogOptions } from 'electron'
import { DEFAULT_MAXIMUM_IMAGE_BYTES } from '../../ai-asset-store'
import { DEFAULT_MAXIMUM_VIDEO_BYTES } from '../../ai-video-asset-store'
import { readBoundedFileDigest } from '../../bounded-file'
import { resolveRealmDataRoots } from '../../realm-data-roots'
import { assertRecoveryPath, publishRecoveryFile } from '../../recovery-files'
import { contains, guardRecoveryFile, localVolumes, mapVolumes } from '../../recovery-media-root'
import { localPathPresentSync, unlinkWithTransientRetrySync } from '../../safe-local-data'
import type { VaultAsset } from '../../vault-assets'
import type { VaultContext } from '../../vault-context'

function invalid(): never {
  throw new Error('请选择本机上的其他位置和新文件名')
}

async function pinDestination(context: VaultContext, file: string, extension: string) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file || /^[\\/]{2}/.test(file)
    || path.extname(file).toLowerCase() !== '.' + extension || /^xingmang-[a-z0-9_-]{43}\./i.test(path.basename(file))) invalid()
  const directory = path.dirname(file)
  const roots = resolveRealmDataRoots(context.userData, context.identity.realmId)
  const outputs = [context.legacyOutputRoot, ...(context.legacyOutputRoots ?? [])]
  // Both realms share the same legacy base. Custom canvas workspaces keep
  // their originals under assets/user-N or assets/realms/api-account/user-N.
  if (contains(context.userData, file) || outputs.some(root => contains(roots.sharedAssetOutputDirectory(root), file))
    || /[\\/](?:星芒画布|XingmangAI|assets[\\/](?:realms[\\/]api-account[\\/])?user-\d+|(?:xm|api)-account[\\/]user-\d+)(?:[\\/]|$)/i.test(directory)) invalid()

  // Do not touch a mapped share even to discover its device number.
  const volumes = await localVolumes({}, context.userData)
  context.assertCurrent()
  const mount = volumes.mounts.find(root => contains(root, file))
  if (!mount || volumes.blocked.some(root => contains(root, file))) invalid()
  assertRecoveryPath(file)
  if (localPathPresentSync(file)) invalid()
  const parent = fs.lstatSync(directory, { bigint: true })
  if (!parent.isDirectory() || !parent.ino || mapVolumes(volumes, context.userData).get(String(parent.dev)) !== mount) invalid()
  return () => {
    const now = fs.lstatSync(directory, { bigint: true })
    if (!now.isDirectory() || now.dev !== parent.dev || now.ino !== parent.ino || now.birthtimeNs !== parent.birthtimeNs) invalid()
  }
}

async function writeNewFile(context: VaultContext, target: string, asset: VaultAsset) {
  const checkDirectory = await pinDestination(context, target, asset.extension)
  const part = path.join(path.dirname(target), '.' + randomUUID() + '.part')
  context.assertCurrent()
  assertRecoveryPath(part)
  checkDirectory()
  const handle = await fs.promises.open(part, 'wx', 0o600)
  let owned: fs.BigIntStats | undefined
  let unchanged: (() => void) | undefined
  function checkPart() {
    assertRecoveryPath(part)
    checkDirectory()
    const now = fs.lstatSync(part, { bigint: true })
    if (!owned?.ino || !now.isFile() || now.nlink !== 1n || now.dev !== owned.dev
      || now.ino !== owned.ino || now.birthtimeNs !== owned.birthtimeNs) invalid()
    unchanged?.()
  }

  try {
    const hash = createHash('sha256')
    try {
      owned = fs.fstatSync(handle.fd, { bigint: true })
      context.assertCurrent()
      checkPart()
      const chunk = 1024 * 1024
      for (let offset = 0; offset < asset.bytes.length; offset += chunk) {
        context.assertCurrent()
        const opened = fs.fstatSync(handle.fd, { bigint: true })
        if (opened.nlink !== 1n || opened.size !== BigInt(offset)) invalid()
        const bytes = asset.bytes.subarray(offset, offset + chunk)
        hash.update(bytes)
        await handle.writeFile(bytes)
      }
      context.assertCurrent()
      await handle.sync()
    } finally {
      await handle.close()
    }
    context.assertCurrent()
    checkPart()
    unchanged = guardRecoveryFile(part)
    const saved = await readBoundedFileDigest(part, asset.bytes.length, '作品副本', 0, {
      originalPath: true, assertCurrent: () => context.assertCurrent(),
    })
    if (saved.size !== asset.bytes.length || saved.sha256 !== hash.digest('hex')) invalid()
    // An existence check followed by rename can still replace a competing
    // save. The recovery writer checks this lease synchronously before link.
    await publishRecoveryFile(part, target, () => {
      context.assertCurrent()
      checkPart()
    })
  } catch (error) {
    // After a switch, only our own uncommitted single-link file can go.
    try { unlinkWithTransientRetrySync(part, checkPart) } catch { /* Never remove an unverified name. */ }
    throw error
  }
}

export async function saveHistoryMedia(context: VaultContext, asset: VaultAsset, parent: BrowserWindow | null): Promise<boolean> {
  context.assertCurrent()
  const { kind, extension, bytes } = asset
  if (!Buffer.isBuffer(bytes) || !bytes.length) invalid()
  const supported = kind === 'image'
    ? ['png', 'jpg', 'webp'].includes(extension) && bytes.length <= DEFAULT_MAXIMUM_IMAGE_BYTES
    : kind === 'video' && extension === 'mp4' && bytes.length <= DEFAULT_MAXIMUM_VIDEO_BYTES
  if (!supported) invalid()
  const name = kind === 'video' ? '视频' : '图片'
  const options: SaveDialogOptions = {
    title: name + '另存为', defaultPath: '星芒' + name + '.' + extension, filters: [{ name, extensions: [extension] }],
  }
  const result = parent && !parent.isDestroyed() ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
  context.assertCurrent()
  if (result.canceled) return false
  await writeNewFile(context, result.filePath, asset)
  context.assertCurrent()
  return true
}
