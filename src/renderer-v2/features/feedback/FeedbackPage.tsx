// 反馈与客服页（#1070 第 11 步，从 pages-maintenance.tsx 原样搬来）：留言反馈、运行日志、预览与复制/导出反馈报告，
// 右边那张「联系客服」卡。pages-maintenance.tsx 照旧转出这里的导出名；各业务页共用的参数类型在 business-actions.ts。
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FolderOpen,
  HeartPulse,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'
import {
  Button,
  Card,
  Chips,
  Confirm,
  Dialog,
  Input,
  Notice,
  PageHead,
  Pill,
  SearchInput,
  Segment,
  Switch,
  Tabs,
  Textarea,
  useToast,
} from '../../ui'
import {
  displayDate,
  ListState,
  ResultNotice,
  type OperationNotice,
  useOperation,
  useReloadWhenShown,
  useResource,
} from '../../business-common'
import { feedbackTabs, type FeedbackTabValue } from '../../registry/business'
import { useBackgroundWork } from '../../background-work'
import { useLatestRequest } from '../../latest-request'
import { feedbackMessageTypes, isFeedbackMessageType, type FeedbackMessageType } from '../../../../electron/feedback-message'
import { subscribeFeedbackDraftIntent, takeFeedbackDraftIntent } from '../app/feedback-draft-intent'
import {
  anyRuntimeLogValue,
  filterRuntimeLogs,
  formatRuntimeLogEntry,
  hasRuntimeLogFilter,
  installRuntimeLogArea,
  isCurrentBootEntry,
  runtimeLogArea,
  runtimeLogAreaLabel,
  runtimeLogDisplayMessage,
  runtimeLogSourceOptions,
  runtimeLogTimeText,
  runtimeLogWriteNotice,
} from '../app/runtime-log-filter'
import type { V2Bridge } from '../../types'
import type {
  FeedbackReportCopyResult,
  FeedbackReportExportResult,
  RuntimeLogSnapshot,
} from '../../../../electron/ipc-contract'
import type { BusinessActions } from '../../business-actions'
import './feedback.css'

/** 与上面筛选条的说法一致；英文级别名只进导出的报告。 */
const runtimeLogLevelLabels: Readonly<Record<string, string>> = {
  error: '错误',
  warn: '提醒',
  info: '信息',
  debug: '调试',
}
/** 反馈页一次读多少条运行日志。 */
const runtimeLogLimit = 500
/** 日志列表先铺这么多条，最后一行「再显示 100 条」。 */
const runtimeLogPage = 100
/** 复制给客服按钮原地切换为「已复制 ✓」的持续时长（毫秒）。 */
export const feedbackCopyFlashMs = 1500
const selfFeedbackErrorFallback = '操作失败，请重试；如仍失败，请截图当前界面，并扫描右侧二维码联系客服。'

/** 反馈与客服页自身操作失败时不再套娃引导「去反馈与客服页」，改为引导右侧扫码或截图联系客服。 */
export function feedbackOperationError(error: string): string {
  if (!error) return ''
  return error.includes('请在「反馈与客服」页') ? selfFeedbackErrorFallback : error
}

