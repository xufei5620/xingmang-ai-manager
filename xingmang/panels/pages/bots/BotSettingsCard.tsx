import type { CompanionDetail } from '../../../core/companion-contract'
import { useState, type FormEvent } from 'react'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { isImeComposing } from '../../ui/ime'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { UpdateDraftDialog, useLeaveGuard, useUpdateEditor } from '../shared/unsaved-text'
import { ActionButton, isRepeatedClick, usePending } from './ActionButton'
import { AiMenu, Bird, FrequencyMenu, SettingRow, SiteRows, TimeStepper } from './BotParts'
import { canChangeFolder, formatFileSize, limits, resolveHeaderActions, resolvePose, resolvePresetSchedule, resolveTone } from './bot-state'
import type { BotDetailView, BotsActions, MemorySaveResult, SettingsChange } from './types'

interface MemoryEditorProps {
  initial: string
  pending: boolean
  unconfirmed: boolean
  onSave(text: string): void
  onCancel(): void
}

function MemoryEditor({ initial, pending, unconfirmed, onSave, onCancel }: MemoryEditorProps) {
  const [text, setText] = useState(initial)
  const leave = useLeaveGuard()
  const editor = useUpdateEditor('Bot 的记忆', text.trim() !== '' && text.trim() !== initial, unconfirmed ? 'unconfirmed' : pending)
  function submit(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    if (!unconfirmed && (text.trim() === '' || text.trim() === initial)) onCancel()
    else onSave(text.trim())
  }
  const form = (
    <form className="bots-memory-editor" onSubmit={submit} onKeyDown={(event) => {
      if (editor || event.key !== 'Escape' || isImeComposing(event.nativeEvent)) return
      event.stopPropagation()
      if (!pending) leave(onCancel)
    }}>
      <input autoFocus data-autofocus={editor ? true : undefined} readOnly={pending || unconfirmed} autoComplete="off" maxLength={limits.maxMemoryLength} aria-label={initial ? '编辑记忆' : '添加记忆'} placeholder="例如：标题保持简短" value={text} onChange={(event) => setText(event.target.value)} />
      <Button type="submit" variant="quiet" disabled={pending}>{unconfirmed ? '重新核对' : '保存'}</Button>
    </form>
  )
  if (!editor) return form
  return (
    <UpdateDraftDialog editor={editor} label="Bot 的记忆">
      <div className="bots-card bots-memories">{form}</div>
      {unconfirmed && <p role="status">还不能确认是否已保存。请重新核对，不会重复添加。</p>}
    </UpdateDraftDialog>
  )
}

function Memories({ bot, actions }: { bot: BotDetailView; actions: BotsActions }) {
  /** 正在改哪一条；'new' 是新加的那条。 */
  const [editing, setEditing] = useState<string | null>(null)
  const [check, setCheck] = useState<Exclude<MemorySaveResult, boolean> | null>(null)
  // 保存成功会关掉编辑框，等结果时不能换到另一条记忆或继续改动已提交的文字。
  const [pending, run] = usePending()
  const leave = useLeaveGuard()
  const { memories, companionId, memoryRetries = [] } = bot
  const full = memories.length >= limits.maxMemories
  function edit(id: string | null) {
    setCheck(null)
    setEditing(id)
  }
  function save(text: string, memoryId?: string) {
    run(async () => {
      const result = await (check ? check.recheck() : actions.onSaveMemory(companionId, text, memoryId))
      if (typeof result === 'object') setCheck(result)
      else if (result === false) setCheck(null)
      else edit(null)
    })
  }
  const editor = { pending, unconfirmed: check !== null, onCancel: () => edit(null) }
  return (
    <>
      <div className="bots-side-heading">
        <h3>记忆</h3>
        <Button variant="quiet" disabled={full || pending} title={full ? `最多 ${limits.maxMemories} 条，请先删除不用的` : undefined} onClick={() => { if (editing !== 'new') leave(() => edit('new')) }}><Icon name="plus" size={15} />添加记忆</Button>
      </div>
      <div className="bots-card bots-memories">
        {check && <p role="status">还不能确认是否已保存。请重新核对，不会重复添加。</p>}
        {memories.map(({ memoryId, text }) => editing === memoryId
          ? <MemoryEditor key={memoryId} {...editor} initial={text} onSave={(next) => save(next, memoryId)} />
          : (
            <div key={memoryId}>
              <span>{text}</span>
              <IconButton icon="pencil" iconSize={15} label="编辑" disabled={pending} onClick={() => leave(() => edit(memoryId))} />
              <IconButton icon="x" iconSize={15} label="删除" onClick={(event) => { if (!isRepeatedClick(event)) void actions.onRemoveMemory(companionId, memoryId) }} />
            </div>
          ))}
        {editing === 'new' && <MemoryEditor {...editor} initial="" onSave={(text) => save(text)} />}
        {memoryRetries.map(({ memoryId, text, retry }) => (
          <div key={`retry:${memoryId}`} role="status">
            <span>未恢复 · {text}</span>
            <ActionButton variant="quiet" onAction={retry}>重试</ActionButton>
          </div>
        ))}
        {memories.length === 0 && memoryRetries.length === 0 && editing === null && <p>暂无记忆</p>}
      </div>
    </>
  )
}

