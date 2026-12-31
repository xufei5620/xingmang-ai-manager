import type { CompanionDetail, CompanionTidyFile, CompanionTidyPlan } from '../../../core/companion-contract'
import { useRef, useState } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, MenuRow } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ActionButton, usePending } from './ActionButton'
import { Bird, Notice } from './BotParts'
import { countTidyFiles, groupTidyFiles, resolveFileLook, resolveFolderIcon, type TidyGroup } from './bot-state'
import type { BotsActions } from './types'

const collapsedCount = 3

function FileIcon({ name, size = 14 }: { name: string; size?: number }) {
  const { icon, kind } = resolveFileLook(name)
  return <span className={classNames('bots-file-icon', kind, size > 14 && 'large')}><Icon name={icon} size={size} /></span>
}

interface MovableFileProps {
  file: CompanionTidyFile
  plan: CompanionTidyPlan
  readOnly: boolean
  onMove(targetFolderId: string | null): void
}

/** 点一下文件名就能换到别的文件夹。 */
function MovableFile({ file, plan, readOnly, onMove }: MovableFileProps) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  function choose(folderId: string | null) {
    setOpen(false)
    if (folderId !== file.targetFolderId) onMove(folderId)
  }
  const check = <Icon name="check" size={16} className="xm-menu-check" />
  return (
    <>
      <button ref={anchor} type="button" className="bots-file" aria-haspopup="menu" aria-expanded={open} title={`${file.name}，更改位置`} disabled={readOnly} onClick={() => setOpen(true)}>
        <FileIcon name={file.name} />
        <em>{file.name}{file.targetFolderId === null && file.reason && <small>{file.reason}</small>}</em>
        <Icon name="chevron-down" size={14} />
      </button>
      {open && (
        <Popover anchor={anchor} width={236} label="移动到" compact onClose={() => setOpen(false)}>
          <PopoverCard>
            <div className="bots-menu-title">移动到</div>
            {plan.folders.map(({ folderId, name }) => <MenuRow key={folderId} icon={resolveFolderIcon(name)} label={name} trailing={folderId === file.targetFolderId && check} onSelect={() => choose(folderId)} />)}
            <div className="xm-menu-rule" />
            <MenuRow icon="circle-question-mark" label="暂不整理" trailing={file.targetFolderId === null && check} onSelect={() => choose(null)} />
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

function FolderCard({ group, plan, readOnly, bot, actions }: { group: TidyGroup; plan: CompanionTidyPlan; readOnly: boolean; bot: CompanionDetail; actions: BotsActions }) {
  const [expanded, setExpanded] = useState(false)
  const [name, setName] = useState(group.name)
  const { folderId, files } = group
  function rename() {
    const next = name.trim()
    if (folderId === null || next === '' || next === group.name) setName(group.name)
    else void Promise.resolve(actions.onRenameTidyFolder(bot.companionId, folderId, next)).then((saved) => { if (saved === false) setName(group.name) })
  }
  const shown = expanded || folderId === null ? files : files.slice(0, collapsedCount)
  return (
    <div className="bots-card bots-folder">
      <div>
        <span className="bots-setting-icon"><Icon name={folderId === null ? 'circle-question-mark' : resolveFolderIcon(group.name)} size={18} /></span>
        {folderId === null || readOnly
          ? <b className="bots-grow">{group.name}</b>
          : <input className="bots-grow" aria-label="文件夹名称" maxLength={20} autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} onBlur={rename} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.currentTarget.blur() }} />}
        <small>{files.length} 个</small>
      </div>
      <div>{shown.map((file) => <MovableFile key={file.fileId} file={file} plan={plan} readOnly={readOnly} onMove={(target) => actions.onMoveTidyFile(bot.companionId, file.fileId, target)} />)}</div>
      {folderId !== null && files.length > collapsedCount && <Button variant="quiet" className="bots-folder-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '展开'}</Button>}
    </div>
  )
}

function FolderTiles({ plan, bot, actions }: { plan: CompanionTidyPlan; bot: CompanionDetail; actions: BotsActions }) {
  return (
    <div className="bots-folder-tiles">
      {groupTidyFiles(plan).filter(({ folderId, files }) => folderId !== null && files.length > 0).map(({ folderId, name, files }) => (
        <button key={folderId} type="button" className="bots-card" title={name} onClick={() => actions.onOpenTidyFolder(bot.companionId, folderId ?? undefined)}>
          <span><Icon name={resolveFolderIcon(name)} size={20} /></span>
          <b>{name}</b>
          <small>{files.length} 个</small>
        </button>
      ))}
    </div>
  )
}

function Leftovers({ files, bot, actions }: { files: CompanionTidyPlan['notMoved']; bot: CompanionDetail; actions: BotsActions }) {
  return (
    <div className="bots-card bots-rows bots-leftovers">
      {files.map(({ fileId, name, reason }) => (
        <div key={fileId} className="bots-attention">
          <FileIcon name={name} size={18} />
          <div className="bots-grow"><b title={name}>{name}</b><span>{reason}</span></div>
          <Button onClick={() => actions.onOpenTidyFolder(bot.companionId)}>打开</Button>
        </div>
      ))}
    </div>
  )
}

/** 文件整理：先列清单，客户点了才动，动完能放回。 */
export function TidyBoard({ bot, plan, actions }: { bot: CompanionDetail; plan: CompanionTidyPlan; actions: BotsActions }) {
  const { files, folders, left } = countTidyFiles(plan)
  const source = bot.folder?.displayName ?? '原文件夹'
  switch (plan.phase) {
    case 'save-pending':
      return (
        <Notice tone="soft" icon="triangle-alert" title={bot.statusLabel} detail={bot.attentionText}>
          <ActionButton variant="primary" onAction={() => actions.onContinueTidy(bot.companionId, { planId: plan.planId, saveRevision: plan.revision })}>重新保存</ActionButton>
        </Notice>
      )
    case 'awaiting-confirmation': {
      const readOnly = bot.state !== 'awaiting-confirmation'
      return (
        <>
          <div className="bots-plan-title">
            <div className="bots-grow">
              <b>将 {files} 个文件整理到 {folders} 个文件夹</b>
              {plan.remainingCount > 0 && <span>还有 {plan.remainingCount} 个文件，下次再整理</span>}
            </div>
            {!readOnly && <ActionButton variant="primary" disabled={files === 0} onAction={() => actions.onConfirmTidy(bot.companionId)}>确认整理</ActionButton>}
          </div>
          <div className="bots-folders">
            {groupTidyFiles(plan).filter(({ folderId, files: inside }) => folderId !== null || inside.length > 0).map((group) => <FolderCard key={`${group.folderId}:${group.name}`} group={group} plan={plan} readOnly={readOnly} bot={bot} actions={actions} />)}
          </div>
        </>
      )
    }
    case 'moving':
    case 'restoring': {
      const total = plan.phase === 'moving' ? files : files - plan.notMoved.length
      return (
        <>
          <div className="bots-card bots-moving" role="progressbar" aria-label={plan.phase === 'moving' ? '整理中' : '还原中'} aria-valuemin={0} aria-valuemax={total} aria-valuenow={plan.processedCount}>
            <b>{plan.phase === 'moving' ? '整理中' : '还原中'}</b>
            <strong>{plan.processedCount}<small> / {total}</small></strong>
            <div><i style={{ width: `${total > 0 ? plan.processedCount / total * 100 : 0}%` }} /></div>
          </div>
          <FolderTiles plan={plan} bot={bot} actions={actions} />
        </>
      )
    }
    case 'moved': {
      const failed = plan.notMoved.length
      const moved = files - failed
      const undo = moved > 0 && <ActionButton onAction={() => actions.onRestoreTidy(bot.companionId)}><Icon name="undo-2" size={16} />还原</ActionButton>
      return failed > 0
        ? <><Notice tone="soft" icon="triangle-alert" title="整理未完成" detail={`已移动 ${moved} 个，剩余 ${failed} 个`}><ActionButton variant="primary" onAction={() => actions.onContinueTidy(bot.companionId)}>继续整理</ActionButton>{moved > 0 && <ActionButton onAction={() => actions.onRestoreTidy(bot.companionId)}>全部撤销</ActionButton>}</Notice><Leftovers files={plan.notMoved} bot={bot} actions={actions} /></>
        : <><Notice tone="good" icon="circle-check" title={`已整理 ${moved} 个文件`} detail={left > 0 ? `其余 ${left} 个保留在“${source}”` : null}>{undo}</Notice><FolderTiles plan={plan} bot={bot} actions={actions} /></>
    }
    case 'restored': {
      const failed = plan.notRestored.length
      const restored = files - plan.notMoved.length - failed
      return failed > 0
        ? <><Notice tone="soft" icon="undo-2" title={`已还原 ${restored} 个文件，${failed} 个未还原`} detail="以下文件未还原，已保留在当前位置。"><ActionButton onAction={() => actions.onRestoreTidy(bot.companionId)}><Icon name="undo-2" size={16} />再次还原</ActionButton></Notice><Leftovers files={plan.notRestored} bot={bot} actions={actions} /></>
        : <Notice tone="good" icon="circle-check" title={`已还原 ${restored} 个文件`} detail={`已放回“${source}”`} />
    }
  }
}

const placeNames = { downloads: '下载', desktop: '桌面' } as const

/** 选文件夹只在本机数文件。旧版把空目录提示放在运行记录里，仍然能看见。 */
export function TidyStart({ bot, actions }: { bot: CompanionDetail; actions: BotsActions }) {
  const [pending, run] = usePending()
  const listing = bot.state === 'running' || bot.state === 'queued'
  const { folder, tidyFileCount, tidyRecentCount } = bot
  const previousHint = tidyFileCount === undefined && (bot.state === 'idle' || bot.state === 'paused') && bot.currentRun?.outcome === 'completed' && bot.currentRun.scheduledFor === null && bot.tidyPlaces.length > 0
    ? bot.currentRun.summary
    : null
  const choiceHint = tidyFileCount === 0
    ? tidyRecentCount ? `有 ${tidyRecentCount} 个文件刚改动过，请 10 分钟后再来整理` : '这个文件夹里没有可整理的文件，请选择其他文件夹'
    : tidyFileCount != null ? `可整理 ${tidyFileCount} 个文件` : previousHint
  return (
    <div className="bots-tidy-start">
      <div className="bots-scene rounded"><Bird avatar={bot.avatar} pose={listing ? 'fly' : 'rest'} scale={1.9} /></div>
      <h1>{listing ? '分析文件中' : folder ? `已选择“${folder.displayName}”` : '选择要整理的文件夹'}</h1>
      <p role="status">{listing ? folder?.displayName : choiceHint ?? (folder ? '文件数量待确认，可重新选择文件夹查看' : '选择文件夹只在本机统计文件，运行后可查看整理方案')}</p>
      {!listing && (
        <div className="bots-places">
          {bot.tidyPlaces.map(({ place, fileCount }) => (
            <button key={place} type="button" className="bots-card" disabled={pending} onClick={() => run(() => actions.onChooseTidyFolder(bot.companionId, place))}>
              <span className="bots-setting-icon"><Icon name={place === 'downloads' ? 'download' : 'monitor'} size={22} /></span>
              <b>{placeNames[place]}</b>
              {fileCount !== null && <small>{fileCount} 个文件</small>}
            </button>
          ))}
          <button type="button" className="bots-card" disabled={pending} onClick={() => run(() => actions.onChooseTidyFolder(bot.companionId, 'other'))}>
            <span className="bots-setting-icon"><Icon name="folder-open" size={22} /></span>
            <b>选择其他文件夹</b>
          </button>
        </div>
      )}
    </div>
  )
}
