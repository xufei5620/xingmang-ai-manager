import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAiChatService } from '../ai-chat-service'
import { AppSettingsStore } from '../app-settings'
import { createBotsRuntime } from '../bootstrap/ui-domains/bots'
import type { UiDomainEnvironment } from '../bootstrap/ui-domains/types'
import { ChatKeyQuotaExhaustedError, createChatCredentialCoordinator } from '../chat-credential-coordinator'
import { buildBotMessages } from '../message-center/source-messages'
import { networkFailureMessages } from '../network-failure'
import { relayQuotaFailureMessages } from '../relay-quota-failure'
import { createServiceContext } from '../system-service-context'
import { createUnattendedModelClient, UnattendedModelError, type UnattendedModelRequest } from '../unattended-model/client'
import type { BotsService } from './bots-service'
import { createBotsKit, settle, until, unwrap } from './bots.test-support'
import type { CompanionDetail, CompanionDomainEvent, CompanionTidyPlan, UiAccountLease } from './contract'

const system = vi.hoisted(() => ({ folder: '' }))
// 跟正式入口一样，在载入额度提示之前选好界面。
vi.mock('../ui-page-names', async (importOriginal) => {
  const names = await importOriginal<typeof import('../ui-page-names')>()
  names.setPageNamesUi('1.0')
  return names
})
vi.mock('electron', () => ({
  app: { getPath: () => system.folder }, dialog: {}, shell: {},
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(Buffer.from(text).toString('hex')),
    decryptString: (data: Buffer) => Buffer.from(data.toString(), 'hex').toString(),
  },
}))

const day = 86_400_000
let kit: ReturnType<typeof createBotsKit>
let service: BotsService
let sequence = 0

beforeEach(async () => {
  kit = createBotsKit()
  kit.signIn('7')
  service = kit.createService()
  await service.start()
})
afterEach(async () => {
  await service.dispose()
  kit.cleanup()
})

const planFor = (...groups: [string, number[]][]) => JSON.stringify({ folders: groups.map(([name, files]) => ({ name, files })) })
const requestId = () => `request-${sequence += 1}`
const handOver = async (request: UnattendedModelRequest, answer: string) => {
  await request.onHandedOver({ group: 'g', model: 'm' })
  return answer
}
const read = (companionId: string) => () => service.getCompanion({ companionId })
const tidyOf = (detail: CompanionDetail) => detail.result as CompanionTidyPlan

async function restart(): Promise<void> {
  await service.dispose()
  service = kit.createService()
  await service.start()
}

/** 建好文件整理，两个文件分到两个文件夹，等客户确认。 */
async function planned(): Promise<CompanionDetail> {
  kit.write('a.pdf')
  kit.write('b.jpg')
  // 名单按时间从新到旧、再按名字排，所以 1 是 a.pdf。
  kit.answer = (request) => handOver(request, planFor(['合同', [1]], ['照片', [2]]))
  const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
  unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
  return until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
}

describe('when the desktop cannot be found', () => {
  const desktop = (companionId: string) => service.chooseTidyFolder({ companionId, place: 'desktop', clientRequestId: requestId() })
  const missing = { ok: false, error: { code: 'FOLDER_UNAVAILABLE', customerMessage: '没有找到“桌面”文件夹，请检查所在的硬盘是否接好，或选择其他文件夹' } }

  it('says so when it is chosen, offers another folder, and uses it again once the disk is back', async () => {
    const place = kit.desktop!
    kit.desktop = null
    const added = unwrap(await service.addPreset({ kind: 'tidy' }))
    expect(added.tidyPlaces).toEqual([{ place: 'downloads', fileCount: 0 }, { place: 'desktop', fileCount: null }])
    const { companionId } = added
    expect(await desktop(companionId)).toMatchObject(missing)
    // 系统说得出位置，但那个盘不在，也是一样。
    kit.desktop = path.join(kit.home, 'gone', 'Desktop')
    expect(await desktop(companionId)).toMatchObject(missing)
    expect(kit.requests).toHaveLength(0)
    kit.desktop = place
    expect(unwrap(await service.getCompanion({ companionId })).tidyPlaces[1]).toEqual({ place: 'desktop', fileCount: 0 })
    unwrap(await desktop(companionId))
  })

  it('lets another folder be chosen instead', async () => {
    kit.desktop = null
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    kit.chosen = path.join(kit.home, '资料')
    fs.mkdirSync(kit.chosen)
    unwrap(await service.chooseTidyFolder({ companionId, place: 'other', clientRequestId: requestId() }))
    expect(unwrap(await service.getCompanion({ companionId })).folder?.displayName).toBe('资料')
  })

  it('goes back to choosing a folder when the one in use is gone, and works with another', async () => {
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await desktop(companionId))
    const detail = () => service.getCompanion({ companionId })
    await until(detail, ({ state }) => state !== 'running' && state !== 'queued')
    await fs.promises.rm(kit.desktop!, { recursive: true })
    unwrap(await service.runNow({ companionId, clientRequestId: requestId() }))
    // 没有整理方案时，页面上就是选文件夹的那几张卡片。
    expect(await until(detail, ({ stopReason }) => stopReason === 'folder-unavailable')).toMatchObject({ state: 'stopped', result: null })
    kit.chosen = path.join(kit.home, '资料')
    fs.mkdirSync(kit.chosen)
    unwrap(await service.chooseTidyFolder({ companionId, place: 'other', clientRequestId: requestId() }))
    expect(await until(detail, ({ state }) => state !== 'running' && state !== 'queued')).toMatchObject({ stopReason: null, folder: { displayName: '资料' } })
  })
})

