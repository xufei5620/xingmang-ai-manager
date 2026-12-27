import fs from 'node:fs'
import path from 'node:path'
import { readDirectoryEntries } from '../bounded-directory'
import { hasExactKeys } from '../cloud-config/shape'
import { isServerId, type GenerationRequest } from '../generation-records'
import { accountScope } from '../media-root-setup'
import { assertRecoveryPath, ensureRecoveryDirectory, recoveryDirectoryExists } from '../recovery-files'
import type { RecoveryOwner } from '../recovery-inbox-v1'
import { readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { CanvasFolder } from './canvas-folder'
import { isTurn, type StoredTurn } from './canvas-turns'

const label = '视频任务记录'
const maximumBytes = 64 * 1024
const maximumFiles = 2_000

/** 服务端收下了、还没有确定说法的一段视频。 */
export interface AcceptedVideo {
  readonly turn: StoredTurn
  readonly taskId: string
  readonly gatewayRequestId: string | null
}

type Place = Pick<CanvasFolder, 'owner' | 'userData'>

function directoryOf({ owner, userData }: Place): string {
  return path.join(userData, 'canvas-videos', 'v1', accountScope({ owner }))
}

function fileOf(place: Place, outputId: string): string {
  return path.join(directoryOf(place), `${outputId}.json`)
}

/** 描述不写进来：取片子用不到它，少留一处。补记出来的那一轮就没有描述。 */
function toText({ owner: { siteId, userId } }: Place, { turn, taskId, gatewayRequestId }: AcceptedVideo): string {
  return JSON.stringify({ version: 1, siteId, userId, taskId, gatewayRequestId, turn: { ...turn, prompt: '' } })
}

function parse(text: string, { owner }: Place, outputId: string): AcceptedVideo {
  const value: unknown = JSON.parse(text)
  if (!hasExactKeys(value, ['version', 'siteId', 'userId', 'taskId', 'gatewayRequestId', 'turn']) || value.version !== 1
    || value.siteId !== owner.siteId || value.userId !== owner.userId || !isServerId(value.taskId)
    || (value.gatewayRequestId !== null && !isServerId(value.gatewayRequestId))
    || !isTurn(value.turn) || !value.turn.video || value.turn.outputs.length !== 1 || value.turn.outputs[0].outputId !== outputId) {
    throw new Error(`${label}不是这一版写的，或者已经损坏`)
  }
  return { turn: value.turn, taskId: value.taskId, gatewayRequestId: value.gatewayRequestId }
}

/** 这一单在 generation-desk 里该是什么样。素材文件夹里没有它时照着补，见 GenerationDesk.restore。 */
export function buildAcceptedOrder({ siteId, userId }: RecoveryOwner, { turn, taskId, gatewayRequestId }: AcceptedVideo): GenerationRequest {
  const { createdAt, deskProjectId, outputs: [{ outputId, operationId }] } = turn
  return {
    version: 1, siteId, userId, revision: 1, updatedAt: createdAt, projectId: deskProjectId, requestId: outputId, operationId, createdAt,
    phase: 'pending_reconcile', gatewayRequestId, taskId, settlement: null, chargeSource: null, recheckCount: 0, nextCheckAt: null,
    recovery: 'task', assets: [],
  }
}

/**
 * 服务端收下的视频，在程序资料夹里另留一份任务号，按账号分开放。平时用不到它：素材文件夹里都有。
 * 那块盘没了、星芒又重开过或者重新登录过，付过钱的这一段就只剩这里还认得。有了确定说法就删。
 */
export function createAcceptedVideos(log?: (event: string, error: unknown) => void) {
  /** 没写上的（系统盘满了）先留在手上，来看的时候再写一次。关掉星芒就没了，退出前要提醒。 */
  const unwritten = new Map<string, string>()
  const reported = new Set<string>()

  function report(event: string, file: string, error: unknown): void {
    if (reported.has(event + file)) return
    reported.add(event + file)
    log?.(event, error)
  }

  async function write(place: Place, file: string, text: string): Promise<void> {
    try {
      // 程序资料夹整个不见了的不重建：建出来的不是原来那一个。
      if (!recoveryDirectoryExists(place.userData)) throw new Error('程序的资料夹不在原来的地方')
      ensureRecoveryDirectory(path.dirname(file))
      await writeAtomicSafeUtf8File(file, text, label)
      if (unwritten.get(file) === text) unwritten.delete(file)
    } catch (error) {
      report('canvas.video.spare-not-written', file, error)
    }
  }

  async function names(place: Place): Promise<string[]> {
    const directory = directoryOf(place)
    try {
      if (!recoveryDirectoryExists(directory)) return []
      return (await readDirectoryEntries(directory, maximumFiles, label)).flatMap(({ name }) => /^([a-f0-9-]{36})\.json$/.exec(name)?.[1] ?? [])
    } catch (error) {
      report('canvas.video.spare-unreadable', directory, error)
      return []
    }
  }

  return {
    /**
     * 服务端一收下就叫，从不抛错。这时换了账号也照写：写的是付钱那个人自己的那一份，
     * 不写的话任务号只在内存里，关掉就没了。
     */
    async keep(place: Place, video: AcceptedVideo): Promise<void> {
      if (!isServerId(video.taskId)) return
      const file = fileOf(place, video.turn.outputs[0].outputId)
      const text = toText(place, { ...video, gatewayRequestId: isServerId(video.gatewayRequestId) ? video.gatewayRequestId : null })
      unwritten.set(file, text)
      await write(place, file, text)
    },

    /** 只看得到这个账号自己的。坏了的、更新的版本写的都留在原处，记一行日志，别的照样能用。 */
    async list(place: Place): Promise<readonly AcceptedVideo[]> {
      const directory = directoryOf(place)
      for (const [file, text] of [...unwritten]) if (path.dirname(file) === directory) await write(place, file, text)
      const found: AcceptedVideo[] = []
      const ids = new Set([...await names(place), ...[...unwritten.keys()].filter((file) => path.dirname(file) === directory).map((file) => path.basename(file, '.json'))])
      for (const outputId of ids) {
        const file = fileOf(place, outputId)
        try {
          const text = unwritten.get(file) ?? await readSafeUtf8File(file, label, maximumBytes)
          if (text !== null) found.push(parse(text, place, outputId))
        } catch (error) {
          report('canvas.video.spare-unreadable', file, error)
        }
      }
      return found
    },

    /** 取到了，或者服务端说没做成。删不掉的不要紧，下次来看时再删。 */
    async remove(place: Place, outputId: string): Promise<void> {
      const file = fileOf(place, outputId)
      unwritten.delete(file)
      try {
        assertRecoveryPath(file)
        await fs.promises.rm(file, { force: true })
      } catch (error) {
        report('canvas.video.spare-not-removed', file, error)
      }
    },

    unwrittenCount: () => unwritten.size,
  }
}