interface ScheduleCardProps {
  bot: CompanionDetail
  startsAtLogin: boolean
  firstNews: boolean
  actions: BotsActions
}

function ScheduleCard({ bot, startsAtLogin, firstNews, actions }: ScheduleCardProps) {
  /** 已经开着的不占地方；在这里打开的留在原处，点错了能马上关。 */
  const [offered] = useState(!startsAtLogin)
  const [saving, save] = usePending()
  const preset = bot.kind === 'custom' ? null : resolvePresetSchedule(bot)
  const confirmSchedule = bot.scheduleNeedsConfirmation && !preset?.enabled
  const ai = bot.aiOptions.find(({ family }) => family === bot.ai)?.displayName ?? '所选 AI'
  const onChange = (change: SettingsChange) => actions.onChangeSettings(bot.companionId, change)
  return (
    <div className="bots-card bots-schedule">
      <div><FrequencyMenu plain schedule={bot.schedule} onChange={(schedule) => onChange({ schedule })} /><span className="xm-spacer" /><TimeStepper time={bot.schedule.time} onChange={(time) => onChange({ schedule: { ...bot.schedule, time } })} /></div>
      <div><span className="bots-grow">使用的 AI</span><AiMenu ai={bot.ai} options={bot.aiOptions} onChange={(ai) => onChange({ ai })} /></div>
      {preset && (
        <div className="bots-automatic">
          <div id="bots-run-disclosure">
            {confirmSchedule && <p>无法确认旧版的自动运行设置，已保留原定时间。如需自动运行，请手动开启。</p>}
            <p>{preset.hint}每次使用 AI 都会产生费用。</p>
            {bot.kind === 'tidy' && <p>运行时会把文件编号、文件名、大小、修改日期和你设置的记忆发送给 {ai}，不发送文件内容或完整路径。确认前不会移动文件，整理后可还原。</p>}
          </div>
          <div className="bots-auto-switch">
            <span className="bots-grow">自动运行{!preset.enabled && <small>{preset.ready ? '已关闭' : bot.kind === 'news' ? '默认关闭，设置主题和来源后可开启' : '默认关闭，选择文件夹后可开启'}</small>}</span>
            {confirmSchedule && <Button variant="quiet" disabled={saving} onClick={() => save(() => onChange({ scheduleEnabled: false }))}>保持关闭</Button>}
            <button type="button" role="switch" className="xm-switch" aria-label="自动运行" aria-describedby="bots-run-disclosure" aria-checked={preset.enabled} disabled={saving || (!preset.enabled && !preset.ready)} onClick={() => save(() => onChange({ scheduleEnabled: !preset.enabled }))} />
          </div>
          {(firstNews || resolveHeaderActions(bot).run) && (
            <ActionButton variant="primary" className="bots-first-run" aria-describedby="bots-run-disclosure" disabled={!preset.ready} onAction={() => actions.onRun(bot.companionId)}>{firstNews ? '生成首份资讯' : '立即运行'}</ActionButton>
          )}
        </div>
      )}
      {(offered || !startsAtLogin) && (
        <div className="bots-startup">
          <span className="bots-grow">开机自动启动{!startsAtLogin && <small>重启电脑后，需打开星芒 AI 才会运行</small>}</span>
          <Switch checked={startsAtLogin} label="开机自动启动" onChange={actions.onChangeStartAtLogin} />
        </div>
      )}
    </div>
  )
}