describe('requests to the model', () => {
  it('sends nothing for a whole day when nothing is scheduled or clicked', async () => {
    kit.write('a.pdf')
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.updateSettings({ companionId, ai: 'gpt', schedule: { frequency: 'daily', time: '12:00' } }))
    unwrap(await service.saveMemory({ companionId, text: '发票归入票据' }))
    unwrap(await service.getOverview())
    await kit.clock.advance(day)
    await restart()
    await kit.clock.advance(day / 24)
    expect(kit.requests).toHaveLength(0)
    expect(unwrap(await service.getCompanion({ companionId })).state).toBe('setup-required')
  })

  it('sends one request per click, even when the click arrives twice', async () => {
    kit.write('a.pdf')
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    const click = { companionId, place: 'downloads', clientRequestId: 'same' } as const
    await Promise.all([service.chooseTidyFolder(click), service.chooseTidyFolder(click)])
    await until(read(companionId), ({ state }) => state === 'idle')
    unwrap(await service.chooseTidyFolder(click))
    await restart()
    unwrap(await service.chooseTidyFolder(click))
    expect(kit.requests).toHaveLength(1)
    expect(await service.runNow({ companionId, clientRequestId: 'same' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })

  it('does not ask the model about an empty folder', async () => {
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    const choice = await until(read(companionId), ({ state }) => state === 'idle')
    expect(choice.currentRun?.summary).toBe('这个文件夹里没有可整理的文件，请选择其他文件夹')
    expect(kit.requests).toHaveLength(0)

    // 「立即运行」仍是一次任务，不是又选了一次文件夹。
    unwrap(await service.runNow({ companionId, clientRequestId: requestId() }))
    const detail = await until(read(companionId), ({ state }) => state === 'idle')
    expect(detail.currentRun?.summary).toBe('没有需要整理的文件')
    expect(buildBotMessages(unwrap(await service.getOverview()))).toMatchObject([{ category: 'task', detail: '没有需要整理的文件' }])
    expect(kit.requests).toHaveLength(0)
  })
})

describe('tidy', () => {
  it.each(['downloads', 'desktop', 'other'] as const)('rechecks the selected %s folder before repeating an empty hint', async (place) => {
    kit.chosen = path.join(kit.home, '资料')
    fs.mkdirSync(kit.chosen)
    const folder = { downloads: kit.downloads, desktop: kit.desktop!, other: kit.chosen }[place]
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place, clientRequestId: requestId() }))
    const get = read(companionId)
    const hint = '这个文件夹里没有可整理的文件，请选择其他文件夹'
    expect((await until(get, ({ state }) => state === 'idle')).currentRun?.summary).toBe(hint)
    await restart()
    expect(unwrap(await get()).currentRun?.summary).toBe(hint)

    const file = path.join(folder, '合同.pdf')
    fs.writeFileSync(file, '合同')
    const filled = unwrap(await get())
    expect.soft(filled.currentRun?.summary).not.toBe(hint)
    expect(filled.tidyPlaces).toEqual([
      { place: 'downloads', fileCount: place === 'downloads' ? 1 : 0 },
      { place: 'desktop', fileCount: place === 'desktop' ? 1 : 0 },
    ])
    fs.unlinkSync(file)
    expect(unwrap(await get()).currentRun?.summary).toBe(hint)
    fs.rmdirSync(folder)
    const missing = unwrap(await get())
    expect(missing.currentRun?.summary).not.toBe(hint)
    expect(missing.tidyPlaces).toHaveLength(2)
    if (place !== 'other') expect(missing.tidyPlaces.find((entry) => entry.place === place)?.fileCount).toBeNull()
    expect(kit.requests).toHaveLength(0)
    expect(buildBotMessages(unwrap(await service.getOverview()))).toEqual([])
  })

  it('keeps the empty result and both shortcuts when choosing another folder while paused', async () => {
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'idle')
    unwrap(await service.pause({ companionId }))
    kit.chosen = path.join(kit.home, '空目录')
    fs.mkdirSync(kit.chosen)
    unwrap(await service.chooseTidyFolder({ companionId, place: 'other', clientRequestId: requestId() }))
    const detail = await until(read(companionId), ({ state }) => state === 'paused')
    expect(detail.folder?.displayName).toBe('空目录')
    expect(detail.currentRun?.summary).toBe('这个文件夹里没有可整理的文件，请选择其他文件夹')
    expect(detail.tidyPlaces.map(({ place }) => place)).toEqual(['downloads', 'desktop'])
    expect(kit.requests).toHaveLength(0)
    expect(buildBotMessages(unwrap(await service.getOverview()))).toEqual([])
  })

  it.each(['downloads', 'other'] as const)('updates the matching shortcut on completion when the last file disappears after %s preflight', async (place) => {
    await service.dispose()
    kit.write('合同.pdf')
    fs.writeFileSync(path.join(kit.desktop!, '照片.jpg'), '照片')
    // 系统给的路径可能带末尾分隔符，存下来的目录已规范化。
    kit.chosen = kit.downloads + path.sep
    let scans = 0
    service = kit.createService({
      findPlace: (shortcut) => shortcut === 'downloads' ? kit.chosen : kit.desktop,
      folders: {
        platform: process.platform, home: kit.home, ownFolders: [kit.userData],
        async listHiddenFiles(folder) {
          // 目录项已经列好，读取文件属性前移走最后一份文件。
          if (folder === kit.downloads && ++scans === 2) fs.unlinkSync(path.join(folder, '合同.pdf'))
          return new Set()
        },
      },
    })
    await service.start()
    const { companionId, tidyPlaces } = unwrap(await service.addPreset({ kind: 'tidy' }))
    expect(tidyPlaces.map(({ fileCount }) => fileCount)).toEqual([1, 1])
    scans = 0
    const completed = new Promise<CompanionDetail>((resolve) => {
      service.subscribe((event) => {
        if (event.type === 'companion-changed' && event.detail.state === 'idle') resolve(event.detail)
      })
    })
    unwrap(await service.chooseTidyFolder({ companionId, place, clientRequestId: requestId() }))
    const detail = await completed
    expect(detail.currentRun?.summary).toBe('这个文件夹里没有可整理的文件，请选择其他文件夹')
    expect(detail.tidyPlaces).toEqual([{ place: 'downloads', fileCount: 0 }, { place: 'desktop', fileCount: 1 }])
    const beforeReopen = scans
    expect(unwrap(await read(companionId)()).tidyPlaces).toEqual(detail.tidyPlaces)
    expect(scans - beforeReopen).toBe(1)
    expect(kit.requests).toHaveLength(0)
    expect(buildBotMessages(unwrap(await service.getOverview()))).toEqual([])
  })

  it('keeps both shortcuts after empty and nested-only choices, then plans the next folder', async () => {
    kit.write('示例合同.pdf')
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    const events: CompanionDomainEvent[] = []
    service.subscribe((event) => { events.push(event) })
    const choose = (place: 'downloads' | 'desktop' | 'other') =>
      service.chooseTidyFolder({ companionId, place, clientRequestId: requestId() })
    const nested = path.join(kit.downloads, '子文件夹')
    fs.mkdirSync(nested)
    for (const place of ['desktop', 'downloads'] as const) {
      // 页面打开后移走最后一份文件，点「下载」时只剩下子文件夹。
      if (place === 'downloads') fs.renameSync(path.join(kit.downloads, '示例合同.pdf'), path.join(nested, '示例合同.pdf'))
      unwrap(await choose(place))
      const detail = await until(read(companionId), ({ state }) => state === 'idle')
      expect(detail.result).toBeNull()
      const places = [{ place: 'downloads', fileCount: place === 'desktop' ? 1 : 0 }, { place: 'desktop', fileCount: 0 }]
      expect(detail.tidyPlaces).toEqual(places)
      const listed = events.flatMap((event) => event.type === 'companion-changed' && event.detail.state === 'idle' ? [event.detail] : [])
      expect(listed.at(-1)?.tidyPlaces).toEqual(places)
      expect(kit.requests).toHaveLength(0)
      expect(buildBotMessages(unwrap(await service.getOverview()))).toEqual([])
    }
    expect(events.flatMap((event) => event.type === 'overview-changed' ? buildBotMessages(event.overview) : [])).toEqual([])

    kit.chosen = nested
    kit.answer = (request) => handOver(request, planFor(['合同', [1]]))
    unwrap(await choose('other'))
    const plan = await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(tidyOf(plan).files.map(({ name }) => name)).toEqual(['示例合同.pdf'])
    expect(kit.requests).toHaveLength(1)
    expect(buildBotMessages(unwrap(await service.getOverview()))).toMatchObject([{ category: 'waiting' }])
  })

  it('does not treat unclassified files as an empty choice', async () => {
    kit.write('资料.pdf')
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    const detail = await until(read(companionId), ({ state }) => state === 'idle')
    expect(detail.tidyPlaces).toEqual([])
    expect(kit.requests).toHaveLength(1)
    expect(buildBotMessages(unwrap(await service.getOverview()))).toMatchObject([{ category: 'task', detail: '没有找到能归类的文件' }])
  })

  it('restores the shortcuts on reopen without turning an empty choice into a task message', async () => {
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    kit.chosen = path.join(kit.home, '空目录')
    fs.mkdirSync(kit.chosen)
    unwrap(await service.chooseTidyFolder({ companionId, place: 'other', clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'idle')
    await restart()
    kit.write('发票.pdf')
    expect(buildBotMessages(unwrap(await service.getOverview()))).toEqual([])
    expect(unwrap(await read(companionId)()).tidyPlaces).toEqual([{ place: 'downloads', fileCount: 1 }, { place: 'desktop', fileCount: 0 }])
    await kit.clock.advance(8 * day)
    expect(buildBotMessages(unwrap(await service.getOverview()))).toMatchObject([{ category: 'task', detail: '没有需要整理的文件' }])
  })

  it('lists, waits, moves only after the customer confirms, and restores', async () => {
    const detail = await planned()
    expect(detail).toMatchObject({ statusLabel: '整理方案待确认', attentionText: '将 2 个文件整理到 2 个文件夹', folder: { displayName: '下载' } })
    expect(fs.readdirSync(kit.downloads).sort()).toEqual(['a.pdf', 'b.jpg'])
    const { companionId } = detail
    const { planId, revision, folders } = tidyOf(detail)
    const renamed = unwrap(await service.updateTidyPlan({ companionId, planId, revision, renameFolder: { folderId: folders[1]!.folderId, name: '商品照片' } }))
    expect(await service.confirmTidyPlan({ companionId, planId, revision })).toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } })
    expect(fs.readdirSync(kit.downloads).sort()).toEqual(['a.pdf', 'b.jpg'])
    unwrap(await service.confirmTidyPlan({ companionId, planId, revision: tidyOf(renamed).revision }))
    const moved = await until(read(companionId), ({ state }) => state === 'idle')
    expect(moved.statusLabel).toBe('已整理 2 个文件')
    expect(fs.existsSync(path.join(kit.downloads, '商品照片', 'b.jpg'))).toBe(true)
    unwrap(await service.restoreTidyPlan({ companionId, planId }))
    expect((await until(read(companionId), ({ state }) => state === 'idle')).statusLabel).toBe('已还原 2 个文件')
    expect(fs.readdirSync(kit.downloads).sort()).toEqual(['a.pdf', 'b.jpg'])
    expect(kit.requests).toHaveLength(1)
  })

  it('never hands a full path or the account name to the renderer', async () => {
    const detail = await planned()
    const seen = JSON.stringify([detail, unwrap(await service.getOverview())])
    expect(seen).not.toContain(kit.home)
    expect(seen).not.toContain(JSON.stringify(kit.home).slice(1, -1))
  })

  it('reports an interrupted move and finishes it without asking the model again', async () => {
    const detail = await planned()
    const { companionId } = detail
    const { planId, revision } = tidyOf(detail)
    unwrap(await service.confirmTidyPlan({ companionId, planId, revision }))
    await until(read(companionId), ({ state }) => state === 'idle')
    // 断在搬动中间：硬盘上的记录写着正在搬，b 还在原处。
    fs.renameSync(path.join(kit.downloads, '照片/b.jpg'), path.join(kit.downloads, 'b.jpg'))
    await service.dispose()
    editStored(companionId, (bot) => { (bot.tidy as { phase: string }).phase = 'moving' })
    service = kit.createService()
    await service.start()
    const interrupted = unwrap(await service.getCompanion({ companionId }))
    expect(interrupted.statusLabel).toBe('整理未完成')
    expect(tidyOf(interrupted).notMoved.map(({ name }) => name)).toEqual(['b.jpg'])
    unwrap(await service.continueTidyPlan({ companionId, planId }))
    expect((await until(read(companionId), ({ state }) => state === 'idle')).statusLabel).toBe('已整理 2 个文件')
    expect(kit.requests).toHaveLength(1)
  })

  it('opens only what is still a real folder', async () => {
    const detail = await planned()
    const { companionId } = detail
    const { planId, revision, folders } = tidyOf(detail)
    unwrap(await service.confirmTidyPlan({ companionId, planId, revision }))
    await until(read(companionId), ({ state }) => state === 'idle')
    const folderId = folders[0]!.folderId
    const inner = path.join(kit.downloads, '合同')
    unwrap(await service.openTidyFolder({ companionId, folderId }))
    expect(kit.opened).toEqual([inner])
    const missing = { ok: false, error: { code: 'FOLDER_UNAVAILABLE', customerMessage: '找不到这个文件夹' } }
    fs.renameSync(inner, path.join(kit.home, 'elsewhere'))
    expect(await service.openTidyFolder({ companionId, folderId })).toMatchObject(missing)
    fs.writeFileSync(inner, 'a file now')
    expect(await service.openTidyFolder({ companionId, folderId })).toMatchObject(missing)
    fs.rmSync(inner)
    fs.symlinkSync(path.join(kit.home, 'elsewhere'), inner, 'junction')
    expect(await service.openTidyFolder({ companionId, folderId })).toMatchObject(missing)
    await fs.promises.rm(inner)
    fs.renameSync(kit.downloads, path.join(kit.home, 'moved-away'))
    fs.writeFileSync(kit.downloads, 'a file now')
    expect(await service.openTidyFolder({ companionId })).toMatchObject(missing)
    expect(kit.opened).toHaveLength(1)
  })

  it('refuses the home folder, our own data and an elevated process', async () => {
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    kit.chosen = kit.home
    expect(await service.chooseTidyFolder({ companionId, place: 'other', clientRequestId: requestId() })).toMatchObject({ ok: false, error: { code: 'FOLDER_NOT_ALLOWED' } })
    kit.elevated = true
    expect(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() })).toMatchObject({ ok: false, error: { code: 'FOLDER_NOT_ALLOWED' } })
    expect(kit.requests).toHaveLength(0)
  })
})

