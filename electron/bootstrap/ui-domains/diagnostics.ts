import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { nativeImage, safeStorage } from 'electron'
import { inspectAiImage } from '../../ai-asset-store'
import { buildDiagnosticBundle, describeBundleLogEntry, logReportFields, type BundleEnvironment } from '../../diagnostic-bundle/bundle'
import {
  checkFixCopies, checkItemId, presentCheckItems, resolveCheckFix, resolveOptionalInstall,
  type CheckFixKind, type OptionalInstallId,
} from '../../diagnostic-bundle/check-presentation'
import { buildLogExport, logViewLimit, presentLogEntries } from '../../diagnostic-bundle/log-view'
import { createBundleRedactor, type BundleRedactor } from '../../diagnostic-bundle/redactor'
import type { SetAsideMove } from '../../diagnostic-fixes'
import type { DiagnosticItem, DiagnosticsRunOptions } from '../../diagnostics'
import { hasFeedbackDescription, missingFeedbackDescription, retainsFeedbackDescription } from '../../feedback-message'
import { isRecord } from '../../input-guards'
import type { SourceMessage } from '../../message-center/types'
import { privacyPolicyUrl, resolveSupportServiceUrl, userAgreementUrl } from '../../relay-sites'
import { localPathPresentSync, writeAtomicSafeBinaryFile } from '../../safe-local-data'
import type { RendererMessageTarget } from '../../system-service'
import type { UiResult } from '../../ui-bridge/core/common'
import { SUPPORT_SCREENSHOT_MAX_BYTES } from '../../ui-bridge/core/diagnostics-contract'
import type {
  DiagnosticsActionStarted, DiagnosticsCheckRun, DiagnosticsCheckState, DiagnosticsDomainEvent, DiagnosticsDomainService,
  DiagnosticsErrorCode, DiagnosticsFixedItem, DiagnosticsOptionalItem, DiagnosticsSupportTopic,
} from '../../ui-bridge/core/diagnostics-contract'
import { createSupportDraftStore } from './support-draft-store'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

type Result<T> = UiResult<T, DiagnosticsErrorCode>

interface ActionOutcome {
  readonly ok: boolean
  readonly canceled?: true
  readonly customerMessage?: string
}

interface CheckRun {
  cancelled: boolean
}

const topicLabels: Readonly<Record<DiagnosticsSupportTopic, string>> = { problem: '遇到问题', billing: '充值与账单', suggestion: '功能建议' }
const repairSessionChanged: ActionOutcome = { ok: false, customerMessage: '登录状态已变化，请重新检测确认' }
const exportHistoryLimit = 20
const progressIntervalMs = 100
/** 先让首页检测完工具，接着用它的结果，不再起一轮。 */
const startupCheckDelayMs = 10_000

function ok<T>(data: T): Result<T> {
  return { ok: true, data }
}

function failed(code: DiagnosticsErrorCode, customerMessage: string, retryable = true): Result<never> {
  return { ok: false, error: { code, customerMessage, retryable } }
}

function privacyFailure(code: 'READ_FAILED' | 'WRITE_FAILED'): Result<never> {
  return failed(code, '内容未通过隐私检查，已停止操作')
}

function isSafeLogReference(value: string, redactor: BundleRedactor): boolean {
  // RuntimeLogStore 用 ISO 时间和“时间:进程号:序号”。进程号可能碰巧和数字用户名一样。
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(?::\d+:\d+)?$/.test(value) || redactor.text(value) === value
}

/** 各种安装进度都带 percent，有就用，没有就是不知道（不写成 0）。 */
export function readInstallPercent(payload: unknown): number | null {
  const percent = isRecord(payload) ? payload.percent : null
  return typeof percent === 'number' && Number.isFinite(percent) ? Math.min(Math.max(percent, 0), 100) : null
}

/** 同名的不盖，后面加编号。 */
export function resolveExportPath(directory: string, fileName: string, exists: (filePath: string) => boolean = localPathPresentSync): string {
  const { name, ext } = path.parse(fileName)
  for (let index = 1; index <= 100; index += 1) {
    const candidate = path.join(directory, index === 1 ? fileName : `${name}-${index}${ext}`)
    if (!exists(candidate)) return candidate
  }
  throw new Error('下载文件夹里同名的文件过多')
}