export function ChangeFolderButton({ bot, actions, variant }: { bot: CompanionDetail; actions: BotsActions; variant: 'quiet' | 'plain' | 'primary' }) {
  const { companionId, kind } = bot
  const enabled = canChangeFolder(bot)
  const hint = !enabled ? '请先处理当前任务或保存结果' : kind === 'custom' ? '更换后需重新勾选文件' : undefined
  return (
    <ActionButton variant={variant} disabled={!enabled} title={hint} onAction={() => kind === 'tidy'
      ? actions.onChooseTidyFolder(companionId, 'other')
      : actions.onChangeSettings(companionId, { chooseFolder: true })}>更换文件夹</ActionButton>
  )
}

function FolderFiles({ bot, change }: { bot: CompanionDetail; change: BotsActions['onChangeSettings'] }) {
  const { folder, files } = bot
  const [pending, save] = usePending()
  const [chosen, setChosen] = useState<readonly string[] | null>(null)
  if (!folder?.allowed) return null
  if (bot.fileScan === 'pending') return <p className="bots-file-hint">正在检查文件夹…</p>
  if (bot.fileScan === 'failed') return <p className="bots-file-hint">未能读取文件夹，请检查文件夹是否可用，再重新打开这个 Bot。</p>
  if (!files.length) return bot.state === 'setup-required' ? <p className="bots-file-hint">这个文件夹里没有能读取的文件</p> : null
  const selectedFileIds = files.filter((file) => file.unsupportedReason === null && (chosen?.includes(file.fileId) ?? file.selected)).map((file) => file.fileId)
  const count = selectedFileIds.length
  const changed = chosen !== null && files.some((file) => file.selected !== selectedFileIds.includes(file.fileId))
  return (
    <details className="bots-folder-files" open={bot.state === 'setup-required'}>
      <summary>发送给 AI 的文件 · 已选 {count} 个{changed && '（未保存）'}</summary>
      <div className="bots-source-files">
        {files.map(({ fileId, name, unsupportedReason, sizeBytes }) => {
          const checked = selectedFileIds.includes(fileId)
          return (
            <button key={fileId} type="button" role="checkbox" aria-checked={checked}
              disabled={pending || unsupportedReason !== null || (!checked && count >= limits.maxSourceFiles)}
              title={name} onClick={() => setChosen(checked ? selectedFileIds.filter((id) => id !== fileId) : [...selectedFileIds, fileId])}>
              <i><Icon name="check" size={13} /></i>
              <span className="bots-grow">{name}</span>
              <span>{unsupportedReason ?? formatFileSize(sizeBytes)}</span>
            </button>
          )
        })}
      </div>
      {changed && bot.state !== 'setup-required' && <p>保存前，运行时仍使用上次保存的文件。</p>}
      <div>
        <span>最多选 {limits.maxSourceFiles} 个</span>
        <Button disabled={pending || !changed || !count || count > limits.maxSourceFiles} aria-busy={pending || undefined}
          onClick={() => save(async () => {
            if (await change(bot.companionId, { folderId: folder.folderId, selectedFileIds }) !== false) setChosen(null)
          })}>保存选择</Button>
      </div>
    </details>
  )
}