function editStored(botId: string, edit: (bot: Record<string, unknown>) => void): void {
  const file = path.join(kit.userData, 'companions/v1/xm-account/user-7', botId, 'bot.dat')
  const bot = JSON.parse(kit.storage.decryptString(Buffer.from(fs.readFileSync(file, 'utf8'), 'base64'))) as Record<string, unknown>
  edit(bot)
  fs.writeFileSync(file, kit.storage.encryptString(JSON.stringify(bot)).toString('base64'))
}

describe('schedule', () => {
  it('runs on time, then skips while the plan waits for the customer', async () => {
    const { companionId } = await planned()
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '12:00' } }))
    await kit.clock.advance(day)
    const detail = unwrap(await service.getCompanion({ companionId }))
    expect(kit.requests).toHaveLength(1)
    expect(detail.history[0]).toMatchObject({ outcome: 'skipped-awaiting-customer', summary: '未运行，上次待确认' })
  })

  it('makes up only the latest missed run and does not repeat it after a restart', async () => {
    const { companionId } = await planned()
    const { planId } = tidyOf(unwrap(await service.getCompanion({ companionId })))
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '12:00' } }))
    unwrap(await service.confirmTidyPlan({ companionId, planId, revision: 1 }))
    await until(read(companionId), ({ state }) => state === 'idle')
    kit.write('c.txt')
    kit.answer = (request) => handOver(request, planFor(['文档', [1]]))
    kit.clock.jump('2026-12-28T15:00:00')
    await kit.clock.advance(120_000)
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(kit.requests).toHaveLength(2)
    await restart()
    await kit.clock.advance(120_000)
    expect(kit.requests).toHaveLength(2)
  })

  it('keeps running after the clock was wrong for a while', async () => {
    const { companionId } = await planned()
    kit.clock.jump('2027-12-26T10:00:00')
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '12:00' } }))
    kit.clock.jump('2026-12-26T10:00:00')
    await kit.clock.advance(2 * day)
    await restart()
    await kit.clock.advance(day)
    const { history } = unwrap(await service.getCompanion({ companionId }))
    expect(history.filter(({ outcome }) => outcome === 'skipped-awaiting-customer')).toHaveLength(3)
  })

  it('does not run or make up anything while paused', async () => {
    const { companionId } = await planned()
    const { planId } = tidyOf(unwrap(await service.getCompanion({ companionId })))
    unwrap(await service.confirmTidyPlan({ companionId, planId, revision: 1 }))
    await until(read(companionId), ({ state }) => state === 'idle')
    kit.write('c.txt')
    unwrap(await service.pause({ companionId }))
    await kit.clock.advance(10 * day)
    unwrap(await service.resume({ companionId }))
    await kit.clock.advance(120_000)
    expect(kit.requests).toHaveLength(1)
  })
})

