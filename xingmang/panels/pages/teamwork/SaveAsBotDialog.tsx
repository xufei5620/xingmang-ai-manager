import { useRef, useState } from 'react'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderStack } from './ProviderMenu'
import { findProvider } from './task-state'
import type { BotDraft, BotFrequency, TeamworkProvider } from './types'

export interface SaveAsBotDialogProps {
  draft: BotDraft
  providers: ReadonlyArray<TeamworkProvider>
  onChange(change: Partial<Pick<BotDraft, 'name' | 'frequency' | 'notifyOnFinish'>>): void
  /** 时间一次挪半小时。算到几点、首次哪天运行，由传数据的那一层定。 */
  onShiftTime(minutes: number): void
  onShiftMascot(step: 1 | -1): void
  onMemoryChange(id: string, text: string): void
  onMemoryRemove(id: string): void
  onEnable(): void
  onClose(): void
}

const nameLimit = 12
const memoryLimit = 80
const frequencies: ReadonlyArray<{ id: BotFrequency; label: string }> = [
  { id: 'daily', label: '每天' },
  { id: 'workdays', label: '工作日' },
  { id: 'weekly', label: '每周一' },
  { id: 'monthly', label: '每月 1 日' },
]

function FrequencyPicker({ value, onChange }: { value: BotFrequency; onChange(value: BotFrequency): void }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button ref={anchor} type="button" className="teamwork-chip" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)}>
        {frequencies.find(({ id }) => id === value)?.label}<Icon name="chevron-down" size={15} />
      </button>
      {open && (
        <Popover compact anchor={anchor} width={190} label="运行时间" onClose={() => setOpen(false)}>
          <PopoverCard>
            {frequencies.map(({ id, label }) => (
              <button key={id} type="button" role="menuitemradio" aria-checked={id === value} className="xm-menu-row" onClick={() => { setOpen(false); onChange(id) }}>
                <span className="teamwork-fill">{label}</span>{id === value && <Icon name="check" size={16} className="xm-menu-check" />}
              </button>
            ))}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

function MemoryList({ draft, onMemoryChange, onMemoryRemove }: Pick<SaveAsBotDialogProps, 'draft' | 'onMemoryChange' | 'onMemoryRemove'>) {
  const [editing, setEditing] = useState<{ id: string; text: string }>()

  function save() {
    if (!editing) return
    const text = editing.text.trim()
    if (text) onMemoryChange(editing.id, text)
    setEditing(undefined)
  }

  return (
    <>
      <h3>记忆</h3>
      <div className="teamwork-card teamwork-memory">
        {draft.memory.map(({ id, text, secret }) => secret
          ? <div key={id} className="secret"><Icon name="lock" size={15} /><span className="teamwork-fill">{text}</span><small>运行时填写</small></div>
          : editing?.id === id
            ? (
              <form key={id} onSubmit={(event) => { event.preventDefault(); save() }}>
                <input autoFocus maxLength={memoryLimit} autoComplete="off" aria-label="编辑" value={editing.text} onChange={(event) => setEditing({ id, text: event.target.value })} />
                <Button type="submit" variant="quiet">保存</Button>
              </form>
            )
            : (
              <div key={id}>
                <span className="teamwork-fill">{text}</span>
                <IconButton icon="pencil" iconSize={15} label="编辑" onClick={() => setEditing({ id, text })} />
                <IconButton icon="x" iconSize={15} label="删除" onClick={() => onMemoryRemove(id)} />
              </div>
            ))}
      </div>
    </>
  )
}

/** 把刚做完的事换成一张工牌，以后按时间自己做。 */
export function SaveAsBotDialog(props: SaveAsBotDialogProps) {
  const { draft, providers, onChange, onClose } = props
  const { mascot } = draft
  return (
    <Dialog label="设为 Bot" width={940} topPercent={draft.memory.length > 0 ? 7.1111 : 19.5556} className="teamwork-bot" onClose={onClose}>
      <IconButton icon="x" iconSize={19} label="关闭" className="teamwork-dialog-close" onClick={onClose} />
      <div className="teamwork-bot-badge">
        <i /><i />
        <div>
          <div className="teamwork-bot-photo" style={{ background: mascot.background }}>
            <u />
            <img src={mascot.imageUrl} width={mascot.width} height={mascot.height} alt="" />
            <IconButton icon="chevron-left" iconSize={19} label="上一个形象" onClick={() => props.onShiftMascot(-1)} />
            <IconButton icon="chevron-right" iconSize={19} label="下一个形象" onClick={() => props.onShiftMascot(1)} />
          </div>
          <input aria-label="Bot 名称" maxLength={nameLimit} value={draft.name} onChange={(event) => onChange({ name: event.target.value })} />
          <p>{draft.description}</p>
        </div>
      </div>
      <div className="teamwork-bot-settings">
        <h2>设为 Bot</h2>
        <div className="teamwork-bot-scroll">
          <div className="teamwork-card teamwork-bot-rows">
            <div>
              <span className="teamwork-fill">运行时间</span>
              <FrequencyPicker value={draft.frequency} onChange={(frequency) => onChange({ frequency })} />
              <span className="teamwork-stepper">
                <button type="button" title="提前 30 分钟" aria-label="提前 30 分钟" onClick={() => props.onShiftTime(-30)}><Icon name="minus" size={16} /></button>
                <b>{draft.timeLabel}</b>
                <button type="button" title="推后 30 分钟" aria-label="推后 30 分钟" onClick={() => props.onShiftTime(30)}><Icon name="plus" size={16} /></button>
              </span>
            </div>
            <div><span className="teamwork-fill">首次运行</span><small>{draft.firstRunLabel}</small></div>
            <div><span className="teamwork-fill">执行的 AI</span><ProviderStack providers={draft.providerIds.flatMap((id) => findProvider(providers, id) ?? [])} /></div>
            <div><span className="teamwork-fill">可读取的文件夹</span><small>{draft.folderLabel}</small></div>
            <div><span className="teamwork-fill">完成后桌面通知</span><Switch checked={draft.notifyOnFinish} label="完成后桌面通知" onChange={(notifyOnFinish) => onChange({ notifyOnFinish })} /></div>
          </div>
          {draft.memory.length > 0 && <MemoryList draft={draft} onMemoryChange={props.onMemoryChange} onMemoryRemove={props.onMemoryRemove} />}
          <p>结果经您确认后存入文件夹。</p>
        </div>
        <footer><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={draft.name.trim() === ''} onClick={props.onEnable}>启用</Button></footer>
      </div>
    </Dialog>
  )
}