function Permissions({ bot, actions }: { bot: CompanionDetail; actions: BotsActions }) {
  const { companionId, folder, kind } = bot
  const change = (next: SettingsChange) => actions.onChangeSettings(companionId, next)
  if (kind === 'tidy' && !folder) return null
  return (
    <>
      <div className="bots-side-heading">
        <h3>权限</h3>
        {folder && kind !== 'news' && <ChangeFolderButton bot={bot} actions={actions} variant="quiet" />}
      </div>
      <div className="bots-card bots-settings">
        {folder && (
          <SettingRow icon="folder" title={folder.displayName} detail={kind === 'tidy' ? '读取名称、大小和日期' : '只读已选文件，更换后需重新勾选'}>
            {kind === 'custom' && <Switch checked={folder.allowed} label={`允许访问${folder.displayName}`} onChange={(folderAllowed) => change({ folderAllowed })} />}
          </SettingRow>
        )}
        {/* 文件编号由名字生成。换了文件夹，即使同名也不能沿用尚未保存的勾选。 */}
        {kind === 'custom' && folder?.allowed && bot.stopReason !== 'folder-unavailable' && canChangeFolder(bot) && (
          <FolderFiles key={folder.folderId} bot={bot} change={actions.onChangeSettings} />
        )}
        {kind === 'news' && <SettingRow icon="globe" title="网页" />}
        {kind === 'custom' && (
          <>
            <SettingRow icon="globe" title="网页" detail={bot.webAllowed ? '仅限以下网站' : undefined}>
              <Switch checked={bot.webAllowed} label="允许访问网页" onChange={(webAllowed) => change({ webAllowed })} />
            </SettingRow>
            {bot.webAllowed && <SiteRows sites={bot.sites} onAdd={(addSite) => change({ addSite })} onRemove={(removeSiteId) => change({ removeSiteId })} onNotify={actions.onNotify} />}
            <SettingRow icon="folder-open" title="输出文件夹"><Button variant="quiet" onClick={() => actions.onOpenOutput(companionId)}>打开</Button></SettingRow>
          </>
        )}
      </div>
    </>
  )
}

/** 是否已经加入以“我的 Bot”为准。删掉最后一个主题后也要能删掉 Bot。 */
export function BotSettingsCard({ bot, joined, startsAtLogin, firstNews, actions }: ScheduleCardProps & { bot: BotDetailView; joined: boolean }) {
  const [asking, setAsking] = useState(false)
  const [removing, run] = usePending()
  const pose = resolvePose(resolveTone(bot))
  return (
    <>
      {(bot.kind !== 'tidy' || bot.result) && <div className="bots-portrait" data-bird={bot.avatar}><Bird avatar={bot.avatar} pose={pose} scale={bot.avatar === 'crane' ? .92 : 1.24} /></div>}
      <ScheduleCard bot={bot} startsAtLogin={startsAtLogin} firstNews={firstNews} actions={actions} />
      {joined ? (
        <>
          <Memories bot={bot} actions={actions} />
          <Permissions bot={bot} actions={actions} />
          <Button variant="quiet" className="bots-remove" disabled={removing} aria-busy={removing || undefined} onClick={() => setAsking(true)}>删除 Bot</Button>
        </>
      ) : <Button variant="quiet" className="bots-remove" onClick={actions.onOpenOverview}>稍后设置</Button>}
      {joined && asking && (
        <SettingsSubdialog label="删除 Bot" width={420} top={270} className="small centered" onClose={() => setAsking(false)} footer={<>
          <Button data-autofocus onClick={() => setAsking(false)}>取消</Button>
          <Button variant="danger" onClick={(event) => {
            if (isRepeatedClick(event)) return
            setAsking(false)
            run(() => actions.onRemove(bot.companionId))
          }}>删除</Button>
        </>}>
          <h2>删除 Bot？</h2>
          <p style={{ overflowWrap: 'anywhere' }}>“{bot.name}”将停止运行，设置、记忆和运行记录也会一起删除。</p>
        </SettingsSubdialog>
      )}
    </>
  )
}
