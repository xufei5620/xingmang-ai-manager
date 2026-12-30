import { randomInt } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertNoReparseComponents, renameWithTransientRetry } from '../safe-local-data'
import { inspectFile, isPlainFileName, isRealFolder, sameIdentity, type FileIdentity } from './tidy-folder'

/** 一个文件从哪到哪。整份写盘以后才开始搬，断电以后照着核对每个文件现在在哪。 */
export interface FileMove {
  readonly fileId: string
  readonly name: string
  readonly folderName: string
  /** 搬过去以后叫什么，重名时跟原来的不一样。 */
  readonly targetName: string
  /** 开始搬以前看过，目标位置没有这个名字，并且存进了硬盘。没看过的，那里有同名文件也不是星芒搬去的。 */
  readonly reserved: boolean
  readonly identity: FileIdentity
}

export interface MoveJournal {
  readonly root: string
  readonly startedAt: number
  /** 占名字的空文件都写成这个修改时间，断电以后靠它认出是星芒占的，不会错删客户自己的空文件。 */
  readonly claimMark: number
  readonly moves: readonly FileMove[]
  /** 星芒自己新建的文件夹，还原后空了才删。 */
  readonly createdFolders: readonly string[]
}

export type MovePlace = 'home' | 'moved' | 'changed' | 'missing'

export interface MoveProblem {
  readonly fileId: string
  readonly name: string
  readonly reason: string
}

const maximumRenames = 200

/** 落在 1990 到 2016 年间随便哪一秒，整偶数秒：U 盘常用的格式只记到两秒。 */
export function createClaimMark(): number {
  return 631_152_000_000 + randomInt(410_000_000) * 2_000
}

function homePath(journal: MoveJournal, move: FileMove): string {
  return path.join(journal.root, move.name)
}

function targetPath(journal: MoveJournal, move: FileMove): string {
  return path.join(journal.root, move.folderName, move.targetName)
}

export function locateMove(journal: MoveJournal, move: FileMove): MovePlace {
  const home = inspectFile(homePath(journal, move))
  if (home && sameIdentity(home, move.identity)) return 'home'
  const target = inspectFile(targetPath(journal, move))
  // U 盘常用的格式没有固定编号，搬动以后会变，所以只比大小和时间；先确认过那里原来没有这个文件，才能这样认。
  if (move.reserved && target && target.size === move.identity.size && target.mtimeMs === move.identity.mtimeMs) return 'moved'
  return home || (move.reserved && target) ? 'changed' : 'missing'
}

function numberedName(name: string, count: number): string | null {
  if (count === 0) return name
  const extension = path.extname(name)
  const candidate = `${name.slice(0, name.length - extension.length)} (${count + 1})${extension}`
  // 编号只会越来越长。预留和搬动时都要在改清单前检查，否则连已搬文件的还原记录也存不下。
  return isPlainFileName(candidate) ? candidate : null
}

function describeFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return '正在被其他软件使用'
  if (code === 'ENOSPC') return '磁盘空间不足'
  if (code === 'EXDEV') return '目标文件夹在另一个磁盘'
  if (code === 'ENAMETOOLONG') return '文件名太长'
  return '暂时无法移动'
}

/**
 * 不覆盖别人的文件：先用只许新建的方式占住目标名字，再把文件换到自己占的那个空文件上。
 * 系统的改名会直接盖掉同名文件，先查一遍再改名，中间冒出来的同名文件就没了。
 */