/** 反馈页右侧客服卡账号信息行：保留与通用 SupportIdentity 一致的 testId，并为复制按钮补充 1.5s 原地「已复制 ✓」反馈。 */
function FeedbackSupportIdentity({
  line,
  lastFailure,
  onCopy,
}: {
  line: string
  lastFailure?: string | undefined
  onCopy: () => Promise<boolean> | void
}) {
  const [copied, setCopied] = useState(false)
  const copies = useLatestRequest()
  const timer = useRef<number | null>(null)
  useEffect(() => {
    setCopied(false)
    return () => {
      copies.invalidate()
      if (timer.current !== null) window.clearTimeout(timer.current)
    }
  }, [copies, line, lastFailure])
  const copy = async () => {
    const current = copies.begin()
    if (timer.current !== null) window.clearTimeout(timer.current)
    setCopied(false)
    // 只有剪贴板确认成功才切换按钮。未回报结果的调用也不能当成成功。
    if (!await onCopy() || !current()) return
    setCopied(true)
    timer.current = window.setTimeout(() => {
      timer.current = null
      setCopied(false)
    }, feedbackCopyFlashMs)
  }
  return (
    <div className="v2-support-identity" data-testid="feedback-support-identity">
      <p>联系客服时请一并提供：</p>
      <div>
        <code data-testid="feedback-support-identity-line">{line}</code>
        <span className="v2-fb-id-copy-wrap" data-copied={copied ? 'true' : undefined}>
          <Button
            size="sm"
            icon={copied ? Check : undefined}
            onClick={copy}
            testId="feedback-support-copy"
          >
            <span className="v2-fb-copy-label">
              <span className={copied ? 'is-hidden' : 'is-visible'} aria-hidden={copied || undefined}>复制</span>
              <span className={copied ? 'is-visible' : 'is-hidden'} aria-hidden={!copied || undefined}>已复制</span>
            </span>
          </Button>
        </span>
      </div>
      {lastFailure && <p data-testid="feedback-support-last-failure">{lastFailure}</p>}
    </div>
  )
}

// 预览过了 30 分钟，主进程会按最新日志重生成再复制/导出；提示要让客户知道拿到的是新的那份。
export function feedbackCopyNotice(result: FeedbackReportCopyResult) {
  return result.regenerated
    ? '报告已更新至最新日志并复制，请发送给客服'
    : '报告已复制'
}

export function feedbackExportNotice(
  result: FeedbackReportExportResult | null,
): OperationNotice | null {
  if (!result) return null
  return {
    text: result.regenerated
      ? `报告已更新到最新日志并导出：${result.outputPath}`
      : `反馈报告已导出：${result.outputPath}`,
    revealPath: result.outputPath,
  }
}

/** 运行日志页签上那个红色角标：这次打开软件以后记下的错误条数（以前打开时留下的旧错误不算）。 */
export function feedbackErrorCount(snapshot: Pick<RuntimeLogSnapshot, 'entries' | 'currentProcessId' | 'startedAt'> | null | undefined): number {
  if (!snapshot) return 0
  return snapshot.entries.filter((entry) => entry.level === 'error' && isCurrentBootEntry(entry, snapshot)).length
}