/** 请求已经交出去，等客户那边动作。 */
async function waiting(): Promise<{ companionId: string; release: (answer: string) => void }> {
  kit.write('a.pdf')
  let release!: (answer: string) => void
  kit.answer = async (request) => {
    await request.onHandedOver({ group: 'g', model: 'm' })
    return new Promise((resolve) => { release = resolve })
  }
  const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
  unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
  await until(read(companionId), () => release !== undefined)
  return { companionId, release: (answer) => release(answer) }
}

/** 点了「重启并安装」，新版本没装上，星芒还开着。 */
describe('a quit that was called off', () => {
  const unauthenticated = { ok: false, error: { code: 'UNAUTHENTICATED' } }

  it('goes on as if nothing had happened, the way the app connects it', async () => {
    system.folder = kit.downloads
    const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
    const completeOnce = vi.fn(async () => { throw new Error('用例里不许问模型') })
    const runtime = createBotsRuntime({
      platform: 'linux', userDataDirectory: kit.userData, accountSessionReady: Promise.resolve(), mainWindow: () => null,
      runtimeLog: { log: vi.fn(), exception: vi.fn() }, hostOptions: {},
      readAccountLease: () => lease, captureAccount: () => ({ lease, isCurrent: () => true }),
      currentBusiness: () => ({
        aiOutputPlacement: { root: kit.userData },
        chatCredentials: { listGroups: async () => [{ name: 'default' }], prepareGroup: async () => ({ models: ['deepseek-v3'] }) },
        chatService: { completeOnce },
      }),
    } as unknown as UiDomainEnvironment)
    try {
      const { companionId } = unwrap(await runtime.service.addPreset({ kind: 'tidy' }))
      const events: CompanionDomainEvent[] = []
      runtime.service.subscribe((event) => { events.push(event) })
      const told = vi.fn()
      runtime.messages!.subscribe(told)

      await runtime.prepareToQuit?.()
      runtime.resumed?.()
      runtime.transitionSettled?.()
      expect(await runtime.service.getOverview()).toMatchObject(unauthenticated)
      expect(completeOnce).not.toHaveBeenCalled()

      await runtime.quitAborted?.()
      expect(await runtime.service.getOverview()).toMatchObject({ ok: true, data: { companions: [{ companionId }] } })
      // 页面和消息中心只听这一声，不用重新打开。
      expect(events).toMatchObject([{ type: 'overview-changed', sessionRevision: 1, overview: { companions: [{ companionId }] } }])
      expect(told).toHaveBeenCalledOnce()
      expect(completeOnce).not.toHaveBeenCalled()
    } finally {
      runtime.dispose?.()
    }
    expect(await runtime.service.getOverview()).toMatchObject(unauthenticated)
  })

  it('does not ask the model again for the run it stopped', async () => {
    const { companionId, release } = await waiting()
    await Promise.all([service.suspend(), service.suspend()])
    expect(kit.requests[0]?.signal.aborted).toBe(true)
    release(planFor(['合同', [1]]))
    await settle()
    expect(kit.clock.timerCount()).toBe(0)
    await service.reopen()
    await kit.clock.advance(day / 24)
    expect(unwrap(await service.getCompanion({ companionId }))).toMatchObject({ state: 'stopped', stopReason: 'result-unknown', result: null })
    expect(kit.requests).toHaveLength(1)
    kit.answer = (request) => handOver(request, planFor(['合同', [1]]))
    unwrap(await service.continueRun({ companionId, clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(kit.requests).toHaveLength(2)
  })

  it('runs nothing that comes due in between, whatever calls on it, and makes it up once', async () => {
    kit.write('a.pdf')
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'idle')
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '12:00' } }))
    expect(kit.requests).toHaveLength(1)

    await service.suspend()
    kit.clock.jump('2026-12-24T12:01:00')
    service.wake()
    await service.start()
    kit.signIn('7')
    await kit.clock.advance(day / 24)
    expect(kit.clock.timerCount()).toBe(0)
    expect(kit.requests).toHaveLength(1)

    await service.reopen()
    await kit.clock.advance(120_000)
    await until(read(companionId), ({ state }) => state === 'idle')
    expect(kit.requests).toHaveLength(2)
    await kit.clock.advance(day / 2)
    expect(kit.requests).toHaveLength(2)
  })

  it('opens nothing when nobody is signed in by then, and the next customer sees only their own', async () => {
    unwrap(await service.addPreset({ kind: 'tidy' }))
    const events: CompanionDomainEvent[] = []
    service.subscribe((event) => { events.push(event) })
    await service.suspend()
    kit.signOut()
    await service.reopen()
    expect(events).toEqual([])
    expect(await service.getOverview()).toMatchObject(unauthenticated)
    expect(kit.clock.timerCount()).toBe(0)

    await service.suspend()
    kit.signIn('8')
    expect(await service.getOverview()).toMatchObject(unauthenticated)
    await service.reopen()
    expect(events).toMatchObject([{ type: 'overview-changed', overview: { companions: [] } }])
    kit.signIn('7')
    expect(unwrap(await service.getOverview()).companions).toHaveLength(1)
  })

  it('stops for good when the customer really quits afterwards', async () => {
    const { companionId } = await planned()
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '12:00' } }))
    await service.suspend()
    await service.reopen()
    expect(kit.clock.timerCount()).toBe(1)
    expect(kit.watcherCount()).toBe(1)

    await service.suspend()
    await service.dispose()
    await service.reopen()
    await service.start()
    await kit.clock.advance(3 * day)
    expect(await service.getOverview()).toMatchObject(unauthenticated)
    expect(kit.clock.timerCount()).toBe(0)
    expect(kit.watcherCount()).toBe(0)
    expect(kit.requests).toHaveLength(1)
  })
})