async function claimAndRename(source: string, target: string, identity: FileIdentity, mark: number): Promise<'done' | 'occupied' | 'changed'> {
  let claimed: fs.BigIntStats
  try {
    // 建好和做记号之间断掉，还原时就认不出是星芒占的，所以连着用同步写法，中间不让出去。
    const file = fs.openSync(target, 'wx', 0o600)
    try {
      fs.futimesSync(file, mark / 1000, mark / 1000)
      claimed = fs.fstatSync(file, { bigint: true })
    } finally {
      fs.closeSync(file)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'occupied'
    throw error
  }
  function claimIsOurs(): boolean {
    try {
      const current = fs.lstatSync(target, { bigint: true })
      return current.isFile() && current.size === 0n && current.nlink === 1n && current.ino === claimed.ino && current.dev === claimed.dev
    } catch {
      return false
    }
  }
  let outcome: 'done' | 'occupied' | 'changed' = 'done'
  try {
    await renameWithTransientRetry(source, target, () => {
      const current = inspectFile(source)
      outcome = !current || !sameIdentity(current, identity) ? 'changed' : claimIsOurs() ? 'done' : 'occupied'
      if (outcome !== 'done') throw new Error(outcome)
    })
    return 'done'
  } catch (error) {
    if (claimIsOurs()) await fs.promises.rm(target, { force: true }).catch(() => undefined)
    if (outcome !== 'done') return outcome
    throw error
  }
}

/** 断电时占着名字、还没换过去的空文件。 */
function removeStaleClaim(target: string, mark: number): void {
  try {
    const stats = fs.lstatSync(target)
    if (stats.isFile() && stats.size === 0 && stats.nlink === 1 && stats.mtimeMs === mark) fs.rmSync(target)
  } catch {
    // 本来就没有。
  }
}

/** 一次看完所有目标名字、存一次盘，不用每个文件都存。 */
function reserveNames(journal: MoveJournal): MoveJournal {
  if (journal.moves.every(({ reserved }) => reserved)) return journal
  return {
    ...journal,
    moves: journal.moves.map((move) => {
      if (move.reserved || locateMove(journal, move) !== 'home') return move
      for (let count = 0; count < maximumRenames; count += 1) {
        const targetName = numberedName(move.name, count)
        if (targetName === null) break
        if (!fs.existsSync(path.join(journal.root, move.folderName, targetName))) return { ...move, targetName, reserved: true }
      }
      return move
    }),
  }
}

function prepareFolder(journal: MoveJournal, name: string): { path: string; created: boolean } {
  assertNoReparseComponents(journal.root, '文件夹')
  const folder = path.join(journal.root, name)
  let created = false
  try {
    fs.mkdirSync(folder)
    created = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!isRealFolder(folder)) throw new Error('同名的不是文件夹')
  return { path: folder, created }
}

export interface MoveOptions {
  readonly signal: AbortSignal
  /** 目标名字或新建的文件夹变了，先存好再动文件。 */
  save(journal: MoveJournal): Promise<void>
  onProgress(processed: number): void
}

export interface MoveReport {
  readonly journal: MoveJournal
  readonly problems: readonly MoveProblem[]
}

/** 照清单搬。已经在目标位置的不再动，所以能从断的地方接着来。 */
export async function runMoves(start: MoveJournal, { signal, save, onProgress }: MoveOptions): Promise<MoveReport> {
  let journal = start
  const problems: MoveProblem[] = []
  // 新目录已建好却没记住时，同一目录里的下一个文件也不能搬。保留这份清单供补存、还原。
  let recordFailed = false
  async function recordChange(): Promise<void> {
    try {
      await save(journal)
    } catch (error) {
      recordFailed = true
      throw error
    }
  }
  if (!signal.aborted) {
    journal = reserveNames(start)
    if (journal !== start) await save(journal)
  }
  const fileNames = new Set(start.moves.map(({ name }) => name.toLowerCase()))
  for (const [index, original] of start.moves.entries()) {
    const { fileId, name } = original
    function fail(reason: string): void {
      problems.push({ fileId, name, reason })
    }
    const place = locateMove(journal, journal.moves[index]!)
    if (place === 'moved') {
      onProgress(index + 1)
      continue
    }
    if (signal.aborted || recordFailed) {
      fail(recordFailed ? '整理记录未能保存' : '已停止')
      continue
    }
    if (place !== 'home') {
      fail(place === 'missing' ? '文件已不在原来的位置' : '文件有变动')
      onProgress(index + 1)
      continue
    }
    // 没有扩展名的“合同”搬走以后再建“合同”文件夹，它就回不到原来的位置了。
    if (fileNames.has(original.folderName.toLowerCase())) {
      fail(`有个文件也叫“${original.folderName}”`)
      onProgress(index + 1)
      continue
    }
    try {
      const folder = prepareFolder(journal, original.folderName)
      if (folder.created) {
        journal = { ...journal, createdFolders: [...journal.createdFolders, original.folderName] }
        await recordChange()
      }
      removeStaleClaim(targetPath(journal, journal.moves[index]!), journal.claimMark)
      let result: 'done' | 'occupied' | 'changed' | 'too-long' = 'occupied'
      for (let count = 0; result === 'occupied' && count < maximumRenames; count += 1) {
        const targetName = numberedName(name, count)
        if (targetName === null) {
          result = 'too-long'
          break
        }
        const target = path.join(folder.path, targetName)
        // 先跳过明摆着有人占的，免得为每个编号都写一次盘。
        if (fs.existsSync(target)) continue
        const current = journal.moves[index]!
        if (current.targetName !== targetName || !current.reserved) {
          journal = { ...journal, moves: journal.moves.map((move, position) => position === index ? { ...move, targetName, reserved: true } : move) }
          await recordChange()
        }
        result = await claimAndRename(homePath(journal, original), target, original.identity, journal.claimMark)
      }
      if (result === 'occupied') fail(`“${original.folderName}”中已有同名文件`)
      if (result === 'too-long') fail('重名后加编号会使文件名过长，已留在原处')
      if (result === 'changed') fail('文件有变动')
    } catch (error) {
      fail(describeFailure(error))
    }
    onProgress(index + 1)
  }
  return { journal, problems }
}

export interface RestoreReport {
  readonly problems: readonly MoveProblem[]
  readonly restoredCount: number
}

/** 只放回确实由这次搬走、之后没人动过的。 */
export async function restoreMoves(journal: MoveJournal, { signal, onProgress }: Pick<MoveOptions, 'signal' | 'onProgress'>): Promise<RestoreReport> {
  const problems: MoveProblem[] = []
  let processed = 0
  let restoredCount = 0
  assertNoReparseComponents(journal.root, '文件夹')
  for (const move of journal.moves) {
    const { fileId, name } = move
    if (move.reserved && isRealFolder(path.join(journal.root, move.folderName))) removeStaleClaim(targetPath(journal, move), journal.claimMark)
    const place = locateMove(journal, move)
    if (place === 'home') continue
    if (signal.aborted) problems.push({ fileId, name, reason: '已停止' })
    else if (place === 'missing') problems.push({ fileId, name, reason: '整理后被移动或删除' })
    else if (place === 'changed') problems.push({ fileId, name, reason: '整理后被修改' })
    else {
      try {
        assertNoReparseComponents(path.join(journal.root, move.folderName), '文件夹')
        const current = inspectFile(targetPath(journal, move))
        removeStaleClaim(homePath(journal, move), journal.claimMark)
        const result = current ? await claimAndRename(targetPath(journal, move), homePath(journal, move), current, journal.claimMark) : 'changed'
        if (result === 'done') restoredCount += 1
        else problems.push({ fileId, name, reason: result === 'occupied' ? '原来的位置有同名文件' : '整理后被修改' })
      } catch (error) {
        problems.push({ fileId, name, reason: describeFailure(error) })
      }
    }
    processed += 1
    onProgress(processed)
  }
  for (const folderName of journal.createdFolders) {
    const folder = path.join(journal.root, folderName)
    // 客户后来可能把它换成了指向别处的联接，那是客户的，不删。rmdir 只删空文件夹，里面还有东西时系统会拒绝。
    try { if (isRealFolder(folder)) fs.rmdirSync(folder) } catch { /* 不空就留着 */ }
  }
  return { problems, restoredCount }
}

export function countMoved(journal: MoveJournal): number {
  return journal.moves.filter((move) => locateMove(journal, move) === 'moved').length
}
