import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { vi } from 'vitest'
import { createActiveIdentityReader } from '../active-identity'
import { readDiskSpace } from '../disk-space'
import { createGenerationDesk, type GenerationDesk } from '../generation-desk'
import { createRecoveryInbox } from '../recovery-inbox'
import { createCanvasFolders, createSessionCache } from './canvas-folder'
import { encodePng } from './canvas-pixels'

const folders: string[] = []

export async function removeCanvasFixtures(): Promise<void> {
  for (const folder of folders.splice(0)) await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 3 })
}

/** 一张纯色 PNG，尺寸、颜色随便定；内容不同就是不同的图。 */
export async function solidPng(width: number, height: number, color: readonly [number, number, number, number] = [255, 0, 0, 255]): Promise<Buffer> {
  const pixels = Buffer.alloc(width * height * 4)
  for (let index = 0; index < width * height; index += 1) pixels.set(color, index * 4)
  return encodePng({ width, height, rgba: pixels })
}

/** 开头像 PNG，里面是坏的。 */
export function brokenPng(): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), deflateSync(Buffer.from('x'))])
}

/** 一段量得出宽高和时长的 MP4，里面没有真画面。 */
export function plainVideo(width = 1280, height = 720, milliseconds = 5_000, bodyBytes = 64): Buffer {
  function box(type: string, body: Buffer): Buffer {
    const header = Buffer.alloc(8)
    header.writeUInt32BE(body.length + 8, 0)
    header.write(type, 4, 'ascii')
    return Buffer.concat([header, body])
  }
  const movie = Buffer.alloc(20)
  movie.writeUInt32BE(1_000, 12)
  movie.writeUInt32BE(milliseconds, 16)
  const track = Buffer.alloc(84)
  track.writeUInt32BE(width * 65_536, 76)
  track.writeUInt32BE(height * 65_536, 80)
  const handler = Buffer.alloc(12)
  handler.write('vide', 8, 'ascii')
  return Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom', 'binary')),
    box('mdat', Buffer.alloc(bodyBytes, 7)),
    box('moov', Buffer.concat([box('mvhd', movie), box('trak', Buffer.concat([box('tkhd', track), box('mdia', box('hdlr', handler))]))])),
  ])
}

export async function canvasFixture(options: { readonly siteId?: 'solov' | 'solov-api'; readonly userId?: number } = {}) {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-canvas-'))
  folders.push(base)
  const userData = path.join(base, 'app')
  fs.mkdirSync(userData, { recursive: true })
  const state = { time: Date.parse('2026-12-26T00:00:00.000Z'), revision: 1, userId: options.userId ?? 7 }
  const siteId = options.siteId ?? 'solov'
  const realmId = siteId === 'solov' ? 'xm-account' as const : 'api-account' as const
  const identities = createActiveIdentityReader({ siteId, realmId, accountOrigin: 'https://unit.test' }, {
    getSessionRevision: () => state.revision,
    getSessionState: () => ({ authenticated: true, account: { userId: state.userId } }),
  })
  const desks: GenerationDesk[] = []
  const inbox = createRecoveryInbox({
    userData, identities, assertReady() {}, resolveLegacyVideo: async (): Promise<string> => { throw new Error('none') },
    media: { localVolumes: async () => [path.parse(base).root] },
    takeover: { hasClassicWork: () => false, hasActiveGeneration: () => desks.some((desk) => desk.hasActiveRequests()), mayAlreadyBeStored: async () => false },
  })
  const mediaRoot = path.join(base, '素材')
  await inbox.takeOver(state.userId)
  await inbox.chooseFirstRoot(state.userId, mediaRoot)
  const capture = createSessionCache((userId) => inbox.capture(userId))
  const openFolder = createCanvasFolders(capture)
  const now = () => state.time
  /** 没人看着时才排的队。画布全是客户自己点的，叫到它就是错了。 */
  const limiter = { acquire: vi.fn(async () => undefined) }
  const readSpace = vi.fn(readDiskSpace)
  const openDesk = () => {
    const desk = createGenerationDesk({ capture, now, limiter, readSpace })
    desks.push(desk)
    return desk
  }
  return {
    base, userData, mediaRoot, state, inbox, capture, openFolder, now, limiter, readSpace, openDesk,
    folder: () => openFolder(state.userId),
    account: (root = mediaRoot) => path.join(root, realmId, 'user-' + state.userId),
    /** 同一个人退出又登录，或者换成别人。以前拿到的都作废。 */
    async switchAccount(userId = state.userId) {
      state.revision += 1
      state.userId = userId
      await inbox.takeOver(userId)
      if (!fs.existsSync(path.join(userData, 'media-roots', 'v1', realmId, 'user-' + userId, 'roots.json'))) {
        await inbox.chooseFirstRoot(userId, mediaRoot)
      }
    },
  }
}

export type CanvasFixture = Awaited<ReturnType<typeof canvasFixture>>