describe('stopping', () => {
  it('pauses the schedule but delivers the current plan and keeps it actionable after restart', async () => {
    const { companionId, release } = await waiting()
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '12:00' } }))
    const paused = unwrap(await service.pause({ companionId }))
    expect(paused).toMatchObject({ state: 'running', statusLabel: '分析文件中', schedulePaused: true, nextRunAt: null, currentRun: null })
    expect(kit.requests[0]?.signal.aborted).toBe(false)
    release(planFor(['合同', [1]]))
    const ready = await until(read(companionId), ({ state }) => state !== 'running')
    expect(ready).toMatchObject({ state: 'awaiting-confirmation', schedulePaused: true, needsCustomer: true, nextRunAt: null, currentRun: { outcome: 'awaiting-confirmation' } })
    expect(await service.runNow({ companionId, clientRequestId: requestId() })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    await restart()
    await kit.clock.advance(2 * day)
    expect(unwrap(await service.getOverview()).companions[0]).toMatchObject({ state: 'awaiting-confirmation', schedulePaused: true, needsCustomer: true })
    const { planId, revision } = tidyOf(ready)
    unwrap(await service.confirmTidyPlan({ companionId, planId, revision }))
    const done = await until(read(companionId), ({ state }) => state !== 'running')
    expect(done).toMatchObject({ state: 'paused', nextRunAt: null, result: { phase: 'moved' }, history: [] })
    kit.write('b.pdf')
    await kit.clock.advance(2 * day)
    expect(kit.requests).toHaveLength(1)
    kit.answer = (request) => handOver(request, planFor())
    expect(unwrap(await service.resume({ companionId }))).toMatchObject({ state: 'idle', schedulePaused: false, nextRunAt: expect.any(String) })
    await kit.clock.advance(day)
    await until(read(companionId), ({ state }) => state === 'idle')
    expect(kit.requests).toHaveLength(2)
  })

  it('can rearm a schedule without interrupting or repeating the active run', async () => {
    const { companionId, release } = await waiting()
    unwrap(await service.pause({ companionId }))
    expect(unwrap(await service.resume({ companionId }))).toMatchObject({ state: 'running', schedulePaused: false, nextRunAt: expect.any(String) })
    expect(kit.requests[0]?.signal.aborted).toBe(false)
    release(planFor())
    expect(await until(read(companionId), ({ state }) => state !== 'running')).toMatchObject({ state: 'idle', currentRun: { outcome: 'completed' } })
    expect(kit.requests).toHaveLength(1)
  })

  it('keeps a claimed scheduled run in the queue and records its result while paused', async () => {
    await service.dispose()
    let release!: () => void
    service = kit.createService({ limiter: { acquire: (options) => new Promise<void>((resolve) => {
      release = resolve
      options?.onQueued?.()
    }) } })
    await service.start()
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'idle')
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '10:01' } }))
    kit.write('a.pdf')
    await kit.clock.advance(120_000)
    await until(read(companionId), ({ state }) => state === 'queued')
    expect(unwrap(await service.pause({ companionId }))).toMatchObject({ state: 'queued', schedulePaused: true, nextRunAt: null })
    expect(kit.requests).toHaveLength(0)
    release()
    const done = await until(read(companionId), ({ state }) => state !== 'queued' && state !== 'running')
    expect(done).toMatchObject({ state: 'paused', nextRunAt: null, currentRun: { outcome: 'completed', scheduledFor: expect.any(String) } })
    await restart()
    await kit.clock.advance(2 * day)
    expect(kit.requests).toHaveLength(1)
  })

  it('keeps a failed run recoverable without restarting the paused schedule', async () => {
    const { companionId } = await waiting()
    unwrap(await service.pause({ companionId }))
    await restart()
    expect(unwrap(await service.getCompanion({ companionId }))).toMatchObject({ state: 'stopped', stopReason: 'result-unknown', schedulePaused: true, needsCustomer: true })
    kit.answer = (request) => handOver(request, planFor())
    unwrap(await service.continueRun({ companionId, clientRequestId: requestId() }))
    const done = await until(read(companionId), ({ state }) => state !== 'running')
    expect(done).toMatchObject({ state: 'paused', nextRunAt: null, currentRun: { outcome: 'completed' } })
    await kit.clock.advance(2 * day)
    expect(kit.requests).toHaveLength(2)
  })

  it('reports a late failure when only the schedule was paused', async () => {
    kit.write('a.pdf')
    let fail!: (error: Error) => void
    kit.answer = () => new Promise((_, reject) => { fail = reject })
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    await until(read(companionId), () => fail !== undefined)
    unwrap(await service.pause({ companionId }))
    fail(new UnattendedModelError('not-sent', 'other', networkFailureMessages.offline))
    const failed = await until(read(companionId), ({ state }) => state !== 'running')
    expect(failed).toMatchObject({ state: 'paused', nextRunAt: null, currentRun: { outcome: 'failed', summary: networkFailureMessages.offline } })
    expect(kit.requests).toHaveLength(1)
  })

  it('keeps a paused folder analysis stopped when its model request fails after an explicit stop', async () => {
    kit.write('a.pdf')
    let fail!: (error: Error) => void
    kit.answer = () => new Promise((_, reject) => { fail = reject })
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    await until(read(companionId), () => fail !== undefined)
    const paused = { state: 'paused', statusLabel: '已暂停', stopDetail: null, currentRun: { outcome: 'stopped' } }
    expect(unwrap(await service.pause({ companionId }))).toMatchObject({ state: 'running', schedulePaused: true })
    expect(unwrap(await service.stopRun({ companionId }))).toMatchObject(paused)
    expect(kit.requests[0]?.signal.aborted).toBe(true)
    fail(new UnattendedModelError('not-sent', 'other', networkFailureMessages.offline))
    await settle()
    expect(unwrap(await service.getCompanion({ companionId }))).toMatchObject(paused)
    await restart()
    await kit.clock.advance(8 * day)
    expect(unwrap(await service.getCompanion({ companionId }))).toMatchObject(paused)
    expect(kit.requests).toHaveLength(1)
  })

  it('stops at once and drops the late answer when explicitly stopped after pausing', async () => {
    const { companionId, release } = await waiting()
    expect(unwrap(await service.pause({ companionId })).state).toBe('running')
    expect(unwrap(await service.stopRun({ companionId })).state).toBe('paused')
    expect(kit.requests[0]?.signal.aborted).toBe(true)
    release(planFor(['合同', [1]]))
    await settle()
    expect(unwrap(await service.getCompanion({ companionId }))).toMatchObject({ state: 'paused', result: null, currentRun: { outcome: 'stopped' } })
  })

  it('aborts on sign-out and never writes the late answer, even after signing back in', async () => {
    const { companionId, release } = await waiting()
    kit.signIn('8')
    expect(kit.requests[0]?.signal.aborted).toBe(true)
    expect(unwrap(await service.getOverview()).companions).toEqual([])
    expect(await service.getCompanion({ companionId })).toMatchObject({ ok: false, error: { code: 'COMPANION_NOT_FOUND' } })
    kit.signIn('7')
    release(planFor(['合同', [1]]))
    await settle()
    expect(unwrap(await service.getCompanion({ companionId }))).toMatchObject({ state: 'stopped', stopReason: 'result-unknown', result: null })
    expect(kit.requests).toHaveLength(1)
  })

  it('does not resend after a power loss, and asks again only when the customer continues', async () => {
    const { companionId } = await waiting()
    await restart()
    await kit.clock.advance(14 * day)
    expect(unwrap(await service.getCompanion({ companionId })).stopReason).toBe('result-unknown')
    expect(kit.requests).toHaveLength(1)
    kit.write('later.txt')
    kit.answer = (request) => handOver(request, planFor(['合同', [1]]))
    unwrap(await service.continueRun({ companionId, clientRequestId: requestId() }))
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(kit.requests[1]?.messages).toEqual(kit.requests[0]?.messages)
  })

  it('reads an answer that was already saved without asking again', async () => {
    const { companionId } = await waiting()
    await service.dispose()
    editStored(companionId, (bot) => { Object.assign(bot.run as object, { phase: 'answered', answer: planFor(['合同', [1]]) }) })
    service = kit.createService()
    await service.start()
    await until(read(companionId), ({ state }) => state === 'awaiting-confirmation')
    expect(kit.requests).toHaveLength(1)
  })

  it('stops after one hour', async () => {
    const { companionId } = await waiting()
    await kit.clock.advance(61 * 60_000)
    expect((await until(read(companionId), ({ state }) => state === 'stopped')).stopReason).toBe('ran-too-long')
    expect(kit.requests[0]?.signal.aborted).toBe(true)
  })

  it('removes, can undo, and forgets for good a minute later', async () => {
    const { companionId } = await waiting()
    const { undoToken } = unwrap(await service.remove({ companionId }))
    expect(unwrap(await service.getOverview()).companions).toEqual([])
    unwrap(await service.undoRemove({ undoToken }))
    const second = unwrap(await service.remove({ companionId }))
    await kit.clock.advance(61_000)
    expect(await service.undoRemove(second)).toMatchObject({ ok: false, error: { code: 'REQUEST_NOT_FOUND' } })
    expect(fs.existsSync(path.join(kit.userData, 'companions/v1/xm-account/user-7', companionId))).toBe(false)
  })
})

