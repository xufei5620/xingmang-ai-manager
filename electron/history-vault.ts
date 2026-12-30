import { maximumCanvasProjectAssets, type ParsedCanvasProjectPackage } from './canvas-project-package'
import type { ActiveIdentity } from './active-identity'
import { readVaultAsset, type VaultAsset } from './vault-assets'
import type { VaultContext, VaultEntry } from './vault-context'
import { inspectVaultConversations, inspectVaultStudio, readVaultConversation, readVaultStudio } from './vault-conversations'
import { pinVaultCopy, type VaultCopyTarget } from './vault-copy'
import { buildVaultPayload } from './vault-payload'
import { inspectVaultAssets, inspectVaultProjects, readVaultProject } from './vault-projects'
import { inspectVaultTasks } from './vault-tasks'

type Kind = Exclude<VaultEntry['kind'], 'task'>
interface VaultSource {
  readonly source: Record<string, unknown>
  readonly assets: readonly VaultAsset[]
}

/** Host-only prompt. Its argument includes the original identity and the
 * exact destination, neither of which should come from a web page. */
export type VaultConfirm = (choice: {
  kind: Kind; title: string; identity: ActiveIdentity; destination: string
}) => Promise<boolean>

async function readSource(context: VaultContext, kind: Kind, id: string): Promise<VaultSource> {
  context.assertCurrent()
  if (kind === 'canvas') {
    const project = await readVaultProject(context, id)
    context.assertCurrent()
    return { source: project.workflow, assets: project.assets }
  }
  if (kind === 'image' || kind === 'video') {
    const asset = await readVaultAsset(context, kind, id)
    context.assertCurrent()
    return { source: { assetId: asset.id }, assets: [asset] }
  }
  const original = kind === 'studio' ? await readVaultStudio(context, id) : await readVaultConversation(context, id)
  context.assertCurrent()
  if (!original || original.assets.length > maximumCanvasProjectAssets) throw new Error('无法导出原记录')
  const assets: VaultAsset[] = []
  let remaining = 512 * 1024 * 1024
  for (const ref of original.assets) {
    const asset = await readVaultAsset(context, ref.kind, ref.assetId, undefined, remaining)
    context.assertCurrent()
    remaining -= asset.bytes.length
    assets.push(asset)
  }
  return { source: JSON.parse(original.content), assets }
}

async function exportOriginal(
  context: VaultContext, target: VaultCopyTarget, confirm: VaultConfirm,
  kind: Kind, title: string, read: () => Promise<VaultSource>,
) {
  const copy = pinVaultCopy(context, target)
  const allowed = await confirm({ kind, title, identity: context.identity, destination: copy.destination })
  copy.check()
  if (allowed !== true) return null
  const { source, assets } = await read()
  copy.check()
  const record = await copy.publish(buildVaultPayload(kind, copy.copyId, source, assets))
  context.assertCurrent()
  return record
}

/** A selection only lives in the originating main-process view. Never use
 * display text, a supplied path or a renderer-supplied owner for export. */
export function createHistoryVault(context: VaultContext) {
  const selectable = new WeakSet<VaultEntry>()
  const pending = new WeakSet<VaultEntry>()
  async function inspect(options: { readonly includeTasks?: boolean } = {}) {
    const entries: VaultEntry[] = []
    const sections = [inspectVaultProjects, inspectVaultAssets, inspectVaultConversations, inspectVaultStudio]
    // 在途记录由恢复流程接管。「我的作品」既不展示它们，也不必逐条读取。
    if (options.includeTasks !== false) sections.push(inspectVaultTasks)
    for (const inspectSection of sections) {
      context.assertCurrent()
      const section = await inspectSection(context)
      context.assertCurrent()
      for (const entry of section) {
        const row = Object.freeze({ ...entry })
        entries.push(row)
        if (row.state === 'ready' && row.kind !== 'task') selectable.add(row)
      }
    }
    return Object.freeze(entries)
  }

  async function exportCopy(entry: VaultEntry, target: VaultCopyTarget, confirm: VaultConfirm) {
    context.assertCurrent()
    if (!selectable.has(entry) || pending.has(entry) || entry.kind === 'task') throw new Error('请重新选择可导出的原件')
    pending.add(entry)
    const { kind, id, title } = entry
    try {
      return await exportOriginal(context, target, confirm, kind, title, () => readSource(context, kind, id))
    } finally { pending.delete(entry) }
  }
  return { inspect, exportCopy }
}

/** For an explicit Save a copy action on a file preview. Old identifiers
 * in a package are never resolved against the current user's local media. */
export async function exportPreviewCopy(
  context: VaultContext, title: string, parsed: ParsedCanvasProjectPackage, target: VaultCopyTarget, confirm: VaultConfirm,
) {
  return exportOriginal(context, target, confirm, 'canvas', title, async () => ({
    source: parsed.workflow,
    assets: parsed.assets.map(({ assetId, bytes, mimeType }) => ({
      id: assetId, kind: 'image', bytes, extension: mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6),
    })),
  }))
}
