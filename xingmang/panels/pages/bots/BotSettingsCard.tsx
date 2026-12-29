import type { CompanionDetail } from '../../../core/companion-contract'
import { useState, type FormEvent } from 'react'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { isImeComposing } from '../../ui/ime'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useLeaveGuard, useUnsavedText } from '../shared/unsaved-text'
import { ActionButton, isRepeatedClick, usePending } from './ActionButton'
import { AiMenu, Bird, FrequencyMenu, SettingRow, SiteRows, TimeStepper } from './BotParts'
import { limits, resolvePose, resolveTone } from './bot-state'
import type { BotDetailView, BotsActions, SettingsChange } from './types'

interface MemoryEditorProps {
  initial: string
  pending: boolean
  onSave(text: string): void
  onCancel(): void
}

function MemoryEditor({ initial, pending, onSave, onCancel }: MemoryEditorProps) {
  const [text, setText] = useState(initial)
  const leave = useLeaveGuard()
  useUnsavedText('Bot 的记忆', text.trim() !== '' && text.trim() !== initial, pending)
  function submit(event: FormEvent) {
    event.preventDefault()
    if (pending) return
    if (text.trim() === '' || text.trim() === initial) onCancel()
    else onSave(text.trim())
  }
  return (
    <form className="bots-memory-editor" onSubmit={submit} onKeyDown={(event) => { if (!pending && event.key === 'Escape' && !isImeComposing(event.nativeEvent)) leave(onCancel) }}>
      <input autoFocus readOnly={pending} autoComplete="off" maxLength={limits.maxMemoryLength} aria-label={initial ? '编辑记忆' : '添加记忆'} placeholder="例如：标题保持简短" value={text} onChange={(event) => setText(event.target.value)} />
      <Button type="submit" variant="quiet" disabled={pending}>保存</Button>
    </form>
  )
}

function Memories({ bot, actions }: { bot: BotDetailView; actions: BotsActions }) {
  /** 正在改哪一条；'new' 是新加的那条。 */
  const [editing, setEditing] = useState<string | null>(null)
  // 保存成功会关掉编辑框，等结果时不能换到另一条记忆或继续改动已提交的文字。
  const [pending, run] = usePending()
  const leave = useLeaveGuard()
  const { memories, companionId, memoryRetries = [] } = bot
  const full = memories.length >= limits.maxMemories
  function save(text: string, memoryId?: string) {
    run(async () => {
      if (await actions.onSaveMemory(companionId, text, memoryId) !== false) setEditing(null)
    })
  }
  return (
    <>
      <div className="bots-side-heading">
        <h3>记忆</h3>
        <Button variant="quiet" disabled={full || pending} title={full ? `最多 ${limits.maxMemories} 条，请先删除不用的` : undefined} onClick={() => { if (editing !== 'new') leave(() => setEditing('new')) }}><Icon name="plus" size={15} />添加记忆</Button>
      </div>
      <div className="bots-card bots-memories">
        {memories.map(({ memoryId, text }) => editing === memoryId
          ? <MemoryEditor key={memoryId} initial={text} pending={pending} onSave={(next) => save(next, memoryId)} onCancel={() => setEditing(null)} />
          : (
            <div key={memoryId}>
              <span>{text}</span>
              <IconButton icon="pencil" iconSize={15} label="编辑" disabled={pending} onClick={() => leave(() => setEditing(memoryId))} />
              <IconButton icon="x" iconSize={15} label="删除" onClick={(event) => { if (!isRepeatedClick(event)) void actions.onRemoveMemory(companionId, memoryId) }} />
            </div>
          ))}
        {editing === 'new' && <MemoryEditor initial="" pending={pending} onSave={(text) => save(text)} onCancel={() => setEditing(null)} />}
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
  onChange(change: SettingsChange): void
  onStartAtLoginChange(enabled: boolean): void
}

export function ScheduleCard({ bot, startsAtLogin, onChange, onStartAtLoginChange }: ScheduleCardProps) {
  /** 已经开着的不占地方；在这里打开的留在原处，点错了能马上关。 */
  const [offered] = useState(!startsAtLogin)
  return (
    <div className="bots-card bots-schedule">
      <div><FrequencyMenu plain schedule={bot.schedule} onChange={(schedule) => onChange({ schedule })} /><span className="xm-spacer" /><TimeStepper time={bot.schedule.time} onChange={(time) => onChange({ schedule: { ...bot.schedule, time } })} /></div>
      <div><span className="bots-grow">使用的 AI</span><AiMenu ai={bot.ai} options={bot.aiOptions} onChange={(ai) => onChange({ ai })} /></div>
      {(offered || !startsAtLogin) && (
        <div className="bots-startup">
          <span className="bots-grow">开机自动启动{!startsAtLogin && <small>重启电脑后，需打开星芒 AI 才会运行</small>}</span>
          <Switch checked={startsAtLogin} label="开机自动启动" onChange={onStartAtLoginChange} />
        </div>
      )}
    </div>
  )
}

/** 每个 Bot 右边那一栏：样子、时间、记住的、能碰的。 */
export function BotSettingsCard({ bot, startsAtLogin, actions }: { bot: BotDetailView; startsAtLogin: boolean; actions: BotsActions }) {
  const [asking, setAsking] = useState(false)
  const [removing, run] = usePending()
  const pose = resolvePose(resolveTone(bot))
  const { companionId, folder, kind } = bot
  const change = (next: SettingsChange) => actions.onChangeSettings(companionId, next)
  return (
    <>
      <div className="bots-portrait" data-bird={bot.avatar}><Bird avatar={bot.avatar} pose={pose} scale={bot.avatar === 'crane' ? .92 : 1.24} /></div>
      <ScheduleCard bot={bot} startsAtLogin={startsAtLogin} onChange={change} onStartAtLoginChange={actions.onChangeStartAtLogin} />
      <Memories bot={bot} actions={actions} />
      <h3 className="bots-side-heading">权限</h3>
      <div className="bots-card bots-settings">
        {folder && (
          <SettingRow icon="folder" title={folder.displayName} detail={kind === 'tidy' ? '读取名称、大小和日期' : '只读，仅限已选文件'}>
            {kind === 'custom' && <Switch checked={folder.allowed} label={`允许访问${folder.displayName}`} onChange={(folderAllowed) => change({ folderAllowed })} />}
          </SettingRow>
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
      <Button variant="quiet" className="bots-remove" disabled={removing} aria-busy={removing || undefined} onClick={() => setAsking(true)}>删除 Bot</Button>
      {asking && (
        <SettingsSubdialog label="删除 Bot" width={420} top={270} className="small centered" onClose={() => setAsking(false)} footer={<>
          <Button data-autofocus onClick={() => setAsking(false)}>取消</Button>
          <Button variant="danger" onClick={(event) => {
            if (isRepeatedClick(event)) return
            setAsking(false)
            run(() => actions.onRemove(companionId))
          }}>删除</Button>
        </>}>
          <h2>删除 Bot？</h2>
          <p style={{ overflowWrap: 'anywhere' }}>“{bot.name}”将停止运行，设置、记忆和运行记录也会一起删除。</p>
        </SettingsSubdialog>
      )}
    </>
  )
}