describe('failures', () => {
  it.each([
    ['tidy', 'API key 额度已用完', `请求未发出。${relayQuotaFailureMessages.keyLimit}`],
    ['draft', 'API key 额度已用完', `请求未发出。${relayQuotaFailureMessages.keyLimit}`],
    ['tidy', '请求过于频繁', '请求未发出，请稍后重试'],
  ] as const)('explains a first model list failure for a sub2api %s bot: %s', async (task, message, summary) => {
    // 历史账号靠已有的聊天密钥列模型，这一步就可能遇到 429，还没交出生成请求。
    const relayFetch = vi.fn(async () => Response.json({ error: { message: `${message} /private/notes` } }, { status: 429 }))
    const store = new AppSettingsStore(path.join(kit.userData, 'settings.json'), kit.home)
    const provisionCliKey = vi.fn(async () => { throw new Error('unexpected provisioning') })
    const credentials = createChatCredentialCoordinator({
      accountService: {
        getActiveSiteId: () => 'solov-api',
        getSessionState: () => ({ authenticated: true, account: { userId: 7, username: 'tester', group: null, role: null, quota: null, usedQuota: null } }),
        listUsableGroups: async () => [{ name: 'other', description: '', ratio: 1 }],
        listKeys: async () => ({ page: 1, pageSize: 10, total: 0, keys: [] }),
        provisionCliKey,
      },
      keyStore: {
        read: async () => [{ userId: 7, group: 'other', keyId: 1, keyName: 'xingmang-chat', key: 'fake' }],
        captureRevision: () => 0, upsert: async () => false, remove: async () => undefined,
      },
      modelService: createServiceContext(store, { relayFetch, getRelaySiteId: () => 'solov-api' }),
    })
    const completeOnce = vi.fn(async () => { throw new Error('unexpected generation') })
    kit.answer = createUnattendedModelClient({
      chat: { completeOnce }, listGroups: credentials.listGroups,
      listModels: async (group) => (await credentials.prepareGroup(group)).models,
      currentAccount: () => ({ userId: 7, epoch: 1 }),
    }).complete
    // Bot 和草稿都在保存后通知页面，慢盘上也等到这次失败真的记下来。
    const failureSaved = new Promise<void>((resolve) => {
      const unsubscribe = service.subscribe((event) => {
        if (event.type === 'companion-changed' && event.detail.currentRun?.outcome === 'failed'
          || event.type === 'draft-changed' && event.draft.phase === 'failed') {
          unsubscribe()
          resolve()
        }
      })
    })
    if (task === 'tidy') {
      kit.write('a.pdf')
      const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
      unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
      await failureSaved
      const failed = unwrap(await service.getCompanion({ companionId }))
      expect(failed).toMatchObject({ stopReason: null, stopDetail: `请求 AI：${summary}`, currentRun: { outcome: 'failed', summary } })
    } else {
      unwrap(await service.describeDraft({ request: '每天核对销售表', clientRequestId: requestId() }))
      await failureSaved
      expect(unwrap(await service.getOverview()).draft).toMatchObject({ phase: 'failed', failureMessage: summary })
    }
    expect(relayFetch).toHaveBeenCalledTimes(1)
    expect(provisionCliKey).not.toHaveBeenCalled()
    expect(completeOnce).not.toHaveBeenCalled()
  })

  it.each([
    ['new-api', null, '', '请求未发出'],
    ['new-api', 403, 'token quota is not enough', 'AI 服务未接受请求'],
    ['sub2api', 429, 'API key 额度已用完', 'AI 服务未接受请求'],
  ] as const)('directs a bot to the key limit setting on %s (response status %s)', async (backend, status, message, stage) => {
    kit.write('a.pdf')
    const models = ['deepseek-flash']
    const fetchImpl = vi.fn(async () => Response.json({ error: { message: `${message} /private/notes` } }, { status: status ?? 500 }))
    const chat = createAiChatService({
      backend, fetchImpl, emit: () => undefined,
      credentialCoordinator: {
        async resolveCredential(group) {
          if (status === null) throw new ChatKeyQuotaExhaustedError()
          return { userId: 7, group, models, keyCreated: false, apiKey: 'fake', keyId: 1, keyName: 'k' }
        },
      },
    })
    const model = createUnattendedModelClient({
      chat, listGroups: async () => [{ name: 'other' }], listModels: async () => models,
      currentAccount: () => ({ userId: 7, epoch: 1 }),
    })
    kit.answer = model.complete
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    const failed = await until(read(companionId), ({ state, currentRun }) => state === 'idle' && currentRun !== null)
    const summary = `${stage}。${relayQuotaFailureMessages.keyLimit}`
    expect(failed).toMatchObject({ stopReason: null, stopDetail: `请求 AI：${summary}`, currentRun: { outcome: 'failed', summary } })
    expect(failed.stopDetail).toContain('设置 › API Key')
    expect(failed.stopDetail).toContain('改额度')
    expect(failed.stopDetail).not.toMatch(/充值|private/)
    // 已失败的这一轮不能重发。文件整理默认每周一次，下周到点要重新看目录，不重放上周的材料。
    await restart()
    await kit.clock.advance(6 * day)
    expect(kit.requests).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(status === null ? 0 : 1)
    fs.renameSync(path.join(kit.downloads, 'a.pdf'), path.join(kit.home, 'a.pdf'))
    await kit.clock.advance(2 * day)
    const next = unwrap(await service.getCompanion({ companionId }))
    expect(next.currentRun).toMatchObject({ scheduledFor: failed.nextRunAt, summary: '没有需要整理的文件' })
    expect(next.currentRun?.runId).not.toBe(failed.currentRun?.runId)
    expect(kit.requests).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(status === null ? 0 : 1)
  })

  it.each([
    [new UnattendedModelError('not-sent', 'other', networkFailureMessages.offline), networkFailureMessages.offline],
    [new UnattendedModelError('not-sent', 'other', '暂时无法连接 AI 服务，请稍后重试'), '未能连接 AI 服务，请检查网络后重试'],
    [new UnattendedModelError('not-sent', 'signed-out', '请先登录'), '请求未发出，请重新登录后重试'],
    [new UnattendedModelError('not-sent', 'other', '无法准备所选分组，请检查登录状态和密钥'), '请求未发出，请检查登录状态后重试'],
    [new UnattendedModelError('not-sent', 'other', '无法保存运行记录，本次未发送'), '运行记录未能保存，请检查磁盘空间后重试'],
    [new UnattendedModelError('not-sent', 'other', '材料过长，请减少'), '请求未发出，请减少材料后重试'],
    [new UnattendedModelError('not-sent', 'canceled', '已停止'), '请求已取消，如需继续请重新运行'],
    [new UnattendedModelError('not-sent', 'other', '内部详情 /private/notes'), '请求未发出，请稍后重试'],
    [new UnattendedModelError('rejected', 'other', '内部详情 /private/notes'), 'AI 服务未接受请求，请稍后重试'],
    [new UnattendedModelError('rejected', 'other', '请求过于频繁，请稍后重试'), 'AI 服务未接受请求，请稍后重试'],
    [new UnattendedModelError('rejected', 'other', `${relayQuotaFailureMessages.keyLimit} /private/notes`), 'AI 服务未接受请求，请稍后重试'],
  ] as const)('explains a failed request without exposing private details: %s', async (error, summary) => {
    kit.write('a.pdf')
    kit.answer = () => Promise.reject(error)
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    const failed = await until(read(companionId), ({ state, currentRun }) => state === 'idle' && currentRun !== null)
    expect(failed).toMatchObject({ stopReason: null, stopDetail: `请求 AI：${summary}`, currentRun: { outcome: 'failed', summary } })
    expect(kit.requests).toHaveLength(1)
  })

  it.each([
    [new UnattendedModelError('rejected', 'insufficient-balance', '余额不足'), 'insufficient-balance'],
    [new UnattendedModelError('not-sent', 'unavailable', '没有型号'), 'ai-unavailable'],
    [new UnattendedModelError('unknown', 'other', 'AI 没有给出回答'), 'result-unknown'],
    [new UnattendedModelError('unknown', 'other', '断了'), 'result-unknown'],
    [new UnattendedModelError('unknown', 'other', relayQuotaFailureMessages.keyLimit), 'result-unknown'],
  ] as const)('stops at once and keeps the material: %s', async (error, stopReason) => {
    kit.write('a.pdf')
    kit.answer = () => Promise.reject(error)
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    expect((await until(read(companionId), ({ state }) => state === 'stopped')).stopReason).toBe(stopReason)
    await kit.clock.advance(8 * day)
    expect(kit.requests).toHaveLength(1)
  })

  it('says where and why the very first run failed', async () => {
    kit.write('a.pdf')
    kit.answer = (request) => handOver(request, '做不到')
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    const failed = await until(read(companionId), ({ state, currentRun }) => state === 'idle' && currentRun !== null)
    expect(failed).toMatchObject({ stopReason: null, stopDetail: '分析文件：AI 的回复无法识别', currentRun: { outcome: 'failed' }, result: null, olderResult: null })
  })

  it('stops after the same step fails three times across runs', async () => {
    kit.write('a.pdf')
    kit.answer = (request) => handOver(request, '做不到')
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    unwrap(await service.chooseTidyFolder({ companionId, place: 'downloads', clientRequestId: requestId() }))
    unwrap(await service.updateSettings({ companionId, schedule: { frequency: 'daily', time: '12:00' } }))
    await kit.clock.advance(5 * day)
    expect(kit.requests).toHaveLength(3)
    expect(unwrap(await service.getCompanion({ companionId }))).toMatchObject({ stopReason: 'failed-repeatedly', stopDetail: '分析文件：AI 的回复无法识别' })
  })

  it('refuses to keep anything when secure storage is missing', async () => {
    await service.dispose()
    kit.storage.available = false
    service = kit.createService()
    expect(await service.addPreset({ kind: 'tidy' })).toMatchObject({ ok: false, error: { code: 'SECURE_STORAGE_UNAVAILABLE' } })
    expect(fs.existsSync(kit.userData)).toBe(false)
  })

  it('asks for sign-in', async () => {
    kit.signOut()
    expect(await service.getOverview()).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } })
  })

  it('answers malformed input with an error instead of throwing', async () => {
    for (const input of [null, 1, 'x', {}, { companionId: '../../x' }, { companionId: 5 }]) {
      expect(await service.getCompanion(input as never)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    }
  })
})

