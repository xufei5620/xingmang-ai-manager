// 主窗口业务通道的处理器：运行日志、反馈报告的预览复制导出、定位导出的文件、渲染层报错。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { clipboard, dialog, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { redactReportFields, redactReportText, ReportPrivacyError } from '../../diagnostic-bundle/redactor'
import { ensureSafeDataDirectory, writeAtomicSafeUtf8File } from '../../safe-local-data'
import { resolveRevealableExportedFile } from '../../exported-file'
import { buildFeedbackMessage, hasFeedbackDescription, missingFeedbackDescription, retainsFeedbackDescription } from '../../feedback-message'
import { createRuntimeFeedbackRedactor } from '../../runtime-log'
import { isRecord } from '../../input-guards'
import type { FeedbackMessageCopyRequest, FeedbackReportCopyResult } from '../../ipc-contract'
import { requiredString } from '../parsers/common'
import { parseFeedbackMessageCopyRequest, parseRendererError, parseSupportTextCheck } from '../parsers/system'
import type { IpcHandlerContext } from './context'

// The preview travels whole to the renderer and into a read-only textarea.
const FEEDBACK_REPORT_MAX_LENGTH = 2_000_000

/** Only the two SupportIdentity formats have trusted metadata. Never treat an
 * arbitrary "账号" line in a failure or a name supplied by the renderer as the
 * current account. The full original still goes through the final check. */
function supportTextFields(text: string, ctx: IpcHandlerContext): string {
  const lines = text.split('\n')
  const bundle = lines[0] === '星芒AI管理工具 · 给客服的信息'
  const identity = bundle ? lines[1] : lines[0].split(' · 星芒AI管理工具')[0]
  if (!identity || (identity !== '未登录' && !identity.startsWith('账号 '))) return text
  if (!bundle && !lines[0].startsWith(identity + ' · 星芒AI管理工具')) return text
  if (bundle && !lines[2]?.startsWith('版本 ')) return text
  if (identity !== '未登录') {
    const session = ctx.accountService.getSessionState()
    const account = session.authenticated ? session.account : null
    const name = account?.username.trim()
    const id = account?.userId
    const suffix = typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? '（ID ' + id + '）' : ''
    if (name && /^[\p{L}\p{N}_. -]+$/u.test(name) && identity === '账号 ' + name + suffix) {
      const index = bundle ? 1 : 0
      lines[index] = lines[index].slice(identity.length)
    }
  }
  const version = bundle ? 2 : 0
  lines[version] = lines[version].replace(/ · (?:Windows|macOS|Linux)(?=$|（)/, '')
  if (bundle && /^时间 \d{4}-\d\d-\d\d \d\d:\d\d$/.test(lines[3])) lines[3] = ''
  return lines.join('\n')
}

