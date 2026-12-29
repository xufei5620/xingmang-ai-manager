import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { readDirectoryEntries } from '../bounded-directory'
import { assertRecoveryPath, recoveryDirectoryExists } from '../recovery-files'
import { isRecoveryUuid } from '../recovery-inbox-v1'
import type { CanvasBoardDocument } from '../ui-bridge/core/canvas-contract'
import {
  canvasDocumentVersion, canvasRevision, duplicateCanvasName, isCanvasBoardDocument, isCanvasProjectName, maximumCanvasProjectBytes, nextCanvasName, readStoredCanvasProject,
  type StoredCanvasProject,
} from './canvas-document'
import { CanvasFailure, canvasMessages } from './canvas-failure'
import type { CanvasFolder } from './canvas-folder'
import { readKeptJson, writeKeptJson, type KeptFile, type KeptJsonFormat } from './kept-json-file'

const maximumActiveBoards = 300
/** 删掉的只是收起来，也占地方。到了这个数先请客户联系客服，不替他真删。 */
const maximumStoredBoards = 2_000
const readsAtOnce = 8
const label = '画布'

/** 工程放在 projects/v1/<编号>/，客户自己存的模板用同一种文件，放在 projects/templates-v1/<编号>/。 */
export type CanvasShelf = 'projects/v1' | 'projects/templates-v1'

export type ListedBoard =
  | { readonly state: 'ready'; readonly project: StoredCanvasProject }
  | { readonly state: 'damaged' | 'newer-version'; readonly projectId: string; readonly modifiedAt: string }

export interface OpenedBoard {
  readonly project: StoredCanvasProject
  readonly fromBackup: boolean
}

function isActiveBoard(board: ListedBoard): boolean {
  return board.state !== 'ready' || !board.project.deletedAt
}

function format(projectId: string): KeptJsonFormat<StoredCanvasProject> {
  return {
    label,
    maximumBytes: maximumCanvasProjectBytes,
    read(text) {
      const reading = readStoredCanvasProject(text, projectId)
      return reading.state === 'ready' ? { state: 'ready', value: reading.project } : reading
    },
  }
}

