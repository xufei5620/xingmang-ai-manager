import { useEffect, useState } from 'react'
import type { StorageCopyCleanup, StorageFolderState, StorageFoundFolder, StorageSnapshot } from '../../../core/storage-contract'
import type { UiResult } from '../../../core/common'
import { Button } from '../../ui/controls'
import { readResult } from '../shared/read-result'
import { SettingsCard, SettingsHeading, SettingsRow } from '../settings/SettingsLayout'
import { FailureLine, ProgressBar } from '../settings/SettingsParts'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction } from '../settings/use-settings-action'
import { ChooseFolderDialog } from './ChooseFolderDialog'
import { describeFoundTitle, describeProgress, formatSpace, movePercent, noticeableCopyBytes, summarizeFolder, type StorageFolderService } from './storage-copy'
import './storage.css'

interface StorageFolderSectionProps {
  service: StorageFolderService
  isWindows: boolean
  /** 画布的标题和这里的操作要用同一次读取结果。 */
  onStateChange?(state: StorageFolderState | 'read-failed'): void
  /** 结果待核对的作品，去用量明细看有没有扣费。那一页没接通就不给按钮。 */
  onViewUsage?(): void
}

interface StorageFolderCardProps {
  snapshot: StorageSnapshot
  pending: boolean
  failure?: string
  onChoose(): void
  onFind(): void
  onRecheck(): void
  onOpen(): void
  onContinue(): void
  onCancel(): void
  /** 接着用重装前的那个文件夹。 */
  onUseEarlier(): void
  /** 原来的硬盘不在了。 */
  onLost(): void
  /** 改过的作品按现在的样子搬。 */
  onAcceptChanged(): void
  onViewUsage?(): void
  /** 来回换文件夹留下的旧副本，太少就不提。 */
  olderCopyBytes?: number
  cleanup?: StorageCopyCleanup
  onCleanCopies?(): void
}

function FolderActions({ snapshot, pending, onChoose, onFind, onRecheck, onOpen, onContinue, onCancel, onUseEarlier, onLost }: StorageFolderCardProps) {
  switch (snapshot.state) {
    case 'checking': return null
    case 'check-failed': return <Button disabled={pending} onClick={onRecheck}>重新检查</Button>
    case 'ready': return <><Button disabled={pending} aria-label="打开素材文件夹" onClick={onOpen}>打开</Button><Button disabled={pending} aria-label="更换素材文件夹" onClick={onChoose}>更换</Button></>
    case 'missing': return snapshot.earlierFolder
      ? <><Button disabled={pending} onClick={onChoose}>选择其他位置</Button><Button variant="primary" disabled={pending} onClick={onUseEarlier}>继续使用</Button></>
      : <><Button disabled={pending} onClick={onFind}>找回原文件夹</Button><Button variant="primary" disabled={pending} onClick={onChoose}>选择位置</Button></>
    case 'unavailable': return <><Button disabled={pending} onClick={onLost}>换新位置</Button><Button disabled={pending} onClick={onRecheck}>重新检查</Button><Button variant="primary" disabled={pending} onClick={onFind}>找回原文件夹</Button></>
    case 'moving': return <Button disabled={pending} onClick={onCancel}>取消</Button>
    case 'move-paused': return <><Button disabled={pending} onClick={onCancel}>取消更换</Button><Button variant="primary" disabled={pending} onClick={onContinue}>继续</Button></>
  }
}

function copySpace(bytes: number): string {
  return bytes < 1024 ** 2 ? '不到 1 MB' : formatSpace(bytes)
}

function describeCopyCleanup({ freedBytes, remaining }: StorageCopyCleanup): string {
  if (!remaining) return freedBytes ? `已清理，释放 ${copySpace(freedBytes)}` : '没有可以清理的文件'
  const released = freedBytes ? `已释放 ${copySpace(freedBytes)}，剩余` : '有'
  return `${released} ${remaining.count} 个文件未能清理，请稍后重试`
}