export function registerRuntimeLogHandlers(ctx: IpcHandlerContext): () => void {
  const { options, registerTrustedHandler, externalShell, exportedFiles, rememberExportedFile } = ctx
  const revealInFolder = options.revealInFolder ?? ((filePath: string) => shell.showItemInFolder(filePath))
  const prepareFeedback = (cachedOnly = false) => options.runtimeLog.prepareFeedback?.(cachedOnly) ?? {
    redactor: createRuntimeFeedbackRedactor(),
    snapshot: (limit?: number) => options.runtimeLog.snapshot(limit),
    capture: (limit: number, max: number) => options.runtimeLog.captureFeedbackReport(limit, max),
  }
  registerTrustedHandler('runtime-logs:list', async (_event, limit: unknown) => {
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 2_000)) {
      throw new Error('日志数量格式错误')
    }
    // 列表会定时刷新，只用内存里的值，避免读配置失败又记一条日志。复制单条直接取这里的内容。
    const { redactor, snapshot: readSnapshot } = prepareFeedback(true)
    const snapshot = await readSnapshot(limit)
    const { entries, counts, writeFailure, generatedAt, directory, filePath, sizeBytes, total, truncated, sources, currentProcessId, startedAt } = snapshot
    const header = redactReportFields(redactor, { generatedAt, directory, filePath, sizeBytes, total, truncated, sources, currentProcessId, startedAt })
    const fields = Object.values(header)
    const rows = entries.map(({ level, id, timestamp, source, event, message, detail }) => {
      if (!['debug', 'info', 'warn', 'error'].includes(level)) throw new ReportPrivacyError()
      const row = redactReportFields(redactor, { id, timestamp, source, event, message, detail })
      if (!redactor.isClean(JSON.stringify(row), Object.values(row))) {
        row.message = '已隐去'
        row.detail = null
      }
      fields.push(...Object.values(row))
      return { ...row, level }
    })
    const loss = writeFailure && redactReportFields(redactor, {
      reason: writeFailure.reason, lostEntries: writeFailure.lostEntries, firstFailedAt: writeFailure.firstFailedAt,
    })
    const shown = {
      ...header,
      counts: { debug: counts.debug, info: counts.info, warn: counts.warn, error: counts.error },
      entries: rows,
      ...(loss ? { writeFailure: loss } : {}),
    }
    fields.push(...Object.values(loss ?? {}), ...Object.values(shown.counts))
    if (!redactor.isClean(JSON.stringify(shown), fields)) throw new ReportPrivacyError()
    return shown
  })
  const feedbackPreviews = new Map<number, { id: string; text: string; entries: number; selfChecked?: boolean; expiresAt: number }>()
  const captureFeedbackPreview = async (senderId: number, request = prepareFeedback()) => {
    const report = await request.capture(600, FEEDBACK_REPORT_MAX_LENGTH)
    // captureFeedbackReport already trims the oldest log lines to fit; this
    // only guards a runtime log implementation that ignored the budget.
    if (report.text.length > FEEDBACK_REPORT_MAX_LENGTH) throw new Error('反馈报告过大，请点击「打开日志文件夹」查看出错时间，只向客服描述问题和时间，请勿发送原始日志')
    const text = redactReportText(request.redactor, report.text)
    if (text.length > FEEDBACK_REPORT_MAX_LENGTH) throw new Error('反馈报告过大，请向客服描述问题和出错时间')
    const selfChecked = options.diagnosticsService.hasSelfCheckResult?.()
    const preview = {
      id: randomUUID(),
      text,
      entries: report.entries,
      ...(selfChecked === undefined ? {} : { selfChecked }),
      expiresAt: Date.now() + 30 * 60 * 1_000,
    }
    feedbackPreviews.delete(senderId)
    feedbackPreviews.set(senderId, preview)
    if (feedbackPreviews.size > 8) feedbackPreviews.delete(feedbackPreviews.keys().next().value!)
    return preview
  }
  // 预览开着去截图、问客服，回来超过 30 分钟再点复制/导出，以前只给一句「请重新生成」，
  // 小白不知道去哪生成。现在过期或被新预览顶掉的标识就地按最新日志重生成一份，
  // 连同新文本一起交回去让对话框换掉旧内容；只有重生成本身失败才报错。
  const resolveFeedbackPreview = async (senderId: number, id: unknown) => {
    const reportId = requiredString(id, '反馈报告标识', 64)
    const preview = feedbackPreviews.get(senderId)
    if (preview && preview.id === reportId && preview.expiresAt >= Date.now()) return { preview, regenerated: false }
    return { preview: await captureFeedbackPreview(senderId), regenerated: true }
  }
  const publicFeedbackPreview = (preview: { id: string; text: string; entries: number; selfChecked?: boolean }) => (
    {
      id: preview.id,
      text: preview.text,
      entries: preview.entries,
      ...(preview.selfChecked === undefined ? {} : { selfChecked: preview.selfChecked }),
    }
  )
  // 「复制给客服」（J1）：页面只交客户填的那几样，格式在 feedback-message.ts 里定死，报告在这里现生成，
  // 剪贴板也在这里写。以前是页面等完报告再自己写剪贴板，慢的电脑要等好几秒，客户这时切去微信，
  // 窗口没了焦点，页面写剪贴板被拒，复制失败、客服窗口也不开；主进程写剪贴板不看窗口在不在前台。
  // 每次都现取一份报告（几分钟前预览的那份里没有刚才那次出错），跟以前页面取的那次一样顶掉这个窗口
  // 上一份预览。报告生成不出来时照样把客户写的复制出去，不能让一份报告把整条留言卡住（#1104 第 1 条）。
  const copyFeedbackMessage = async (senderId: number, request: FeedbackMessageCopyRequest): Promise<FeedbackReportCopyResult> => {
    const prepared = prepareFeedback()
    const description = prepared.redactor.text(request.description.trim())
    if (!hasFeedbackDescription(description)) throw new Error(missingFeedbackDescription)
    let report: { text: string; entries: number } | undefined
    let reportMissing = false
    if (request.attachReport) {
      try {
        report = await captureFeedbackPreview(senderId, prepared)
      } catch (error) {
        // 普通读取失败仍能单独发留言，隐私检查没有通过则整次操作都不能交给剪贴板。
        if (error instanceof ReportPrivacyError) throw error
        reportMissing = true
        // 以前页面单独调预览那条通道取报告，取不到时日志里记的就是这一行；挪进来以后照样记，客服看得到为什么没带上报告。
        const reason = error instanceof Error ? error.message : String(error)
        options.runtimeLog.log('error', 'ipc', 'runtime-logs:preview-feedback', `runtime-logs:preview-feedback失败：${reason || '未知错误'}`, { error })
      }
    }
    const message = buildFeedbackMessage({
      type: request.type,
      description,
      contact: request.contact,
      identity: request.identity,
      lastFailure: request.lastFailure,
      report: report?.text,
      reportMissing,
    })
    const checked = redactReportText(prepared.redactor, message)
    if (!retainsFeedbackDescription(checked, description)) throw new Error(missingFeedbackDescription)
    await clipboard.writeText(checked)
    return reportMissing ? { entries: 0, reportMissing: true } : { entries: report?.entries ?? 0 }
  }
  registerTrustedHandler('runtime-logs:preview-feedback', async (event) => {
    return publicFeedbackPreview(await captureFeedbackPreview(event.sender.id))
  })
  registerTrustedHandler('runtime-logs:copy-feedback', async (event, target?: unknown) => {
    if (isRecord(target) && Object.hasOwn(target, 'verifySupportText')) {
      const text = parseSupportTextCheck(target)
      const { redactor } = prepareFeedback()
      const fields = supportTextFields(text, ctx)
      if (/^\[REDACTED\]$/m.test(text) || redactor.text(fields) !== fields || !redactor.isClean(text, [fields])) throw new ReportPrivacyError()
      return { entries: 0, supportTextChecked: true }
    }
    if (isRecord(target)) return copyFeedbackMessage(event.sender.id, parseFeedbackMessageCopyRequest(target))
    if (target !== undefined) {
      const { preview, regenerated } = await resolveFeedbackPreview(event.sender.id, target)
      // 预览可能已打开半小时，复制时重新核对。不能偷偷改掉用户已确认的内容。
      if (!prepareFeedback().redactor.isClean(preview.text)) throw new ReportPrivacyError()
      await clipboard.writeText(preview.text)
      return regenerated
        ? { entries: preview.entries, regenerated: publicFeedbackPreview(preview) }
        : { entries: preview.entries }
    }
    const [report, snapshot] = await Promise.all([
      options.runtimeLog.feedbackReport(),
      options.runtimeLog.snapshot(),
    ])
    await clipboard.writeText(redactReportText(prepareFeedback(true).redactor, report))
    return { entries: snapshot.total }
  })
  registerTrustedHandler('runtime-logs:export-feedback', async (event, reportId?: unknown) => {
    const captured = reportId !== undefined ? await resolveFeedbackPreview(event.sender.id, reportId) : undefined
    const result = await dialog.showSaveDialog({
      title: '导出反馈报告',
      defaultPath: `xingmang-feedback-${new Date().toISOString().slice(0, 10)}.txt`,
      filters: [{ name: '文本文件', extensions: ['txt'] }],
    })
    if (result.canceled || !result.filePath) return null
    const text = captured ? captured.preview.text : redactReportText(prepareFeedback(true).redactor, await options.runtimeLog.feedbackReport())
    if (captured && !prepareFeedback().redactor.isClean(text)) throw new ReportPrivacyError()
    await writeAtomicSafeUtf8File(result.filePath, text, '反馈报告导出文件')
    rememberExportedFile(result.filePath)
    return captured?.regenerated
      ? { outputPath: result.filePath, regenerated: publicFeedbackPreview(captured.preview) }
      : { outputPath: result.filePath }
  })
  registerTrustedHandler('exports:reveal-file', async (_event, filePath: unknown) => {
    const target = requiredString(filePath, '导出文件路径', 4_096)
    // The renderer only echoes back a path this process itself just wrote
    // through a save dialog; anything else is refused, so a compromised
    // renderer cannot point Explorer at an arbitrary location.
    if (!exportedFiles.includes(target)) throw new Error('只能定位本次打开软件后导出的文件，请重新导出一次')
    await revealInFolder(await resolveRevealableExportedFile(target))
    return true
  })
  registerTrustedHandler('runtime-logs:open-directory', async () => {
    ensureSafeDataDirectory(options.runtimeLog.directory, '运行日志目录')
    await externalShell.openPath(options.runtimeLog.directory)
    return true
  })
  registerTrustedHandler('runtime-logs:clear', () => options.runtimeLog.clear())
  registerTrustedHandler('runtime-logs:renderer-error', (_event, payload: unknown) => {
    const { level, ...error } = parseRendererError(payload)
    options.runtimeLog.log(level, 'renderer', `renderer.${level}`, error.message, {
      context: error.context ?? null,
      stack: error.stack ?? null,
    })
    // 只有真正的渲染层错误才上报崩溃：info / warn 是渲染层留给排障的决策记录，
    // 一并上报会把真正的异常淹没，也会把本该只留在本机的线索发出去。
    if (level === 'error') options.onRendererError?.(error)
  })
  return () => {
    feedbackPreviews.clear()
  }
}
