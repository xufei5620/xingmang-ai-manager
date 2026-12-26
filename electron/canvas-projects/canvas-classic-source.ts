import type { CanvasProjectAssetManager } from '../canvas-project-asset-manager'
import type { CanvasProjectStore } from '../canvas-project-store'
import type { CanvasClassicSource } from './canvas-service'

/**
 * 旧画布的工程在 `<账号站>/canvas-projects/user-<编号>/`，图片在每个工程自己选的文件夹里。这里只读：
 * 列出来用「迁移到新电脑」那条只读的路，不「打开」它，免得改了它的打开时间，或者把找不到的文件夹又建出来。
 */
export function createCanvasClassicSource(
  projects: Pick<CanvasProjectStore, 'listTransferable'>, assets: Pick<CanvasProjectAssetManager, 'readImageOwned'>,
): CanvasClassicSource {
  const missing = new Set<string>()
  return {
    async list(userId) {
      const records = await projects.listTransferable(userId)
      missing.clear()
      for (const { id, workspaceStatus } of records) if (workspaceStatus === 'missing') missing.add(id)
      return records.map(({ id, updatedAt, archivedAt, workflow }) => ({
        id, updatedAt, ...(archivedAt ? { archivedAt } : {}), workflow: workflow as unknown as Record<string, unknown>,
      }))
    },
    async readPicture(userId, projectId, assetId) {
      if (missing.has(projectId)) throw new Error('旧画布的文件夹不在了')
      return (await assets.readImageOwned(userId, assetId, projectId)).bytes
    },
  }
}