export function StorageFolderCard(props: StorageFolderCardProps) {
  const { snapshot, pending, failure, onAcceptChanged, onViewUsage, olderCopyBytes = 0, cleanup, onCleanCopies } = props
  const remaining = cleanup?.remaining
  const { state, progress, lastMove, needsReviewWorks } = snapshot
  const { title, description } = summarizeFolder(snapshot)
  return (
    <>
      <SettingsCard>
        <SettingsRow title={title} description={description} className="wraps"><FolderActions {...props} /></SettingsRow>
        {state === 'moving' && (
          <div className="storage-progress">
            <ProgressBar percent={movePercent(progress)} label="更换进度" />
            <small>{describeProgress(progress)}</small>
          </div>
        )}
        {needsReviewWorks > 0 && (
          <SettingsRow title={`${needsReviewWorks} 件作品结果待核对`} description="重新生成前请先核对用量，以免重复扣费">
            {onViewUsage && <Button onClick={onViewUsage}>查看用量</Button>}
          </SettingsRow>
        )}
        {(remaining || olderCopyBytes >= noticeableCopyBytes) && (
          <SettingsRow title="重复的旧副本" description={remaining ? `尚未清理，约占 ${copySpace(remaining.bytes)}` : `更换文件夹时留下，约占 ${formatSpace(olderCopyBytes)}`}>
            <Button disabled={pending} aria-label="清理重复的旧副本" onClick={onCleanCopies}>清理</Button>
          </SettingsRow>
        )}
      </SettingsCard>
      {cleanup && <p className="storage-outcome" role="status">{describeCopyCleanup(cleanup)}</p>}
      {state !== 'moving' && lastMove && lastMove.result !== 'failed' && <p className="storage-outcome" role="status">{lastMove.customerMessage}</p>}
      <FailureLine message={failure ?? (state !== 'moving' && lastMove?.result === 'failed' ? lastMove.customerMessage : undefined)} />
      {state === 'ready' && lastMove?.changedWorkPlaceId && <div className="storage-accept"><Button disabled={pending} onClick={onAcceptChanged}>按现在的样子搬</Button></div>}
    </>
  )
}

