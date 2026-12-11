// 主窗口「添加到画布」通道的入参校验（I5）：
// - canvas:add-project-image：只收图片编号 + 项目编号或新建项目名（向后兼容）；
// - canvas:add-project-media：收媒体类型（image | video | audio）+ 素材编号 + 项目编号或新建项目名。
// 别的字段一概不认，没有任何一项是路径。归属、单链接普通文件与魔数校验由主进程资产库完成。
import { isRecord } from '../../input-guards'
import type { CanvasProjectImageInput, CanvasProjectMediaInput, CanvasProjectMediaType } from '../../ipc-contract'

const assetIdPattern = /^[A-Za-z0-9_-]{43}$/
const projectIdPattern = /^[a-f0-9-]{36}$/
const imageFields = new Set(['assetId', 'projectId', 'newProjectName'])
const mediaFields = new Set(['mediaType', 'assetId', 'projectId', 'newProjectName'])
const mediaTypes = new Set<CanvasProjectMediaType>(['image', 'video', 'audio'])
/** 画布自己存项目名时的上限（canvas-project-store.ts 的 normalizedProjectName）。 */
export const maximumCanvasProjectImageNameLength = 128

const malformed = '添加到画布的请求格式错误'

function parseTarget(projectId: unknown, newProjectName: unknown): { projectId: string } | { newProjectName: string } {
  if ((projectId === undefined) === (newProjectName === undefined)) throw new Error(malformed)
  if (projectId !== undefined) {
    if (typeof projectId !== 'string' || !projectIdPattern.test(projectId)) throw new Error(malformed)
    return { projectId }
  }
  if (typeof newProjectName !== 'string' || /[\x00-\x1f\x7f]/.test(newProjectName)) throw new Error(malformed)
  const name = newProjectName.trim()
  if (!name || name.length > maximumCanvasProjectImageNameLength) throw new Error(malformed)
  return { newProjectName: name }
}

export function parseCanvasProjectImageInput(value: unknown): CanvasProjectImageInput {
  if (!isRecord(value) || Object.keys(value).some((field) => !imageFields.has(field))) throw new Error(malformed)
  const { assetId, projectId, newProjectName } = value
  if (typeof assetId !== 'string' || !assetIdPattern.test(assetId)) throw new Error(malformed)
  return { assetId, ...parseTarget(projectId, newProjectName) }
}

export function parseCanvasProjectMediaInput(value: unknown): CanvasProjectMediaInput {
  if (!isRecord(value) || Object.keys(value).some((field) => !mediaFields.has(field))) throw new Error(malformed)
  const { mediaType, assetId, projectId, newProjectName } = value
  if (typeof mediaType !== 'string' || !mediaTypes.has(mediaType as CanvasProjectMediaType)) throw new Error(malformed)
  if (typeof assetId !== 'string' || !assetIdPattern.test(assetId)) throw new Error(malformed)
  return { mediaType: mediaType as CanvasProjectMediaType, assetId, ...parseTarget(projectId, newProjectName) }
}
