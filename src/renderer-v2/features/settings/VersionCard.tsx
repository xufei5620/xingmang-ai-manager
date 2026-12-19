import { useCallback, useEffect, useState } from 'react'
import { BookOpen, Download, ExternalLink, FileText, RefreshCw } from 'lucide-react'
import { Button, Logo, Notice, Pill, Progress, useToast } from '../../ui'
import { ResultNotice, relativeTimeText, useOperation, useResource, userFacingErrorMessage } from '../../business-common'
import {
  standardAccountUpdateNotice,
  updateCardTitle,
  updateDiskShortfallText,
  updateDownloadDetail,
  updateFailureLabel,
  updateInstallActionLabel,
  updateNewVersion,
  updateStatusLabel,
  withdrawnVersionAdvice,
} from '../../registry/business'
import { updateDiskCleanupDetailFor } from '../../registry/update-disk-cleanup'
import { releaseNotesSection } from '../app/release-notes'
import { currentWindowOs } from '../app/window-os'
import { redownloadUpdate, retryFailedUpdateStep, updateNeedsManualReinstall, updateOffersDownloadPage } from '../app/update-retry'
import { appReleaseDownloadUrlFor } from '../../../../electron/app-download-page'
import type { PackageSite } from '../../../../electron/package-site'
import type { V2Bridge, V2Page } from '../../types'
import { UpdateInstallDialog } from './UpdateInstallDialog'

/**
 * 设置 › 版本更新最上面那张版本卡（v4 批09，原来是单独的更新页）：当前版本、状态小标签、更新内容、
 * 下载进度和那颗主按钮；撤回、要管理员密码、磁盘不够、失败、没法自动更新这几种提示照旧摆在卡里。
 * 「启动时检查新版本」「自动下载更新」两个开关在卡下面的设置行里，不在卡上再摆一份。
 */