describe('what stays on disk and in the log', () => {
  it('encrypts everything and logs no names', async () => {
    const detail = await planned()
    unwrap(await service.saveMemory({ companionId: detail.companionId, text: '老王的发票' }))
    const file = path.join(kit.userData, 'companions/v1/xm-account/user-7', detail.companionId, 'bot.dat')
    const raw = Buffer.from(fs.readFileSync(file, 'utf8'), 'base64').toString()
    for (const secret of ['a.pdf', '老王', 'Downloads']) expect(raw).not.toContain(secret)
    expect(kit.logs.join()).not.toMatch(/a\.pdf|老王|Downloads/)
  })

  it('leaves a file it cannot read alone', async () => {
    const { companionId } = await planned()
    await service.dispose()
    const file = path.join(kit.userData, 'companions/v1/xm-account/user-7', companionId, 'bot.dat')
    editStored(companionId, (bot) => { bot.version = 2 })
    const before = fs.readFileSync(file, 'utf8')
    service = kit.createService()
    await service.start()
    expect(unwrap(await service.getOverview()).companions).toEqual([])
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('keeps at most 200 memories', async () => {
    const { companionId } = unwrap(await service.addPreset({ kind: 'tidy' }))
    await service.dispose()
    editStored(companionId, (bot) => { bot.memories = Array.from({ length: 200 }, (_, index) => ({ memoryId: `m${index}`, text: '记' })) })
    service = kit.createService()
    expect(await service.saveMemory({ companionId, text: '再加一条' })).toMatchObject({ ok: false, error: { code: 'MEMORY_FULL', customerMessage: '已记满 200 条' } })
  })
})