export function createDiagnosticsRuntime(environment: UiDomainEnvironment): UiDomainRuntime<DiagnosticsDomainService> {
  const { support, runtimeLog, systemService } = environment
  const drafts = createSupportDraftStore(environment.userDataDirectory, safeStorage)
  const listeners = new Set<(event: DiagnosticsDomainEvent) => void>()
  const machine = { platform: environment.platform, arch: support.arch }
  let disposed = false
  /** 换了人就加一：上一个人开始的事照做完，结果不写进下一个人的页面。 */
  let person = 0
  let revision = 0
  let run: DiagnosticsCheckRun = { status: 'idle' }
  let items: readonly DiagnosticItem[] = []
  let currentRun: CheckRun | null = null
  /** 修一项、撤一项都会改同一批设置，一次只做一件。 */
  let changing = false
  let lastProgressAt = 0
  const fixed = new Map<string, DiagnosticsFixedItem & { readonly kind: CheckFixKind; readonly move: SetAsideMove | null }>()
  const installs = new Map<OptionalInstallId, DiagnosticsOptionalItem['status']>()
  /** 这次已经装好的，检测结果里还写着没装。 */
  const installedNames = new Map<OptionalInstallId, string>()
  const exported = new Map<string, string>()
  let report: { readonly id: string; readonly text: string } | null = null
  /** 关掉弹窗再打开会重新要报告、重新截图，先要的那份晚做完也不能盖掉后要的。 */
  let reportRequests = 0
  let captureRequests = 0
  /** 设置里的「启动时检查运行环境」一次打开只看一回。 */
  let startupPending = true
  let startupReady = false
  let startupTimer: NodeJS.Timeout | null = null
  /** 那一次查出来的。`key` 认的是哪几项，下次打开还是这几项的，读过就不再算未读。 */
  let startupFound: { readonly key: string; readonly at: string } | null = null
  let startupMessages: readonly SourceMessage[] = []
  const messageListeners = new Set<(messages: readonly SourceMessage[]) => void>()
  let screenshot: { readonly id: string; readonly png: Buffer } | null = null

  function emit(event: DiagnosticsDomainEvent): void {
    if (disposed) return
    for (const listener of listeners) listener(event)
  }

  function checkState(): DiagnosticsCheckState {
    const presented = presentCheckItems([...items], machine)
    const optional = presented.optional.map((item) => ({ ...item, status: installs.get(item.id as OptionalInstallId) ?? item.status }))
    const known = new Set(optional.map(({ id }) => id))
    return {
      revision,
      run,
      issues: presented.issues,
      fixed: [...fixed.values()].map(({ id, label, undoable }) => ({ id, label, undoable })),
      optional: [
        ...optional,
        ...[...installedNames].filter(([id]) => !known.has(id)).map(([id, name]) => ({ id, name, status: { kind: 'installed' as const } })),
      ],
      // 修好的已经在“已修复”里，不在“正常”里再写一遍。
      healthy: presented.healthy.filter(({ id }) => !fixed.has(id)),
    }
  }

  function changed(): void {
    revision += 1
    emit({ type: 'check-changed', state: checkState() })
    // 正在重新检测、检测到一半停了的，照旧留着上次的，查完再说。
    if (startupFound && run.status !== 'done') return
    const messages = buildStartupMessages()
    if (JSON.stringify(messages) === JSON.stringify(startupMessages)) return
    startupMessages = messages
    for (const listener of messageListeners) listener(messages)
  }

  /** 都修好了就没有了。 */
  function buildStartupMessages(): readonly SourceMessage[] {
    if (!startupFound) return []
    const { issues } = checkState()
    const count = issues.length
    if (count === 0) return []
    const names = issues.slice(0, 3).map(({ title }) => title).join('、')
    return [{
      key: startupFound.key, category: 'waiting', title: `运行环境有 ${count} 项需要处理`, detail: count > 3 ? `${names}等` : names,
      at: startupFound.at, target: { kind: 'diagnosis' },
    }]
  }

  /** 登录好了才查：没登录看不到消息，查了也没人知道。 */
  async function checkOnStartup(): Promise<void> {
    if (!startupReady || !startupPending || disposed || !environment.readAccountLease()) return
    startupPending = false
    // 客户已经自己在查、在修了，不用再替他查。
    if (systemService.readStoredConfig().runDiagnosticsOnStartup !== true || currentRun || changing) return
    const startedBy = person
    await beginCheck({ reuseRecentScan: true })
    if (startedBy !== person || run.status !== 'done') return
    const { issues } = checkState()
    if (issues.length === 0) return
    const key = createHash('sha256').update(issues.map(({ id }) => id).sort().join('\n')).digest('hex').slice(0, 16)
    startupFound = { key, at: run.finishedAt }
    changed()
  }

  function createRedactor(secrets = support.redactionSecrets()): BundleRedactor {
    return createBundleRedactor({
      userHome: support.userHome,
      codexHome: support.codexHome,
      identityNames: support.identityNames,
      packageSite: support.packageSite,
      secrets,
    })
  }

  function replaceItem(next: DiagnosticItem): void {
    items = items.some(({ code }) => code === next.code)
      ? items.map((item) => item.code === next.code ? next : item)
      : [...items, next]
  }

  function beginCheck(options: DiagnosticsRunOptions): Promise<void> {
    const current: CheckRun = { cancelled: false }
    currentRun = current
    items = []
    run = { status: 'running', completed: 0, total: 0, currentName: '' }
    lastProgressAt = 0
    changed()
    return runCheck(current, options)
  }

  async function runCheck(current: CheckRun, options: DiagnosticsRunOptions): Promise<void> {
    try {
      const result = await support.runCheck(options, ({ completed, total, title }) => {
        if (current.cancelled || currentRun !== current) return
        run = { status: 'running', completed, total, currentName: title }
        // 几十项同时查，一项一发会把界面刷爆；最后那次由查完时发。
        if (Date.now() - lastProgressAt < progressIntervalMs) return
        lastProgressAt = Date.now()
        changed()
      })
      if (current.cancelled || currentRun !== current) return
      currentRun = null
      items = result.items
      installedNames.clear()
      for (const [id, { move }] of [...fixed]) {
        const stillFixed = items.some((item) => checkItemId(item.code) === id && (item.state === 'pass' || (move !== null && resolveCheckFix(item) === null)))
        if (!stillFixed) fixed.delete(id)
      }
      // 不适用的检查也执行过，但不会写入报告。沿用这一次进度里的总数。
      const total = run.status === 'running' && run.total > 0 ? run.total : result.items.length
      run = { status: 'done', total, finishedAt: result.generatedAt }
    } catch (error) {
      runtimeLog.exception('diagnostics', 'check.failed', error)
      if (current.cancelled || currentRun !== current) return
      currentRun = null
      run = { status: 'failed' }
    }
    changed()
  }

  /** 先回“开始了”，做完另发结果。抛出来的原文可能带路径，只记日志，界面用自己的说法。 */
  function startAction(event: string, work: () => Promise<ActionOutcome>, repairOwner?: number): Result<DiagnosticsActionStarted> {
    const actionId = randomUUID()
    void work().catch((error: unknown): ActionOutcome => {
      runtimeLog.exception('diagnostics', event, error)
      return { ok: false }
    }).then((outcome) => {
      if (repairOwner === undefined || repairOwner === person) changed()
      // 复查完成和通知页面是两步。中间换了人，旧结果不能再当作当前账号的修复结果。
      const result = repairOwner !== undefined && repairOwner !== person && !outcome.canceled ? repairSessionChanged : outcome
      emit({ type: 'action-settled', actionId, ...result })
    })
    return ok({ actionId })
  }

  /** 同一次处理会一起变的那几项（装 Node.js 时的 npm）放在 `together` 里一起重查，不留旧结果。 */
  async function recheck(code: string, startedBy: number, together: readonly string[] = []): Promise<DiagnosticItem | null> {
    const codes = [code, ...together]
    const result = await support.runCheck({ onlyCodes: codes })
    if (startedBy === person) {
      for (const item of result.items) if (codes.includes(item.code)) replaceItem(item)
    }
    return result.items.find((item) => item.code === code) ?? null
  }

  async function applyFix(kind: CheckFixKind, onMoved: (move: SetAsideMove) => void): Promise<{ canceled?: true; machineRemaining?: boolean; cleared?: readonly string[] }> {
    if (kind === 'install-node') {
      await systemService.installNodeRuntime(silentTarget())
      return {}
    }
    const owner = person
    if (kind === 'clear-user-proxy') {
      // 底层把所有未放行的清理都记作取消。只有客户自己取消才静默，登录变化由 fixIssue 提醒重新检测。
      let declined = false
      const { cleared, machineRemaining } = await support.clearStaleProxy(async (entries) => {
        if (disposed || person !== owner) return false
        const agreed = await support.confirm(
          '是否清除以下失效的代理设置？',
          `只清除当前 Windows 用户的以下设置，清除后不能撤销。若还要使用代理，请取消并打开代理软件。\n\n${entries}`,
          '清除',
        )
        declined = !agreed
        return agreed && !disposed && person === owner
      })
      return declined ? { canceled: true } : { cleared, machineRemaining }
    }
    // 删掉就找不回来，“全部修复”里也单独再问一次。
    if (kind === 'clear-user-overrides' && !await support.confirm(
      '是否删除另行设置的工具地址和密钥？',
      '将删除当前 Windows 用户下单独设置的工具地址和密钥，删除后不能撤销。依赖这些设置连接其他服务的方式将失效。',
      '删除',
    )) return { canceled: true }
    // 等待确认期间换了人，旧确认不能再用来删除设置。
    if (owner !== person) return {}
    return support.fix(kind, onMoved)
  }

  function silentTarget(onPayload?: (payload: unknown) => void): RendererMessageTarget {
    return { isDestroyed: () => disposed, send: (_channel, payload) => onPayload?.(payload) }
  }

  async function installOptional(id: OptionalInstallId, target: RendererMessageTarget): Promise<boolean> {
    switch (id) {
      case 'python': return (await systemService.installPythonRuntime(target)).installed
      case 'git': return (await systemService.installGitRuntime(target)).installed
      case 'codex-desktop': return Boolean(await systemService.installCodexDesktop(target))
      case 'claude':
      case 'codex':
      case 'grok':
        await systemService.installCli(id, target)
        return true
    }
  }

  async function writeExport(fileName: string, content: Buffer, count: number): Promise<Result<{ exportId: string; count: number; folderLabel: string }>> {
    const filePath = resolveExportPath(support.downloadsDirectory(), fileName)
    await writeAtomicSafeBinaryFile(filePath, content, '导出的文件')
    const exportId = randomUUID()
    exported.set(exportId, filePath)
    if (exported.size > exportHistoryLimit) exported.delete(exported.keys().next().value!)
    return ok({ exportId, count, folderLabel: '下载' })
  }

  async function guarded<T>(event: string, code: DiagnosticsErrorCode, customerMessage: string, work: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      return await work()
    } catch (error) {
      runtimeLog.exception('diagnostics', event, error)
      return failed(code, customerMessage)
    }
  }

  async function readEnvironment(): Promise<BundleEnvironment> {
    const [distribution, desktop] = await Promise.all([support.systemName(), support.linuxDesktop()])
    return {
      appVersion: support.appVersion,
      site: environment.readAccountLease()?.siteId ?? null,
      platform: environment.platform,
      arch: support.arch,
      osRelease: support.osRelease,
      ...(desktop ? { linux: { distribution, ...desktop } } : {}),
    }
  }

  function supportUrl(): string {
    const lease = environment.readAccountLease()
    // 没登录按这一包是哪个站的：两套安装包互不提对方。
    return resolveSupportServiceUrl(
      lease ? { authenticated: true, siteId: lease.siteId === 'api' ? 'solov-api' : 'solov' } : { authenticated: false },
      support.packageSite,
    )
  }

  function keepScreenshot(png: Buffer, request: number) {
    const created = { id: randomUUID(), png }
    if (request === captureRequests) screenshot = created
    return ok({ screenshotId: created.id, dataUrl: `data:image/png;base64,${png.toString('base64')}` })
  }

  const service: DiagnosticsDomainService = {
    async getCheckState() {
      return ok(checkState())
    },
    async startCheck() {
      if (currentRun) return ok({ started: true })
      if (changing) return failed('BUSY', '正在修复，完成后再检测')
      void beginCheck({})
      return ok({ started: true })
    },
    async stopCheck() {
      if (currentRun) {
        // 已经发出去的探测都有自己的期限，不等它们，结果不要。
        currentRun.cancelled = true
        currentRun = null
        run = run.status === 'running' ? { status: 'stopped', completed: run.completed, total: run.total } : { status: 'idle' }
        changed()
      }
      return ok({ stopped: true })
    },
    async fixIssue({ issueId }) {
      if (changing || currentRun) return failed('BUSY', '正在处理其他项，请稍候')
      // 修什么只按主进程手里这份检测结果定，界面只给编号。
      const item = items.find(({ code }) => checkItemId(code) === issueId)
      const kind = item ? resolveCheckFix(item) : null
      if (!item || !kind) return failed('NOT_FOUND', '该问题已不存在，请重新检测', false)
      changing = true
      const startedBy = person
      return startAction('fix.failed', async () => {
        try {
          let move: SetAsideMove | null = null
          const applied = await applyFix(kind, (done) => { move = done })
          if (applied.canceled) return { ok: false, canceled: true }
          if (startedBy !== person) return repairSessionChanged
          const after = await recheck(item.code, startedBy, kind === 'install-node' ? ['RUNTIME_NPM'] : [])
          if (startedBy !== person) return repairSessionChanged
          if (applied.cleared?.length === 0 && !applied.machineRemaining) return { ok: false, customerMessage: '代理设置或连接状态已变化，本次未清除，请重新检测' }
          if (after && after.state !== 'pass' && resolveCheckFix(after) !== null) return { ok: false, customerMessage: '处理后问题仍然存在，请联系客服' }
          if (applied.machineRemaining) return { ok: false, customerMessage: '还有一份作用于整台电脑的设置，需管理员权限才能修改，请联系客服' }
          // 文件已经挪走了，剩下的提醒是另一回事（比如“信任整个个人文件夹”）：算修好、能撤销，提醒照样留着。
          if (after && after.state !== 'pass' && !move) return { ok: false, customerMessage: after.summary }
          // 这一项已经不用出了（比如那份文件挪开以后），也算好了。
          if (!after) items = items.filter(({ code }) => code !== item.code)
          fixed.set(issueId, { id: issueId, label: checkFixCopies[kind].fixedLabel, undoable: checkFixCopies[kind].undoable && move !== null, kind, move })
          return { ok: true }
        } finally {
          changing = false
        }
      }, startedBy)
    },
    async undoFix({ issueId }) {
      if (changing || currentRun) return failed('BUSY', '正在处理其他项，请稍候')
      const entry = fixed.get(issueId)
      if (!entry?.move) return failed('NOT_FOUND', '这一项不能撤销', false)
      const { move } = entry
      changing = true
      const startedBy = person
      return startAction('undo.failed', async () => {
        try {
          await support.restoreSetAside(move)
          if (startedBy === person) fixed.delete(issueId)
          const code = entry.kind === 'set-aside-codex-dotenv' ? 'CODEX_DOTENV' : 'HOME_FOLDER_LEFTOVERS'
          await recheck(code, startedBy)
          return { ok: true }
        } finally {
          changing = false
        }
      })
    },
    async installOptional({ itemId }) {
      const item = items.find((candidate) => resolveOptionalInstall(candidate, machine) === itemId)
      const id = item ? resolveOptionalInstall(item, machine) : null
      if (!item || !id) return failed('NOT_FOUND', '该项已安装或不存在，请重新检测', false)
      if (installs.has(id)) return failed('BUSY', '正在安装，请稍候')
      installs.set(id, { kind: 'installing', percent: null })
      const startedBy = person
      changed()
      return startAction('install.failed', async () => {
        try {
          const installed = await installOptional(id, silentTarget((payload) => {
            const percent = readInstallPercent(payload)
            const before = installs.get(id)
            if (before?.kind !== 'installing' || before.percent === percent) return
            installs.set(id, { kind: 'installing', percent })
            changed()
          }))
          if (!installed) return { ok: false, canceled: true }
          if (startedBy !== person) return { ok: true }
          items = items.filter(({ code }) => code !== item.code)
          installedNames.set(id, item.title)
          return { ok: true }
        } finally {
          installs.delete(id)
        }
      })
    },
    listLogs: () => guarded('logs.read-failed', 'READ_FAILED', '日志读取失败，请重试', async () => {
      const redactor = createRedactor()
      const entries = await support.readLogs(logViewLimit, redactor)
      const fields: unknown[] = []
      const logs = presentLogEntries(entries, redactor, fields)
      // 编号要原样交回来才能找到同一条日志，不能把不同编号换成同一个占位符。
      if (logs.some(({ id, at }) => !isSafeLogReference(id, redactor) || !isSafeLogReference(at, redactor))
        || !redactor.isClean(JSON.stringify(logs), fields)) return privacyFailure('READ_FAILED')
      return ok(logs)
    }),
    openLogFolder: () => guarded('logs.open-failed', 'OPEN_FAILED', '日志文件夹打开失败', async () => {
      await support.openLogFolder()
      return ok({ opened: true })
    }),
    exportLogs: ({ entryIds }) => guarded('logs.export-failed', 'WRITE_FAILED', '导出失败，请检查下载文件夹能否写入', async () => {
      const wanted = new Set(entryIds)
      const redactor = createRedactor()
      const entries = (await support.readLogs(2_000, redactor)).filter(({ id }) => wanted.has(id))
      if (!entries.length) return failed('NOT_FOUND', '这些日志已被清理，请刷新后重试', false)
      const text = buildLogExport(entries, redactor)
      if (!redactor.isClean(text, logReportFields(text))) return privacyFailure('WRITE_FAILED')
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
      return writeExport(`xingmang-logs-${stamp}Z.txt`, Buffer.from(text, 'utf8'), entries.length)
    }),
    copyLog: ({ entryId }) => guarded('logs.copy-failed', 'WRITE_FAILED', '复制失败，请重试', async () => {
      const redactor = createRedactor()
      const entry = (await support.readLogs(2_000, redactor)).find(({ id }) => id === entryId)
      if (!entry) return failed('NOT_FOUND', '这条日志已被清理，请刷新后重试', false)
      const text = buildLogExport([entry], redactor).trim()
      if (!redactor.isClean(text, logReportFields(text))) return privacyFailure('WRITE_FAILED')
      await support.copy(text)
      return ok({ copied: true })
    }),
    exportBundle: () => guarded('bundle.failed', 'WRITE_FAILED', '诊断包生成失败，请重试', async () => {
      const redactor = createRedactor()
      const bundle = await buildDiagnosticBundle({
        environment: readEnvironment,
        diagnostics: async () => support.latestReport(),
        logs: () => support.readLogs(2_000, redactor),
      }, redactor)
      if (bundle.missing.length) return failed('WRITE_FAILED', `有 ${bundle.missing.length} 项未能收集，诊断包未保存，请重试`)
      return guarded('bundle.write-failed', 'WRITE_FAILED', '诊断包保存失败，请检查“下载”文件夹的写入权限和剩余空间', () => (
        writeExport(bundle.fileName, bundle.content, 1)
      ))
    }),
    revealExport: ({ exportId }) => guarded('export.reveal-failed', 'OPEN_FAILED', '导出的文件已不在原位置', async () => {
      const filePath = exported.get(exportId)
      if (!filePath) return failed('NOT_FOUND', '请重新导出一次', false)
      await support.revealFile(filePath)
      return ok({ opened: true })
    }),
    getServiceStatus: () => guarded('service-status.failed', 'READ_FAILED', '服务状态读取失败', async () => {
      const status = await support.readServiceStatus()
      // 没读到就说没读到，不写“正常”。
      if (!status) return failed('READ_FAILED', '服务状态读取失败')
      return ok({ maintenance: status.maintenance !== null, checkedAt: new Date().toISOString() })
    }),
    getSupportContact: () => guarded('support.contact-failed', 'READ_FAILED', '客服信息读取失败', async () => {
      const lease = environment.readAccountLease()
      const url = supportUrl()
      const { toDataURL } = await import('qrcode')
      const [systemName, qrDataUrl] = await Promise.all([
        support.systemName(),
        toDataURL(url, { margin: 1, width: 360 }).catch(() => null),
      ])
      return ok({
        accountLines: [`星芒 AI ${support.appVersion}，${systemName}`, lease ? `账号编号 ${lease.userId}` : '未登录'],
        qrDataUrl,
      })
    }),
    // 存档或解密异常可能带原文和路径，不交给记录原始异常的 guarded。
    async getSupportDraft() {
      const ticket = environment.captureAccount()
      if (!ticket) return failed('READ_FAILED', '请先登录原账号')
      try {
        const draft = await drafts.read(ticket)
        return ticket.isCurrent() ? ok(draft) : failed('READ_FAILED', '账号已变化，请重新打开')
      } catch {
        return failed('READ_FAILED', '上次的草稿暂时读不出来，这次编辑只在当前登录期间保留')
      }
    },
    async saveSupportDraft(input) {
      const ticket = environment.captureAccount()
      if (!ticket) return failed('WRITE_FAILED', '请先登录原账号')
      try {
        await drafts.save(ticket, input)
        return ok({ saved: true })
      } catch {
        return failed('WRITE_FAILED', '草稿未能保存到本机，重新打开时可能不是最新内容')
      }
    },
    createSupportReport: () => guarded('support.report-failed', 'READ_FAILED', '报告生成失败，可以不带报告继续', async () => {
      const startedBy = person
      const request = reportRequests += 1
      const secrets = support.redactionSecrets()
      const redactor = createRedactor(secrets)
      const text = redactor.text(await support.buildFeedbackReport((entry) => describeBundleLogEntry(entry, redactor), secrets))
      if (startedBy !== person) return failed('READ_FAILED', '账号已变化，请重新生成报告')
      if (!redactor.isClean(text)) return privacyFailure('READ_FAILED')
      const created = { id: randomUUID(), text }
      if (request === reportRequests) report = created
      return ok({ reportId: created.id, report: text, screenshotAvailable: screenshot !== null })
    }),
    captureWindow: () => guarded('support.capture-failed', 'READ_FAILED', '截图失败，请重试', async () => {
      const startedBy = person
      const request = captureRequests += 1
      const png = await support.captureWindow()
      if (startedBy !== person) return failed('READ_FAILED', '账号已变化，请重新截图')
      if (!png) return failed('READ_FAILED', '截图失败，请重试')
      return keepScreenshot(png, request)
    }),
    async attachSupportScreenshot({ bytes }) {
      const unreadable = '图片打不开，请重新截图或粘贴 PNG、JPG 图片'
      try {
        // 先限制解码时的像素占用。只留下能打开的图片，预览和复制用同一份 PNG。
        const input = Buffer.from(bytes)
        const { width, height, mimeType } = inspectAiImage(input)
        if (!width || !height || (mimeType !== 'image/png' && mimeType !== 'image/jpeg')) return failed('READ_FAILED', unreadable)
        if (width > 16_384 || height > 16_384 || width * height > 32 * 1024 * 1024) {
          return failed('READ_FAILED', '图片尺寸太大，请缩小截图范围后重试')
        }
        const image = nativeImage.createFromBuffer(input)
        if (image.isEmpty()) return failed('READ_FAILED', unreadable)
        const png = image.toPNG()
        if (!png.length) return failed('READ_FAILED', unreadable)
        if (png.length > SUPPORT_SCREENSHOT_MAX_BYTES) return failed('READ_FAILED', '图片转为 PNG 后超过 20 MB，请缩小截图范围后重试')
        captureRequests += 1
        return keepScreenshot(png, captureRequests)
      } catch {
        return failed('READ_FAILED', unreadable)
      }
    },
    copySupportMessage: ({ topic, text, reportId, screenshotId }) => guarded('support.copy-failed', 'WRITE_FAILED', '复制失败，请重试', async () => {
      if (reportId !== null && report?.id !== reportId) return failed('NOT_FOUND', '诊断报告已过期，请重新生成')
      // 重新登录后，界面仍有缩略图也不代表原图还在。只复制对得上编号的那张，不让旧编号挡住文字。
      const image = screenshot?.id === screenshotId ? screenshot.png : undefined
      const redactor = createRedactor()
      const description = redactor.text(text.trim())
      if (!hasFeedbackDescription(description)) return failed('WRITE_FAILED', missingFeedbackDescription)
      const head = redactor.text(`${topicLabels[topic]}\n${description}`)
      if (!retainsFeedbackDescription(head, description)) return failed('WRITE_FAILED', missingFeedbackDescription)
      // 报告必须和预览一致。预览后密钥可能变了，整份留言再核对一次，不改写客户看过的报告。
      const message = reportId !== null && report ? `${head}\n\n${report.text}` : head
      if (!redactor.isClean(message)) return privacyFailure('WRITE_FAILED')
      const screenshotIncluded = await support.copy(message, image)
      return screenshotId !== null && !image ? ok({ screenshotIncluded: false, screenshotMissing: true as const }) : ok({ screenshotIncluded })
    }),
    copyText: ({ text }) => guarded('copy.failed', 'WRITE_FAILED', '复制失败，请重试', async () => {
      const redactor = createRedactor()
      const safe = redactor.text(text)
      if (!redactor.isClean(safe)) return privacyFailure('WRITE_FAILED')
      await support.copy(safe)
      return ok({ copied: true })
    }),
    openLink: ({ link }) => guarded('link.failed', 'OPEN_FAILED', '浏览器打开失败，请重试', async () => {
      await support.openExternal(link === 'support' ? supportUrl() : link === 'terms' ? userAgreementUrl : privacyPolicyUrl)
      return ok({ opened: true })
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  void Promise.all([environment.accountSessionReady, environment.hostOptions.startupQuiet?.whenOver()])
    .catch(() => undefined)
    .then(() => {
      if (disposed) return
      startupTimer = setTimeout(() => {
        startupReady = true
        void checkOnStartup()
      }, startupCheckDelayMs)
      startupTimer.unref?.()
    })

  return {
    service,
    messages: {
      read: async () => startupMessages,
      subscribe(listener) {
        messageListeners.add(listener)
        return () => { messageListeners.delete(listener) }
      },
    },
    // 打开时还没登录的，登录好了再查。
    transitionSettled: () => { void checkOnStartup() },
    prepareToQuit: drafts.flush,
    accountChanged({ userChanged }) {
      if (!userChanged) return
      person += 1
      support.forgetReport()
      // 报告、截图、查出来的配置都是上一个人的，不留给下一个人看。装到一半的照装。
      if (currentRun) currentRun.cancelled = true
      currentRun = null
      report = null
      screenshot = null
      startupFound = null
      items = []
      fixed.clear()
      installedNames.clear()
      run = { status: 'idle' }
      changed()
    },
    activeWork() {
      const fixing = changing ? 1 : 0
      // 动的是这台电脑，不是哪个账号的，换人也做完。
      return [{ label: '安装', count: installs.size, mayCost: false, keepsRunning: installs.size }, { label: '修复', count: fixing, mayCost: false, keepsRunning: fixing }]
    },
    dispose() {
      disposed = true
      person += 1
      screenshot = null
      report = null
      if (currentRun) currentRun.cancelled = true
      currentRun = null
      listeners.clear()
      messageListeners.clear()
      if (startupTimer) clearTimeout(startupTimer)
    },
  }
}