export function createCanvasBoardStore(options: { readonly shelf: CanvasShelf; now?(): number }) {
  const now = options.now ?? Date.now
  // 开画布列表时不必每次把几百份工程全读一遍；文件大小、时间都没变就用上次读的。
  const remembered = new Map<string, { readonly stamp: string; readonly board: ListedBoard }>()

  function shelfPath(root: { readonly directory: string }): string {
    return path.join(root.directory, ...options.shelf.split('/'))
  }

  function filePath(root: { readonly directory: string }, projectId: string): string {
    if (!isRecoveryUuid(projectId)) throw new CanvasFailure('NOT_FOUND', canvasMessages.projectMissing)
    return path.join(shelfPath(root), projectId, 'project.json')
  }

  function timestamp(): string {
    return new Date(now()).toISOString()
  }

  function required(kept: KeptFile<StoredCanvasProject>): OpenedBoard {
    if (kept.state === 'ready') return { project: kept.value, fromBackup: kept.fromBackup === true }
    if (kept.state === 'missing') throw new CanvasFailure('NOT_FOUND', canvasMessages.projectMissing)
    if (kept.state === 'newer-version') throw new CanvasFailure('NEWER_VERSION', canvasMessages.projectNewer)
    throw new CanvasFailure('DAMAGED', canvasMessages.projectDamaged)
  }

  function stampOf(file: string): string | null {
    const stats = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
    return stats ? `${stats.size}:${stats.mtimeNs}:${stats.ino}` : null
  }

  async function readListed(directory: string, projectId: string): Promise<ListedBoard | null> {
    const file = path.join(directory, projectId, 'project.json')
    const stamp = `${stampOf(file)}|${stampOf(file + '.bak')}`
    const known = remembered.get(file)
    if (known?.stamp === stamp) return known.board
    const kept = await readKeptJson(file, format(projectId))
    // 只有空文件夹：新建到一半停了，里面从来没有过东西。
    if (kept.state === 'missing') return null
    const board: ListedBoard = kept.state === 'ready'
      ? { state: 'ready', project: kept.value }
      : { state: kept.state, projectId, modifiedAt: fs.lstatSync(path.dirname(file)).mtime.toISOString() }
    remembered.set(file, { stamp, board })
    return board
  }

  async function listAt(root: { readonly directory: string }): Promise<ListedBoard[]> {
    const directory = shelfPath(root)
    assertRecoveryPath(directory)
    if (!recoveryDirectoryExists(directory)) return []
    const names = (await readDirectoryEntries(directory, 10_000, label))
      .filter((entry) => entry.isDirectory() && isRecoveryUuid(entry.name)).map((entry) => entry.name)
    const boards: ListedBoard[] = []
    for (let start = 0; start < names.length; start += readsAtOnce) {
      const read = await Promise.all(names.slice(start, start + readsAtOnce).map((name) => readListed(directory, name)))
      boards.push(...read.filter((board) => board !== null))
    }
    return boards
  }

  function names(boards: readonly ListedBoard[]): string[] {
    return boards.flatMap((board) => board.state === 'ready' && !board.project.deletedAt ? [board.project.name] : [])
  }

  function assertRoom(boards: readonly ListedBoard[]): void {
    const active = boards.filter(isActiveBoard).length
    if (active >= maximumActiveBoards || boards.length >= maximumStoredBoards) {
      throw new CanvasFailure('LIMIT_REACHED', canvasMessages.projectLimit)
    }
  }

  async function add(
    folder: CanvasFolder, build: (existing: readonly string[]) => { name: string; document: CanvasBoardDocument; classicId?: string },
  ): Promise<StoredCanvasProject> {
    return folder.change(async (root) => {
      const boards = await listAt(root)
      assertRoom(boards)
      const { name, document, classicId } = build(names(boards))
      if (!isCanvasProjectName(name) || !isCanvasBoardDocument(document)) throw new CanvasFailure('WRITE_FAILED', canvasMessages.writeFailed)
      const createdAt = timestamp()
      const project: StoredCanvasProject = {
        version: canvasDocumentVersion(document), projectId: randomUUID(), revision: 1, name, createdAt, updatedAt: createdAt, deletedAt: null,
        classicId: classicId ?? null, document,
      }
      await writeKeptJson(filePath(root, project.projectId), project, format(project.projectId), folder.assertCurrent)
      return project
    })
  }

  async function change(
    folder: CanvasFolder, projectId: string, update: (project: StoredCanvasProject) => Partial<StoredCanvasProject>,
    settings: { readonly touch?: boolean } = {},
  ): Promise<StoredCanvasProject> {
    return folder.change(async (root) => {
      const file = filePath(root, projectId)
      const { project } = required(await readKeptJson(file, format(projectId)))
      const next: StoredCanvasProject = {
        ...project, ...update(project), revision: project.revision + 1,
        updatedAt: settings.touch === false ? project.updatedAt : timestamp(),
      }
      await writeKeptJson(file, next, format(projectId), folder.assertCurrent)
      return next
    })
  }

  function live(opened: OpenedBoard): OpenedBoard {
    if (opened.project.deletedAt) throw new CanvasFailure('NOT_FOUND', canvasMessages.projectMissing)
    return opened
  }

  return {
    list: (folder: CanvasFolder) => folder.read(listAt),
    listAt,
    create: (folder: CanvasFolder, name: string | undefined, document: CanvasBoardDocument, classicId?: string) => (
      add(folder, (existing) => ({ name: name ?? nextCanvasName(existing), document, classicId }))
    ),
    open: async (folder: CanvasFolder, projectId: string) => live(await folder.read(async (root) => (
      required(await readKeptJson(filePath(root, projectId), format(projectId)))
    ))),
    /** `baseRevision` 是界面以为盘上放着的那一份。拿着锁、写之前那一刻才对，不一样说明是另一份，不盖。 */
    async save(folder: CanvasFolder, projectId: string, baseRevision: number, document: CanvasBoardDocument) {
      return change(folder, projectId, (project) => {
        live({ project, fromBackup: false })
        if (canvasRevision(project.document) !== baseRevision) throw new CanvasFailure('CHANGED_ELSEWHERE', canvasMessages.projectChanged)
        return { document, version: canvasDocumentVersion(document) }
      })
    },
    rename: (folder: CanvasFolder, projectId: string, name: string) => change(folder, projectId, (project) => {
      live({ project, fromBackup: false })
      return { name }
    }),
    async duplicate(folder: CanvasFolder, projectId: string) {
      const { project } = live(await folder.read(async (root) => required(await readKeptJson(filePath(root, projectId), format(projectId)))))
      return add(folder, (existing) => ({ name: duplicateCanvasName(project.name, existing), document: withoutRunning(project.document) }))
    },
    remove: (folder: CanvasFolder, projectId: string) => change(folder, projectId, ({ deletedAt }) => ({ deletedAt: deletedAt ?? timestamp() }), { touch: false }),
    restore: (folder: CanvasFolder, projectId: string) => change(folder, projectId, () => ({ deletedAt: null }), { touch: false }),
    /** 换了账号：上一个人的列表不留在内存里。 */
    forget: () => remembered.clear(),
  }
}

/** 还没认领的素材文件夹里有几个画布，跟打开以后列表上的个数一样：打不开的也算，收起来的不算。只读。 */
export async function countCanvasBoards(account: string): Promise<number> {
  const boards = await createCanvasBoardStore({ shelf: 'projects/v1' }).listAt({ directory: account })
  return boards.filter(isActiveBoard).length
}

/** 抄出来的一份不认领原来那几次生成：两份画布盯着同一次，重试时就说不清该算谁的。 */
export function withoutRunning(document: CanvasBoardDocument): CanvasBoardDocument {
  return {
    edges: document.edges,
    nodes: document.nodes.map(({ state, operationId: _operationId, ...node }) => (
      state === 'planned' ? { ...node, state } : node
    )),
  }
}

export type CanvasBoardStore = ReturnType<typeof createCanvasBoardStore>