/** 设置里“数据与隐私”的一段：作品放在哪、换地方、找回、搬到一半怎么办。 */
export function StorageFolderSection({ service, isWindows, onViewUsage, onStateChange }: StorageFolderSectionProps) {
  const [snapshot, setSnapshot] = useState<StorageSnapshot>()
  const [readFailure, setReadFailure] = useState<string>()
  const [attempt, setAttempt] = useState(0)
  const [failure, setFailure] = useState<string>()
  const [choosing, setChoosing] = useState<'choose' | 'lost'>()
  const [askingLost, setAskingLost] = useState(false)
  const [found, setFound] = useState<StorageFoundFolder>()
  const [copies, setCopies] = useState<{ bytes: number; cleanup?: StorageCopyCleanup }>({ bytes: 0 })
  const [askingCopies, setAskingCopies] = useState(false)
  const { pending, run } = useSettingsAction()
  const ready = snapshot?.state === 'ready'
  const lastMoveAt = snapshot?.lastMove?.finishedAt
  const state = snapshot?.state ?? (readFailure === undefined ? 'checking' : 'read-failed')
  useEffect(() => { onStateChange?.(state) }, [onStateChange, state])

  // 换完一次会多出一份，所以每次换完都再看一眼。读不到就不提，不影响别的。
  useEffect(() => {
    setCopies({ bytes: 0 })
    if (!ready) return
    let current = true
    service.measureOlderCopies().then((result) => {
      if (current && result.ok) setCopies({ bytes: result.data.bytes })
    }, () => undefined)
    return () => { current = false }
  }, [service, ready, lastMoveAt, snapshot?.sessionRevision])

  useEffect(() => {
    let current = true
    let newer = false
    setSnapshot(undefined)
    setReadFailure(undefined)
    const unsubscribe = service.subscribe((event) => {
      if (!current || event.type !== 'storage-changed') return
      newer = true
      setReadFailure(undefined)
      setSnapshot(event.snapshot)
    })
    void readResult(() => service.getState(), '暂时无法读取素材文件夹，请稍后重试').then((result) => {
      // 事件比第一次读到的新，别让晚到的旧状态盖回去。
      if (!current || newer) return
      if (result.ok) setSnapshot(result.data)
      else setReadFailure(result.error.customerMessage)
    })
    return () => {
      current = false
      unsubscribe()
    }
  }, [service, attempt])

  async function act<TData>(work: () => Promise<UiResult<TData>>, onDone?: (data: TData) => void) {
    setFailure(undefined)
    const outcome = await run(async () => {
      const result = await work()
      if (!result.ok) return { ok: false, message: result.error.customerMessage }
      onDone?.(result.data)
      return { ok: true }
    })
    if (outcome && !outcome.ok) setFailure(outcome.message)
  }

  function find() {
    void act(() => service.browseForExistingFolder(), (folder) => setFound(folder ?? undefined))
  }

  return (
    <>
      <SettingsHeading>素材文件夹</SettingsHeading>
      {snapshot
        ? (
          <StorageFolderCard
            snapshot={snapshot}
            pending={pending}
            failure={found || askingCopies ? undefined : failure}
            onChoose={() => setChoosing('choose')}
            onFind={find}
            onLost={() => setAskingLost(true)}
            onUseEarlier={() => {
              const earlier = snapshot.earlierFolder
              if (earlier) void act(() => service.useExistingFolder({ foundId: earlier.foundId }), setSnapshot)
            }}
            onAcceptChanged={() => {
              const placeId = snapshot.lastMove?.changedWorkPlaceId
              // 位置是客户刚选过的，同步那一问当时已经同意。
              if (placeId) void act(() => service.chooseFolder({ placeId, changedConfirmed: true, syncedConfirmed: true }), setSnapshot)
            }}
            onRecheck={() => void act(() => service.recheck(), setSnapshot)}
            onOpen={() => void act(() => service.openFolder())}
            onContinue={() => void act(() => service.continueMove(), setSnapshot)}
            onCancel={() => void act(() => service.cancelMove(), setSnapshot)}
            onViewUsage={onViewUsage}
            olderCopyBytes={copies.bytes}
            cleanup={copies.cleanup}
            onCleanCopies={() => setAskingCopies(true)}
          />
        )
        : (
          <SettingsCard>
            {readFailure === undefined
              ? <SettingsRow title={<span role="status">正在读取</span>} />
              : <SettingsRow className="wraps" title={<span role="alert">{readFailure}</span>}><Button onClick={() => setAttempt((value) => value + 1)}>重试</Button></SettingsRow>}
          </SettingsCard>
        )}
      {askingCopies && (
        <SettingsSubdialog
          label="清理重复的旧副本"
          width={420}
          top={250}
          className="small centered"
          onClose={() => setAskingCopies(false)}
          footer={(
            <>
              <Button disabled={pending} onClick={() => setAskingCopies(false)}>取消</Button>
              <Button
                variant="primary"
                disabled={pending}
                onClick={() => void act(() => service.removeOlderCopies(), (cleanup) => {
                  setAskingCopies(false)
                  setCopies({ bytes: cleanup.remaining?.bytes ?? 0, cleanup })
                })}
              >{pending ? '正在清理' : '清理'}</Button>
            </>
          )}
        >
          <h2>清理重复的旧副本？</h2>
          <p>只删除与现有作品完全相同的文件，约 {copySpace(copies.bytes)}，删除后无法恢复。内容不同的文件会保留。</p>
          <FailureLine message={failure} />
        </SettingsSubdialog>
      )}
      {choosing && (
        <ChooseFolderDialog
          key={snapshot?.sessionRevision}
          service={service}
          isWindows={isWindows}
          replacing={snapshot?.state === 'ready'}
          lost={choosing === 'lost'}
          // 自动找到的可能不是最后用的那个，选位置时也要能指回自己的文件夹。
          onFind={choosing === 'choose' ? () => {
            setChoosing(undefined)
            find()
          } : undefined}
          onClose={() => setChoosing(undefined)}
        />
      )}
      {askingLost && (
        <SettingsSubdialog
          label="换新位置"
          width={420}
          top={250}
          className="small centered"
          onClose={() => setAskingLost(false)}
          footer={(
            <>
              <Button onClick={() => setAskingLost(false)}>取消</Button>
              <Button
                variant="primary"
                onClick={() => {
                  setAskingLost(false)
                  setChoosing('lost')
                }}
              >选择新位置</Button>
            </>
          )}
        >
          <h2>原来的硬盘不在了？</h2>
          <p>硬盘还能接上时，请先接好再点「重新检查」。更换后，原文件夹里的作品要接回硬盘才能查看。</p>
        </SettingsSubdialog>
      )}
      {found && (
        <SettingsSubdialog
          label="找回素材文件夹"
          width={420}
          top={250}
          className="small centered"
          onClose={() => setFound(undefined)}
          footer={(
            <>
              <Button disabled={pending} onClick={() => setFound(undefined)}>取消</Button>
              <Button variant="primary" disabled={pending} onClick={() => void act(() => service.useExistingFolder({ foundId: found.foundId }), (next) => {
                setSnapshot(next)
                setFound(undefined)
              })}
              >使用此文件夹</Button>
            </>
          )}
        >
          <h2>{describeFoundTitle(found)}</h2>
          <p>{found.displayLocation}</p>
          {found.missingWorks > 0 && <p>这个文件夹较早，缺少后来的 {found.missingWorks} 件作品。如有更新的文件夹，请选择那一个。</p>}
          <FailureLine message={failure} />
        </SettingsSubdialog>
      )}
    </>
  )
}
