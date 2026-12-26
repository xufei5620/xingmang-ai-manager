import path from 'node:path'
import { clipboard, ClipboardItem, dialog, type BrowserWindow, type SaveDialogOptions } from 'electron'
import { writeClipboardPng } from '../../clipboard-image'
import { isRecord } from '../../input-guards'
import type { NewApiAccountProfileDetail, NewApiBalance } from '../../new-api-client'
import { buildQrModules } from '../../qr-modules'
import { relaySites } from '../../relay-sites'
import type { RelayBackendClient } from '../../relay-backend'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeBinaryFile, writeAtomicSafeUtf8File } from '../../safe-local-data'
import type { UiResult } from '../../ui-bridge/core/common'
import type {
  InvitesDomainEvent,
  InvitesDomainService,
  InvitesErrorCode,
  InvitesSummary,
  InviteTransferInput,
} from '../../ui-bridge/core/invites-contract'
import type { UiAccountTicket, UiDomainEnvironment, UiDomainRuntime } from './types'

export interface InvitesNativeActions {
  copyText(text: string): Promise<void>
  copyPng(png: Buffer): Promise<void>
  chooseSavePath(suggestedName: string): Promise<string | null>
}

/** 上次来看时有几位好友，只为了新来的那只鸟飞进来。读不到、写不进都不影响这一页。 */
export interface InviteVisitStore {
  read(account: string): Promise<number | null>
  write(account: string, count: number): Promise<void>
}

const maximumRecords = 100
const maximumRememberedAccounts = 50
const imageFileName = '星芒邀请图片.png'

function failure(code: InvitesErrorCode, customerMessage: string, retryable = false): UiResult<never, InvitesErrorCode> {
  return { ok: false, error: { code, customerMessage, retryable } }
}

function createNativeActions(mainWindow: () => BrowserWindow | null): InvitesNativeActions {
  return {
    copyText: async (text) => { await clipboard.writeText(text) },
    copyPng: (png) => writeClipboardPng(clipboard, (payload) => new ClipboardItem(payload), png),
    async chooseSavePath(suggestedName) {
      const options: SaveDialogOptions = { title: '保存邀请图片', defaultPath: suggestedName, filters: [{ name: 'PNG 图片', extensions: ['png'] }] }
      const parent = mainWindow()
      const result = parent && !parent.isDestroyed() ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
      return result.canceled ? null : result.filePath || null
    },
  }
}

export function createInviteVisitStore(userDataDirectory: string): InviteVisitStore {
  const directory = path.join(userDataDirectory, 'ui-invites')
  const filePath = path.join(directory, 'visits.json')
  async function readAll(): Promise<Map<string, number>> {
    const text = await readSafeUtf8File(filePath, '邀请记录', 64 * 1024)
    const value: unknown = text === null ? {} : JSON.parse(text)
    return new Map(isRecord(value)
      ? Object.entries(value).filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1]) && Number(entry[1]) >= 0)
      : [])
  }
  return {
    read: async (account) => (await readAll()).get(account) ?? null,
    async write(account, count) {
      const all = await readAll().catch(() => new Map<string, number>())
      all.delete(account)
      all.set(account, count)
      ensureSafeDataDirectory(directory, '邀请记录文件夹')
      await writeAtomicSafeUtf8File(filePath, JSON.stringify(Object.fromEntries([...all].slice(-maximumRememberedAccounts))), '邀请记录')
    },
  }
}

/** 邀请链接只由主程序拼：站点地址从站点表来，界面只拿到二维码的格子。 */
export function buildInviteLink(siteId: 'solov' | 'solov-api', code: string | null): string | null {
  const site = relaySites.find(({ id }) => id === siteId)
  if (!site || !code) return null
  const url = new URL('/register', site.websiteUrl)
  url.searchParams.set('aff', code)
  return url.href
}

function readCode(profile: Pick<NewApiAccountProfileDetail, 'affCode'>): string | null {
  const code = profile.affCode?.trim()
  // 邀请码会画在图上、放进剪贴板，奇怪的字符当没有。
  return code && /^[\w-]{1,64}$/.test(code) ? code : null
}

function readMoney(quota: number, quotaPerUnit: number): number {
  return Number.isFinite(quota) && quota > 0 ? quota / quotaPerUnit : 0
}

/**
 * 历史账号的后台给邀请名单，并且只收一次全转；星芒账号没有名单、可以只转一部分。
 * 名单读不到时那边也回空的，所以「有没有名单」按站点说，不按这一次读到几条说。
 */