export function VersionCard({ api, navigate, autoUpdate, packageSite }: {
  api: V2Bridge
  /** 失败提示里的「查看日志」。 */
  navigate?: (page: V2Page, section?: string) => void
  /** 「自动下载更新」开着没有：磁盘不够那句按它说接下来会怎样。 */
  autoUpdate: boolean
  /** 这一包是哪个站的（package-site.ts）：「打开下载页」去那个站的教程页。缺省 = 星芒站（旧行为）。 */
  packageSite?: PackageSite
}) {
  const load = useCallback(() => api.getUpdateState(), [api])
  const resource = useResource(load)
  const operation = useOperation()
  const showToast = useToast().show
  const [confirm, setConfirm] = useState(false)
  const [diskCleanupOpen, setDiskCleanupOpen] = useState(false)
  useEffect(() => api.onUpdateState(resource.setData), [api, resource.setData])
  const update = resource.data
  const autoUpdateOn = Boolean(update?.autoUpdateSupported && autoUpdate)
  // Linux 的 .deb：装这一步交给系统安装程序，软件只关掉、不会自己重开（updater.ts 的 UpdateInstallMethod）。
  const systemInstaller = update?.installMethod === 'system-installer'
  function check() {
    void operation.execute(
      'check',
      async () => {
        const next = await api.checkForUpdates()
        resource.setData(next)
        return next
      },
      // 查完没有新版本时说一句，按钮旁边那句「刚刚检查过」不够显眼。
      (next) => next.phase === 'not-available' && !next.currentVersionWithdrawn && next.currentVersion ? `已经是最新版本 v${next.currentVersion}` : '',
    )
  }
  function download() {
    void operation.execute('download', async () => resource.setData(await api.downloadUpdate()), '')
  }
  // 空间不够时不拦死：估算是估的，他清出了一点、或者就想试一次，由他决定。
  function downloadAnyway() {
    void operation.execute('download', async () => resource.setData(await api.downloadUpdate({ ignoreDiskSpace: true })), '')
  }
  const diskShortfallText = updateDiskShortfallText(update, autoUpdateOn)
  function redownload() {
    void operation.execute('download', async () => resource.setData(await redownloadUpdate(api)), '')
  }
  // 失败在哪一步，重试就从哪一步接着走；首页气泡走的是同一套（update-retry.ts）。
  const failure = updateFailureLabel(update?.failedStep)
  const releaseNotes = releaseNotesSection(update)
  const retryFailedStep = () => retryFailedUpdateStep(update?.failedStep, { check, redownload, confirmInstall: () => setConfirm(true) })
  const manualReinstall = updateNeedsManualReinstall(update)
  const offerDownloadPage = updateOffersDownloadPage(update)
  const openDownloadPage = () => void operation.execute('download-page', async () => { await api.openExternal(appReleaseDownloadUrlFor(packageSite)) }, '')
  // 下好了说一句「下载完成，重启后生效」。只说正在这张卡前看着下的那一次，打开设置时已经下好的不说；
  // Linux 要点「安装新版本」、要管理员密码的 Windows 也不会重启后生效，这两种不说。
  const [downloadSeen, setDownloadSeen] = useState(false)
  useEffect(() => {
    if (update?.phase === 'downloading') setDownloadSeen(true)
    else if (update?.phase === 'downloaded' && downloadSeen) {
      setDownloadSeen(false)
      if (!systemInstaller && !update.installNeedsAdminPassword) showToast('下载完成，重启后生效', 'ok')
    } else if (update?.phase !== undefined) setDownloadSeen(false)
  }, [update?.phase, update?.installNeedsAdminPassword, systemInstaller, downloadSeen, showToast])
  const downloading = update?.phase === 'downloading'
  // 「刚刚检查过」「今天 14:20 检查过」：钟点和后面的字隔一个空格。
  const checkedAt = update?.checkedAt ? relativeTimeText(update.checkedAt, Date.now()) : ''
  const checkedText = checkedAt ? `${checkedAt}${/\d$/.test(checkedAt) ? ' ' : ''}检查过` : ''
  // 只能去下载页手动装的那两种（Mac 验签不过、Windows 上 PowerShell 不让安装脚本运行）重启也装不上：
  // 右上角不说「重启后生效」，退回按阶段的那句，用提醒色。
  const statusTone = manualReinstall ? 'warn' : update?.phase === 'available' || update?.phase === 'downloading' ? 'accent' : update?.phase === 'downloaded' || update?.phase === 'not-available' ? (update.currentVersionWithdrawn ? 'warn' : 'ok') : update?.error ? 'warn' : 'neutral'
  const newVersion = updateNewVersion(update)
  const action =
    update?.phase === 'available' || update?.phase === 'cancelled' ? (
      <Button variant="primary" icon={Download} loading={operation.busy === 'download'} onClick={download}>
        下载更新
      </Button>
    ) : downloading ? (
      <Button variant="primary" loading>正在下载</Button>
    ) : update?.phase === 'downloaded' ? (
      // 验签没通过时「重启并安装」和失败卡里去掉的「重新安装」是同一条死路，下一步只在失败卡的「打开下载页」。
      manualReinstall ? null : (
        <Button variant="primary" icon={RefreshCw} onClick={() => setConfirm(true)}>
          {updateInstallActionLabel(update.installMethod)}
        </Button>
      )
    ) : (
      <Button
        variant="secondary"
        icon={RefreshCw}
        loading={update?.phase === 'checking' || operation.busy === 'check'}
        disabled={update?.phase === 'disabled'}
        onClick={check}
      >
        {update?.phase === 'error' ? '重新检查' : '检查更新'}
      </Button>
    )
  return (
    <section className="v2-version-card" data-testid="page-updates" aria-labelledby="v2-version-card-title">
      <div className="v2-version-card-head">
        <span className="v2-version-card-logo" aria-hidden="true"><Logo kind="micro" height={40} /></span>
        <div>
          <h2 id="v2-version-card-title">星芒AI管理工具</h2>
          <p data-testid="updates-current-version">{update?.currentVersion ? `当前版本 v${update.currentVersion}` : resource.error ? '版本暂未获取' : '正在读取更新状态…'}</p>
        </div>
        {update && (
          <span data-testid={newVersion && update.phase === 'available' ? 'updates-new-version' : undefined}>
            <Pill tone={statusTone}>{manualReinstall ? updateCardTitle(update) : updateStatusLabel(update)}</Pill>
          </span>
        )}
      </div>
      <ResultNotice
        error={resource.error || operation.error}
        detail={resource.error ? resource.detail : operation.detail}
        message={operation.message}
      />
      <div className="v2-version-card-notes">
        <h3 id="v2-version-card-notes-title">{releaseNotes.title}</h3>
        {/* 说明再长也只占卡里一截，多了在这一截里自己滚：「重启并安装」不会被挤到看不见的地方（11-10）。 */}
        <div className="v2-version-card-notes-body" role="region" aria-labelledby="v2-version-card-notes-title" tabIndex={0} data-testid="updates-notes-body">
          {releaseNotes.items ? (
            <ul className="v2-business-release-notes-list" data-testid={update?.availableVersion ? 'updates-new-notes' : 'updates-installed-notes'}>
              {releaseNotes.items.map((item, index) => <li key={index}>{item}</li>)}
            </ul>
          ) : (
            <p>{releaseNotes.text}</p>
          )}
        </div>
      </div>
      {update?.progress && (
        <div className="v2-version-card-progress">
          <Progress value={update.progress.percent} label={`${update.progress.percent.toFixed(0)}%`} />
          <p data-testid="updates-progress-detail">{updateDownloadDetail(update.progress)}</p>
        </div>
      )}
      {update?.currentVersionWithdrawn && (
        <Notice tone="warn" title="该版本存在已知问题" body={withdrawnVersionAdvice(update)} testId="updates-current-withdrawn" />
      )}
      {/* 账号不是管理员的 Windows 电脑：下好的新版本不自动装，就在「重启并安装」旁边说清要谁来点。 */}
      {update?.phase === 'downloaded' && update.installNeedsAdminPassword && (
        <Notice tone="warn" title={standardAccountUpdateNotice.title} body={standardAccountUpdateNotice.body} testId="updates-admin-password" />
      )}
      {update?.unsignedChannel && !update.autoUpdateSupported && (
        <p className="v2-version-card-line" data-testid="updates-channel-unsigned"><span>更新方式</span>每次下载和安装新版本前将先征求您的确认</p>
      )}
      {diskShortfallText && (
        <Notice
          tone="warn"
          title="磁盘空间不足，新版本暂不下载"
          body={<><p>{diskShortfallText}</p>{diskCleanupOpen && <p data-testid="updates-disk-cleanup">{updateDiskCleanupDetailFor(currentWindowOs())}</p>}</>}
          testId="updates-disk-shortfall"
          actions={
            <>
              <Button size="sm" icon={BookOpen} onClick={() => setDiskCleanupOpen((open) => !open)}>{diskCleanupOpen ? '收起' : '查看清理方法'}</Button>
              <Button size="sm" icon={Download} loading={operation.busy === 'download'} onClick={downloadAnyway}>仍要下载</Button>
            </>
          }
        />
      )}
      {update?.error && (
        <Notice
          tone="warn"
          title={failure.title}
          body={userFacingErrorMessage(update.error)}
          testId={`updates-failure-${update.failedStep ?? 'unknown'}`}
          actions={
            <>
              {!manualReinstall && (
                <Button size="sm" icon={!update.failedStep || update.failedStep === 'download' ? Download : RefreshCw} onClick={retryFailedStep}>
                  {failure.retry}
                </Button>
              )}
              {offerDownloadPage && <Button size="sm" icon={ExternalLink} onClick={openDownloadPage}>打开下载页</Button>}
              <Button size="sm" icon={FileText} onClick={() => navigate?.('feedback', 'log')}>查看日志</Button>
            </>
          }
        />
      )}
      {update?.installMethod === 'manual' && (
        <Notice
          tone="warn"
          title="本机无法自动更新"
          body="本机的星芒并非通过安装包安装，无法自动更新。请前往下载页下载新版本安装包，安装后打开即可。"
          testId="updates-manual-install"
          actions={<Button size="sm" icon={ExternalLink} onClick={openDownloadPage}>打开下载页</Button>}
        />
      )}
      {update?.development && <p className="v2-version-card-line">当前是开发运行环境。</p>}
      <div className="v2-version-card-foot">
        {checkedText && <span>{checkedText}</span>}
        {action}
      </div>
      <UpdateInstallDialog api={api} update={update} open={confirm} onClose={() => setConfirm(false)} operation={operation} />
    </section>
  )
}