export function FeedbackPage({
  api,
  navigate,
  support,
  feedbackRequest,
  ordersVisible,
  active,
}: { api: V2Bridge } & BusinessActions) {
  const load = useCallback(() => api.getRuntimeLogs(runtimeLogLimit), [api])
  const resource = useResource(load)
  // 错误框「查看日志」把人带回这一页时，刚出的那个错要在「运行日志」最上面，不用再点「刷新」。
  useReloadWhenShown(active, () => void resource.reload())
  const operation = useOperation()
  // 导出存不进去时按「换个位置再存」说，不说安装目录（D16）。
  const exportTarget = operation.failed === 'export' ? 'export' : undefined
  const toast = useToast()
  const [tab, setTab] = useState<FeedbackTabValue>(feedbackRequest?.tab ?? 'form')
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState(anyRuntimeLogValue)
  const [source, setSource] = useState(feedbackRequest?.installLog ? installRuntimeLogArea : anyRuntimeLogValue)
  const [onlyCurrentBoot, setOnlyCurrentBoot] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  // 刚点过「清除」：列表空着时说「日志已清空」，不说「暂无运行日志」。下一次读到日志就不再算。
  const [cleared, setCleared] = useState(false)
  const [type, setType] = useState<FeedbackMessageType>('bug')
  const [description, setDescription] = useState('')
  const [descriptionError, setDescriptionError] = useState('')
  const [contact, setContact] = useState('')
  const [attachReport, setAttachReport] = useState(true)
  // 留言写了还没复制出去：窗口缩到托盘久了主进程会关掉界面省内存（renderer-release.ts），再叫出来字就没了。
  // 登记成手上有事，界面就不关；复制出去以后没再改过的不算，免得一直占着内存。
  const [copiedDescription, setCopiedDescription] = useState('')
  const [recentlyCopied, setRecentlyCopied] = useState(false)
  const copiedFlash = recentlyCopied && description === copiedDescription && copiedDescription !== ''
  const copyFlashTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (copyFlashTimer.current !== null) window.clearTimeout(copyFlashTimer.current)
  }, [])
  useBackgroundWork('feedback-draft', description.trim() !== '' && description !== copiedDescription)
  const formRef = useRef<HTMLElement>(null)
  // 外面点名要看「运行日志」（错误框「查看日志」、顶部搜索、帮助弹窗）：页面早就挂着，只是藏着，换到那个页签；
  // 装工具没装上时来源先选好「安装与更新」。别的筛选条件清掉，免得刚出的那一条被筛走。
  const handledRequest = useRef(feedbackRequest?.sequence)
  useEffect(() => {
    if (!feedbackRequest || handledRequest.current === feedbackRequest.sequence) return
    handledRequest.current = feedbackRequest.sequence
    operation.clear()
    setTab(feedbackRequest.tab)
    if (feedbackRequest.tab !== 'log') return
    setQuery('')
    setLevel(anyRuntimeLogValue)
    setOnlyCurrentBoot(false)
    setSource(feedbackRequest.installLog ? installRuntimeLogArea : anyRuntimeLogValue)
  }, [feedbackRequest])
  useEffect(() => {
    const consumeDraft = () => {
      const draft = takeFeedbackDraftIntent()
      if (!draft) return
      setTab('form')
      setType('bug')
      setDescriptionError('')
      setDescription((current) => {
        if (!current.trim()) return draft
        if (current.includes(draft)) return current
        return `${current.trimEnd()}\n\n${draft}`
      })
    }
    consumeDraft()
    return subscribeFeedbackDraftIntent(consumeDraft)
  }, [active])
  // 「再显示 100 条」点到第几页；换了筛选条件就从头的 100 条重新开始，改回原来的条件也不接着上次的页数。
  const filterKey = JSON.stringify([level, source, query, onlyCurrentBoot])
  const [shown, setShown] = useState({ key: filterKey, count: runtimeLogPage })
  if (shown.key !== filterKey) setShown({ key: filterKey, count: runtimeLogPage })
  const visibleCount = shown.key === filterKey ? shown.count : runtimeLogPage
  const [report, setReport] = useState<Awaited<
    ReturnType<V2Bridge['getFeedbackReport']>
  > | null>(null)
  const [clearOpen, setClearOpen] = useState(false)
  const entries = resource.data?.entries ?? []
  if (cleared && entries.length) setCleared(false)
  const filter = {
    level,
    source,
    query,
    onlyCurrentBoot,
    currentProcessId: resource.data?.currentProcessId ?? -1,
    startedAt: resource.data?.startedAt ?? '',
  }
  const list = filterRuntimeLogs(entries, filter)
  const writeNotice = runtimeLogWriteNotice(resource.data?.writeFailure)
  const errorCount = feedbackErrorCount(resource.data)
  const now = Date.now()
  const shownLogs = list.slice(0, visibleCount).map((entry) => ({ entry, time: runtimeLogTimeText(entry.timestamp, now) }))
  // 去年的条目时间带年份，比平常长一截：有一条带年份，各行的时间那一格一起放宽，才对得齐。
  const logRowClass = shownLogs.some(({ time }) => time.includes('年')) ? 'v2-feedback-log has-year' : 'v2-feedback-log'
  const resetFilters = () => {
    setQuery('')
    setLevel(anyRuntimeLogValue)
    setSource(anyRuntimeLogValue)
    setOnlyCurrentBoot(false)
  }
  const preview = () =>
    void operation.execute(
      'preview',
      async () => setReport(await api.getFeedbackReport()),
      '',
    )
  const copyToSupport = () => {
    if (!description.trim()) {
      setDescriptionError('请先描述遇到的问题')
      formRef.current?.querySelector('textarea')?.focus()
      return
    }
    void operation.execute('send', async () => {
      // 同一段留言再次复制也要重新核对。只有本次成功后，才允许回收这份草稿。
      setCopiedDescription('')
      // 拼留言、现取报告、写剪贴板都交给主进程（J1）：页面写剪贴板要窗口在前台，慢的电脑等报告要好几秒，
      // 客户这时切去微信，复制就被拒了。报告生成不出来时主进程照样把客户写的复制出去，这边照样打开客服窗口（#1104 第 1 条）。
      const { reportMissing } = await api.copyFeedbackReport({
        type,
        description,
        contact,
        ...(support ? { identity: support.identity } : {}),
        ...(support?.lastFailure ? { lastFailure: support.lastFailure } : {}),
        attachReport,
      })
      setCopiedDescription(description)
      if (copyFlashTimer.current !== null) window.clearTimeout(copyFlashTimer.current)
      setRecentlyCopied(true)
      copyFlashTimer.current = window.setTimeout(() => {
        copyFlashTimer.current = null
        setRecentlyCopied(false)
      }, feedbackCopyFlashMs)
      support?.open()
      if (reportMissing) toast.show('反馈报告生成失败，已复制您填写的内容，请发送给客服', 'warn')
      return reportMissing === true
    }, (reportMissing) => reportMissing ? '' : '已复制，请发送给客服')
  }
  const tries = [
    { id: 'health', title: '工具无法安装或打开后闪退', action: '前往检查', go: () => navigate?.('health') },
    ...(ordersVisible === false ? [] : [{ id: 'orders', title: '已付款，余额未变化', action: '查看我的订单', go: () => navigate?.('account', 'orders') }]),
    { id: 'tutorial', title: '不清楚如何开始使用', action: '查看教程', go: () => navigate?.('tutorial') },
    { id: 'mcp', title: '需要将 AI 连接到浏览器或文件夹', action: '前往插件', go: () => navigate?.('mcp') },
  ]
  const form = (
    <div className="v2-fb-grid">
      <section
        ref={formRef}
        className="v2-acct-card v2-fb-form"
        aria-label="留言反馈"
        data-testid="feedback-form"
      >
        <div className="v2-fb-flow-head">
          <h2>将问题和反馈报告发送给客服</h2>
          <p>运行日志不会自动上传。按以下两步复制后，粘贴发送给微信客服，便于快速定位问题。</p>
        </div>
        <div className="v2-fb-step v2-fb-step-input" data-testid="feedback-step-1">
          <div className="v2-fb-step-head">
            <span className="v2-fb-step-num" aria-hidden="true">1</span>
            <strong>填写问题描述</strong>
            <span>请写明操作步骤和出现的现象</span>
          </div>
          <div className="v2-fb-field">
            <span id="feedback-type-label">类型</span>
            <Segment options={[...feedbackMessageTypes]} value={type} onChange={(value) => { if (isFeedbackMessageType(value)) setType(value) }} label="类型" testId="feedback-type" />
          </div>
          <Textarea
            label="问题描述"
            rows={4}
            value={description}
            placeholder="例如：点击「打开」后终端窗口闪退"
            error={descriptionError || undefined}
            onChange={(event) => {
              setDescription(event.target.value)
              if (descriptionError && event.target.value.trim()) setDescriptionError('')
            }}
            testId="feedback-description"
          />
          <Input
            label="联系方式（可选）"
            value={contact}
            placeholder="微信号"
            hint="建议填写微信号。无论是否附带报告，复制时都会隐藏部分邮箱地址，客服无法据此回信。"
            onChange={(event) => setContact(event.target.value)}
            testId="feedback-contact"
          />
        </div>
        <div className="v2-fb-step v2-fb-step-pack" data-testid="feedback-step-2">
          <div className="v2-fb-step-head">
            <span className="v2-fb-step-num" aria-hidden="true">2</span>
            <strong>复制反馈内容并联系微信客服</strong>
          </div>
          <div className="v2-fb-attach">
            <div className="v2-fb-attach-text">
              <strong id="feedback-attach-label" className="v2-fb-attach-title">
                <ShieldCheck size={15} aria-hidden="true" />
                附带反馈报告
              </strong>
              <p>已自动隐去密钥和个人路径<button type="button" className="v2-fb-link" onClick={preview} disabled={operation.busy === 'preview'} data-testid="feedback-preview">预览反馈报告</button></p>
            </div>
            <Switch checked={attachReport} onChange={setAttachReport} aria-label="附带反馈报告" testId="feedback-attach" />
          </div>
          <div className="v2-fb-submit">
            <span className="v2-fb-submit-hint">
              {copiedFlash ? '反馈内容已复制，请粘贴发送给微信客服。' : '点击后将复制内容并打开微信客服，粘贴发送即可。'}
            </span>
            <span className="v2-fb-copy-wrap" data-copied={copiedFlash ? 'true' : undefined}>
              <Button
                variant="primary"
                icon={copiedFlash ? Check : Copy}
                loading={operation.busy === 'send'}
                onClick={copyToSupport}
                testId="feedback-send"
              >
                <span className="v2-fb-copy-label">
                  <span className={copiedFlash ? 'is-hidden' : 'is-visible'} aria-hidden={copiedFlash || undefined}>复制给客服</span>
                  <span className={copiedFlash ? 'is-visible' : 'is-hidden'} aria-hidden={!copiedFlash || undefined}>已复制</span>
                </span>
              </Button>
            </span>
          </div>
        </div>
      </section>
      <div className="v2-fb-side">
        {support && (
          <section className={`v2-acct-card is-focus v2-fb-support${copiedFlash ? ' is-guided' : ''}`} data-testid="feedback-support-card">
            <h2>联系客服</h2>
            <div className="v2-fb-support-qr">
              {support.qr && <img src={support.qr} alt="微信客服二维码" />}
              <div>
                <strong>微信扫码添加客服</strong>
                <p>安装、充值到账等问题均可咨询。</p>
                {support.qrFallback && <p role="alert" data-testid="feedback-support-qr-fallback">{support.qrFallback}</p>}
                <button type="button" className="v2-fb-link" onClick={support.open} data-testid="feedback-support-open">在浏览器打开</button>
              </div>
            </div>
            <FeedbackSupportIdentity line={support.identity} lastFailure={support.lastFailure} onCopy={support.copyIdentity} />
          </section>
        )}
        <section className="v2-acct-well v2-fb-try" data-testid="feedback-try">
          <h2>常见解决方法</h2>
          {tries.map((entry) => (
            <button key={entry.id} type="button" className="v2-fb-try-item" onClick={entry.go} data-testid={`feedback-try-${entry.id}`}>
              <span>
                <span>{entry.title}</span>
                <small>{entry.action}</small>
              </span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          ))}
        </section>
      </div>
    </div>
  )
  const log = (
    <div className="v2-fb-log">
      {writeNotice ? (
        <Notice
          tone="warn"
          title={writeNotice.title}
          body={writeNotice.body}
          testId="feedback-log-write-failed"
          actions={
            navigate ? (
              <Button size="sm" icon={HeartPulse} onClick={() => navigate('health')}>
                前往检查页
              </Button>
            ) : undefined
          }
        />
      ) : null}
      <div className="v2-fb-log-tools">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder="搜索日志"
          testId="feedback-search"
        />
        <Segment
          options={[
            { value: anyRuntimeLogValue, label: '全部' },
            { value: 'error', label: '错误' },
            { value: 'warn', label: '提醒' },
            { value: 'info', label: '信息' },
          ]}
          value={level}
          onChange={setLevel}
        />
        <Switch
          checked={onlyCurrentBoot}
          onChange={setOnlyCurrentBoot}
          label="只看本次启动"
          testId="feedback-current-boot"
        />
        <span className="v2-fb-log-gap" />
        <Button
          size="sm"
          variant="ghost"
          icon={RefreshCw}
          aria-label="刷新"
          title="刷新"
          loading={resource.loading && Boolean(resource.data)}
          onClick={() => void resource.reload()}
          testId="feedback-refresh"
        />
        <Button
          size="sm"
          icon={FolderOpen}
          onClick={() =>
            void operation.execute(
              'directory',
              () => api.openRuntimeLogDirectory(),
              '',
            )
          }
        >
          打开日志文件夹
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!entries.length || Boolean(resource.error)}
          onClick={() => setClearOpen(true)}
          testId="feedback-clear"
        >
          清除日志
        </Button>
      </div>
      <Chips
        label="按来源筛选"
        options={runtimeLogSourceOptions(resource.data?.entries, source)}
        value={source}
        onChange={setSource}
        testId="feedback-source"
      />
      <Card padding="none" testId="feedback-log-list">
        <ListState
          page="feedback"
          noun="运行日志"
          loading={resource.loading}
          error={resource.error}
          count={list.length}
          query={query}
          filtered={hasRuntimeLogFilter(filter)}
          retry={() => void resource.reload()}
          clear={resetFilters}
          emptyTitle={cleared ? '日志已清空' : undefined}
          emptyDescription={cleared ? '后续操作将重新记录在此处。' : '软件运行时的事件将记录在此处。'}
          filteredTitle="无符合条件的日志"
          filteredDescription="请调整筛选条件，或关闭「只看本次启动」。"
          errorDescription="请点击「重新加载」；如仍无法加载，请点击「打开日志文件夹」直接查看日志文件。"
        >
          {shownLogs.map(({ entry, time }) => {
            const open = openId === entry.id
            const detailId = `feedback-log-detail-${entry.id}`
            return (
              <div key={entry.id} className={open ? 'v2-feedback-log-entry is-open' : 'v2-feedback-log-entry'}>
                <button
                  type="button"
                  className={logRowClass}
                  aria-expanded={open}
                  aria-controls={open ? detailId : undefined}
                  onClick={() => setOpenId(open ? null : entry.id)}
                  data-testid={`feedback-log-${entry.id}`}
                >
                  <time dateTime={entry.timestamp} title={displayDate(entry.timestamp)}>
                    {time}
                  </time>
                  <span className={`v2-feedback-log-level is-${entry.level}`}>
                    <Pill tone={entry.level === 'error' ? 'bad' : entry.level === 'warn' ? 'warn' : 'neutral'}>
                      {runtimeLogLevelLabels[entry.level] ?? entry.level}
                    </Pill>
                  </span>
                  <span className="v2-feedback-log-source">{runtimeLogAreaLabel(entry)}</span>
                  <span className="v2-feedback-log-message">{runtimeLogDisplayMessage(entry.message)}</span>
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
                {open && (
                  <div className="v2-feedback-log-detail" id={detailId} data-testid="feedback-log-detail">
                    <dl className="v2-business-kv">
                      <dt>时间</dt>
                      <dd>{displayDate(entry.timestamp)}</dd>
                      <dt>来源</dt>
                      <dd>{runtimeLogArea(entry)}</dd>
                      <dt>事件</dt>
                      <dd>{entry.event}</dd>
                      <dt>内容</dt>
                      <dd>{entry.message}</dd>
                    </dl>
                    {entry.detail !== undefined && entry.detail !== null && (
                      <pre className="v2-business-code">{JSON.stringify(entry.detail, null, 2)}</pre>
                    )}
                    <div className="v2-feedback-log-detail-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Copy}
                        loading={operation.busy === 'copy-entry'}
                        onClick={() =>
                          void operation.execute(
                            'copy-entry',
                            () => navigator.clipboard.writeText(formatRuntimeLogEntry(entry)),
                            '已复制这一条日志',
                          )
                        }
                        testId="feedback-log-copy"
                      >
                        复制这一条
                      </Button>
                      <span>已隐去密钥</span>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
          {list.length > visibleCount && (
            <button
              type="button"
              className="v2-feedback-log-next"
              onClick={() => setShown({ key: filterKey, count: visibleCount + runtimeLogPage })}
              data-testid="feedback-log-next"
            >
              再显示 {runtimeLogPage} 条
            </button>
          )}
        </ListState>
      </Card>
      <p className="v2-fb-foot">日志仅保存在本机。</p>
    </div>
  )
  return (
    <section
      className="v2-page v2-fb"
      data-page-id="feedback"
      data-testid="page-feedback"
    >
      <PageHead title="反馈与客服" />
      <Tabs
        label="反馈与客服"
        items={feedbackTabs.map((entry) => ({
          value: entry.value,
          label: entry.label,
          panelId: `feedback-panel-${entry.value}`,
          meta: entry.value === 'log' && errorCount > 0
            ? <span className="v2-fb-tab-count" data-testid="feedback-error-count">{errorCount}</span>
            : undefined,
        }))}
        value={tab}
        onChange={(value) => {
          const next = value === 'log' ? 'log' : 'form'
          if (next !== tab) operation.clear()
          setTab(next)
        }}
        testId="feedback-tabs"
      />
      <ResultNotice
        {...operation}
        error={feedbackOperationError(operation.error)}
        onReveal={(path) => api.revealExportedFile(path)}
        target={exportTarget}
      />
      {/* 两个页签都挂着、只藏不卸：留言写到一半去翻日志，回来字还在。缩到托盘久了不丢字靠上面的 feedback-draft。 */}
      <div id="feedback-panel-form" role="tabpanel" aria-label="留言反馈" hidden={tab !== 'form'} data-testid="feedback-panel-form">{form}</div>
      <div id="feedback-panel-log" role="tabpanel" aria-label="运行日志" hidden={tab !== 'log'} data-testid="feedback-panel-log">{log}</div>
      <Dialog
        open={Boolean(report)}
        title="预览反馈报告"
        width={640}
        onClose={() => setReport(null)}
        footer={
          <>
            <Button
              icon={Download}
              loading={operation.busy === 'export'}
              onClick={() =>
                report &&
                void operation.execute(
                  'export',
                  async () => {
                    const result = await api.exportFeedbackReport(report.id)
                    if (result?.regenerated) setReport(result.regenerated)
                    return result
                  },
                  feedbackExportNotice,
                )
              }
            >
              导出文件
            </Button>
            <Button
              icon={Copy}
              loading={operation.busy === 'copy'}
              onClick={() =>
                report &&
                void operation.execute(
                  'copy',
                  async () => {
                    const result = await api.copyFeedbackReport(report.id)
                    if (result.regenerated) setReport(result.regenerated)
                    return result
                  },
                  feedbackCopyNotice,
                )
              }
            >
              复制报告
            </Button>
            <Button onClick={() => setReport(null)}>关闭</Button>
          </>
        }
      >
        <p className="v2-fb-privacy" data-testid="feedback-privacy">
          <ShieldCheck size={16} aria-hidden="true" />
          <span>密钥、密码和电脑用户名均已隐藏。发送前请确认不含私有项目名称和地址。</span>
        </p>
        {report?.selfChecked === false && navigate && (
          <Notice
            tone="accent"
            icon={HeartPulse}
            title="报告中暂无检查结果"
            body="请点击「前往检查」，检查完成后再复制或导出报告，便于客服快速定位问题。"
            actions={
              <Button
                size="sm"
                icon={HeartPulse}
                onClick={() => {
                  setReport(null)
                  navigate('health')
                }}
                testId="feedback-report-go-check"
              >
                前往检查
              </Button>
            }
            testId="feedback-report-unchecked"
          />
        )}
        <ResultNotice
          {...operation}
          error={feedbackOperationError(operation.error)}
          onReveal={(path) => api.revealExportedFile(path)}
          target={exportTarget}
        />
        <Textarea
          aria-label="预览反馈报告"
          readOnly
          rows={14}
          value={report?.text ?? ''}
          testId="feedback-report-text"
        />
      </Dialog>
      <Confirm
        open={clearOpen}
        title="清除全部运行日志？"
        body={
          <>
            <p>清除后无法恢复。如需提交反馈，建议先保留日志。</p>
            <p>仅清除运行日志，不会删除工具配置、账号或对话记录。</p>
            <ResultNotice error={feedbackOperationError(operation.error)} detail={operation.detail} />
          </>
        }
        okLabel="清除"
        danger
        loading={operation.busy === 'clear'}
        onOk={() =>
          void operation.execute(
            'clear',
            async () => {
              await api.clearRuntimeLogs()
              setClearOpen(false)
              setOpenId(null)
              await resource.reload()
              // 读回来以后才记：先记的话，重读之前那一帧列表里还是旧日志，马上又被当成「读到了新日志」清掉。
              setCleared(true)
            },
            '日志已清除',
          )
        }
        onClose={() => setClearOpen(false)}
        testId="feedback-clear-confirm"
      />
    </section>
  )
}