export function buildInvitesSummary(
  siteId: 'xm' | 'api',
  profile: NewApiAccountProfileDetail,
  balance: Pick<NewApiBalance, 'quotaPerUnit' | 'displayAmount'>,
  lastSeenCount: number | null = null,
): InvitesSummary {
  const unit = balance.quotaPerUnit > 0 ? balance.quotaPerUnit : 1
  const code = readCode(profile)
  const link = buildInviteLink(siteId === 'xm' ? 'solov' : 'solov-api', code)
  const percent = profile.affRebateRatePercent
  const invitedCount = Number.isSafeInteger(profile.affCount) && profile.affCount > 0 ? profile.affCount : 0
  return {
    accountName: profile.displayName?.trim() || profile.username,
    balance: Number.isFinite(balance.displayAmount) ? balance.displayAmount : null,
    code,
    qr: link ? buildQrModules(link) : null,
    rebatePercent: typeof percent === 'number' && Number.isFinite(percent) && percent > 0 && percent <= 100 ? percent : null,
    invitedCount,
    joinedSinceLastVisit: lastSeenCount !== null && invitedCount > lastSeenCount,
    availableReward: readMoney(profile.affQuota, unit),
    totalReward: readMoney(profile.affHistoryQuota, unit),
    records: siteId === 'xm' ? null : (profile.invitees ?? []).slice(0, maximumRecords).map((invitee, index) => ({
      id: String(invitee.userId || `row-${index}`),
      account: invitee.email || invitee.username || '好友',
      joinedAt: invitee.createdAt && Number.isFinite(Date.parse(invitee.createdAt)) ? invitee.createdAt : null,
      earned: readMoney(invitee.totalRebate, unit),
    })),
    transferAllOnly: siteId === 'api',
  }
}

/**
 * 这次发给后台多少。历史账号只收和可转返利一分不差的全额，所以「全部」一律用后台给的原数；
 * 星芒账号按填的金额换成整数额度，比可转的多一点点也不发，回 null。要转全部由界面明确说「全部」，这里不猜。
 */
export function resolveTransferQuota(
  input: InviteTransferInput,
  available: number,
  quotaPerUnit: number,
  transferAllOnly: boolean,
): number | null {
  if (!Number.isFinite(available) || available <= 0) return null
  if (input.kind === 'all') return available
  if (transferAllOnly || !(quotaPerUnit > 0)) return null
  const quota = Math.round(input.amount * quotaPerUnit)
  return quota > 0 && quota <= available ? quota : null
}

interface KnownReward {
  readonly account: UiAccountTicket
  readonly code: string | null
  readonly affQuota: number
  readonly quotaPerUnit: number
}

export function createInvitesRuntime(
  environment: UiDomainEnvironment,
  native: InvitesNativeActions = createNativeActions(environment.mainWindow),
  visits: InviteVisitStore = createInviteVisitStore(environment.userDataDirectory),
): UiDomainRuntime<InvitesDomainService> | null {
  const client: Pick<RelayBackendClient, 'getProfile' | 'getBalance'> | undefined = environment.hostOptions.accountService
  if (!client) return null
  const listeners = new Set<(event: InvitesDomainEvent) => void>()
  let known: KnownReward | null = null
  let readEpoch = 0
  let transferring = 0
  let disposed = false

  function announce(account: UiAccountTicket): void {
    if (disposed || !account.isCurrent()) return
    for (const listener of [...listeners]) listener({ type: 'summary-changed', sessionRevision: account.lease.sessionRevision })
  }

  function knownFor(account: UiAccountTicket): KnownReward | null {
    return known && known.account.isCurrent()
      && known.account.lease.siteId === account.lease.siteId && known.account.lease.userId === account.lease.userId ? known : null
  }

  async function read(account: UiAccountTicket): Promise<InvitesSummary | null> {
    const epoch = readEpoch += 1
    const visitKey = `${account.lease.siteId}:${account.lease.userId}`
    const [profile, balance, lastSeen] = await Promise.all([client!.getProfile(), client!.getBalance(), visits.read(visitKey).catch(() => null)])
    if (disposed || !account.isCurrent() || profile.userId !== account.lease.userId) return null
    // 历史账号的邀请那一段单独读，读不到时回来的是一排 0。人人都有邀请码，没有就是没读到，不能当成 0 显示。
    if (account.lease.siteId === 'api' && readCode(profile) === null) throw new Error('邀请数据没有读到')
    // 转入做完之前发出去的读取，带回来的是旧数，不能拿来当下一次「全部转入」的依据。
    if (epoch === readEpoch && transferring === 0) {
      known = { account, code: readCode(profile), affQuota: profile.affQuota, quotaPerUnit: balance.quotaPerUnit }
    }
    const summary = buildInvitesSummary(account.lease.siteId, profile, balance, lastSeen)
    if (summary.invitedCount !== lastSeen) await visits.write(visitKey, summary.invitedCount).catch(() => undefined)
    return account.isCurrent() ? summary : null
  }

  async function copyShared(kind: 'code' | 'link'): Promise<UiResult<{ readonly copied: true }, InvitesErrorCode>> {
    const account = environment.captureAccount()
    if (!account) return failure('READ_FAILED', '请先登录')
    let code = knownFor(account)?.code
    if (code === undefined) {
      try {
        code = (await read(account))?.code ?? null
      } catch (error) {
        environment.runtimeLog.exception('main', 'invites.read-failed', error)
        return failure('READ_FAILED', '暂时读不到邀请码，请稍后再试', true)
      }
    }
    const text = kind === 'code' ? code : buildInviteLink(account.lease.siteId === 'xm' ? 'solov' : 'solov-api', code)
    if (!text) return failure('NO_INVITE_CODE', '这个账号暂时没有邀请码')
    if (!account.isCurrent()) return failure('COPY_FAILED', '账号已变化，请重新复制')
    try {
      await native.copyText(text)
      return { ok: true, data: { copied: true } }
    } catch (error) {
      environment.runtimeLog.exception('main', 'invites.copy-failed', error)
      return failure('COPY_FAILED', '没有复制成功，请再试一次', true)
    }
  }

  return {
    service: {
      async getSummary() {
        const account = environment.captureAccount()
        if (!account) return failure('READ_FAILED', '请先登录')
        try {
          const summary = await read(account)
          return summary ? { ok: true, data: summary } : failure('READ_FAILED', '账号已变化，请重新打开这一页')
        } catch (error) {
          environment.runtimeLog.exception('main', 'invites.read-failed', error)
          return failure('READ_FAILED', '暂时读不到邀请数据，请稍后再试', true)
        }
      },
      async transferReward(input) {
        const account = environment.captureAccount()
        if (!account) return failure('TRANSFER_REJECTED', '请先登录')
        if (transferring > 0) return failure('TRANSFER_REJECTED', '上一笔还在处理，请稍等')
        const reward = knownFor(account)
        // 上一笔说不准以后这里是空的：要先读到新的数字，才允许再发一次。
        if (!reward) return failure('TRANSFER_REJECTED', '请先刷新，核对可转入的金额')
        const quota = resolveTransferQuota(input, reward.affQuota, reward.quotaPerUnit, account.lease.siteId === 'api')
        if (quota === null) return failure('TRANSFER_REJECTED', '请核对可转入的金额')
        known = null
        readEpoch += 1
        transferring += 1
        try {
          const result = await environment.billing.service.topup.transferAffiliateQuota({ quota })
          if (result.ok) return { ok: true, data: { transferred: true } }
          switch (result.error.code) {
            case 'AFFILIATE_TRANSFER_REJECTED':
              return failure('TRANSFER_REJECTED', input.kind === 'amount' && input.amount < 1
                ? '没有转入，金额可能太小了，请填 1 以上再试'
                : '没有转入，请核对可转入的金额')
            // 这几种在发出去之前就停了，或者后台明确没收。
            case 'BACKEND_GUARD_BLOCKED':
              return failure('TRANSFER_REJECTED', '上一笔操作还在处理，请稍后再试')
            case 'INVALID_INPUT':
              return failure('TRANSFER_REJECTED', '没有转入，请核对可转入的金额')
            case 'UNSUPPORTED':
              return failure('TRANSFER_REJECTED', '这个账号暂时不能转入')
            case 'UNAUTHENTICATED':
              return failure('TRANSFER_REJECTED', '没有转入，请重新登录后再试')
            default:
              return failure('TRANSFER_UNCERTAIN', '没收到结果，返利可能已经转入，请核对余额')
          }
        } catch (error) {
          environment.runtimeLog.exception('main', 'invites.transfer-failed', error)
          return failure('TRANSFER_UNCERTAIN', '没收到结果，返利可能已经转入，请核对余额')
        } finally {
          transferring -= 1
          announce(account)
        }
      },
      copyCode: () => copyShared('code'),
      copyLink: () => copyShared('link'),
      async copyImage({ png }) {
        try {
          await native.copyPng(Buffer.from(png))
          return { ok: true, data: { copied: true } }
        } catch (error) {
          environment.runtimeLog.exception('main', 'invites.copy-image-failed', error)
          return failure('COPY_FAILED', '图片没有复制成功，请再试一次', true)
        }
      },
      async saveImage({ png }) {
        try {
          const target = await native.chooseSavePath(imageFileName)
          if (!target) return { ok: true, data: { saved: false } }
          await writeAtomicSafeBinaryFile(target, Buffer.from(png), '邀请图片', { mode: 0o644 })
          return { ok: true, data: { saved: true } }
        } catch (error) {
          environment.runtimeLog.exception('main', 'invites.save-image-failed', error)
          return failure('SAVE_FAILED', '图片没有保存成功，请换个位置再试', true)
        }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    accountChanged({ userChanged }) {
      if (userChanged) {
        known = null
        readEpoch += 1
      }
    },
    online() {
      const account = environment.captureAccount()
      if (account) announce(account)
    },
    // 返利转进余额是客户自己的钱换个地方，中途停下也不会扣钱。
    activeWork: () => [{ label: '返利转入', count: transferring, mayCost: false }],
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}
