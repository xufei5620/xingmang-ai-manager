import type { CompanionAiFamily, CompanionAiOption, CompanionAvatar, CompanionSchedule, CompanionSite } from '../../../core/companion-contract'
import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'
import type { ToastMessage } from '../../ui/Toast'
import { ActionButton, usePending } from './ActionButton'
import type { ActionResult } from './types'
import { birdImages } from './bird-images'
import { changeFrequency, describeFrequency, formatTime, limits, normalizeSiteAddress, shiftTime, weekdayChoices, type BirdPose, type BotTone } from './bot-state'

interface BirdProps {
  avatar: CompanionAvatar
  pose: BirdPose
  scale?: number
}

export function Bird({ avatar, pose, scale = 1 }: BirdProps) {
  const { url, width, height } = birdImages[avatar][pose]
  return <img className={classNames('bots-bird', pose)} src={url} width={Math.round(width * scale)} height={Math.round(height * scale)} alt="" draggable={false} />
}

/** 列表里的小头像：不管哪只、什么姿势，都装进同一格。 */
export function BirdTile({ avatar, pose, size = 34 }: { avatar: CompanionAvatar; pose: BirdPose; size?: number }) {
  const { width, height } = birdImages[avatar][pose]
  return (
    <span className="bots-tile" data-bird={avatar} style={{ width: size, height: size, borderRadius: Math.round(size * .29) }}>
      <Bird avatar={avatar} pose={pose} scale={Math.min((size - 4) / width, (size - 4) / height)} />
    </span>
  )
}

export function TimeStepper({ time, onChange }: { time: string; onChange(time: string): void }) {
  return (
    <span className="bots-stepper">
      <button type="button" title="提前 30 分钟" aria-label="提前 30 分钟" onClick={() => onChange(shiftTime(time, -30))}><Icon name="minus" size={16} /></button>
      <b>{formatTime(time)}</b>
      <button type="button" title="推后 30 分钟" aria-label="推后 30 分钟" onClick={() => onChange(shiftTime(time, 30))}><Icon name="plus" size={16} /></button>
    </span>
  )
}

const frequencies: ReadonlyArray<CompanionSchedule['frequency']> = ['daily', 'workdays', 'weekly', 'monthly']

interface FrequencyMenuProps {
  schedule: CompanionSchedule
  /** 工牌上是带日历图标的按钮，右边的卡片里就是一行字。 */
  plain?: boolean
  onChange(schedule: CompanionSchedule): void
}

export function FrequencyMenu({ schedule, plain, onChange }: FrequencyMenuProps) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const label = describeFrequency(schedule)
  return (
    <>
      <button ref={anchor} type="button" className={plain ? 'bots-plain-choice' : 'bots-chip'} aria-haspopup="menu" aria-expanded={open} title="运行频率" onClick={() => setOpen(true)}>
        {!plain && <Icon name="calendar-days" size={16} />}
        {label}
        {!plain && <Icon name="chevron-down" size={15} />}
      </button>
      {open && (
        <Popover anchor={anchor} width={232} label="运行频率" compact onClose={() => setOpen(false)}>
          <PopoverCard>
            <div className="bots-menu-title">运行频率</div>
            {frequencies.map((frequency) => {
              const selected = frequency === schedule.frequency
              const more = frequency === 'weekly' || frequency === 'monthly'
              return (
                <button
                  key={frequency}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className="xm-menu-row"
                  onClick={() => {
                    onChange(changeFrequency(schedule, frequency))
                    if (!more) setOpen(false)
                  }}
                >
                  <span className="bots-menu-label">{describeFrequency(changeFrequency(schedule, frequency))}</span>
                  {selected && <Icon name="check" size={16} className="xm-menu-check" />}
                </button>
              )
            })}
            {schedule.frequency === 'weekly' && (
              <div className="bots-weekdays" role="radiogroup" aria-label="星期几">
                {weekdayChoices.map(({ name, weekday }) => (
                  <button key={weekday} type="button" role="radio" aria-checked={weekday === schedule.weekday} aria-label={`周${name}`} onClick={() => onChange({ ...schedule, weekday })}>{name}</button>
                ))}
              </div>
            )}
            {schedule.frequency === 'monthly' && (
              <div className="bots-month-day">
                <span>每月</span>
                <span className="bots-stepper">
                  <button type="button" title="早一天" aria-label="早一天" disabled={schedule.day <= 1} onClick={() => onChange({ ...schedule, day: schedule.day - 1 })}><Icon name="minus" size={16} /></button>
                  <b>{schedule.day} 日</b>
                  <button type="button" title="晚一天" aria-label="晚一天" disabled={schedule.day >= 31} onClick={() => onChange({ ...schedule, day: schedule.day + 1 })}><Icon name="plus" size={16} /></button>
                </span>
              </div>
            )}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

const familyLogos: Readonly<Record<CompanionAiFamily, ProviderLogoName>> = { deepseek: 'deepseek', gpt: 'openai', claude: 'claude', grok: 'grok', gemini: 'gemini' }

export function AiLogo({ family, size }: { family: CompanionAiFamily; size: number }) {
  return <ProviderLogo name={familyLogos[family]} size={size} />
}

interface AiMenuProps {
  ai: CompanionAiFamily
  options: ReadonlyArray<CompanionAiOption>
  /** 出错提示里的按钮写“更换 AI”，不显示现在用的是哪个。 */
  buttonLabel?: string
  onChange(ai: CompanionAiFamily): void
}

export function AiMenu({ ai, options, buttonLabel, onChange }: AiMenuProps) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const current = options.find(({ family }) => family === ai)
  return (
    <>
      {buttonLabel !== undefined
        ? <button ref={anchor} type="button" className="xm-button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)}>{buttonLabel}</button>
        : (
          <button ref={anchor} type="button" className="bots-chip" aria-haspopup="menu" aria-expanded={open} aria-label={`使用的 AI：${current?.displayName ?? '未选择'}`} onClick={() => setOpen(true)}>
            {current && <AiLogo family={ai} size={17} />}
            {current?.displayName ?? '未选择'}
            <Icon name="chevron-down" size={15} />
          </button>
        )}
      {open && (
        <Popover anchor={anchor} width={348} label="使用的 AI" compact onClose={() => setOpen(false)}>
          <PopoverCard>
            <div className="bots-menu-title">使用的 AI</div>
            {options.map((option) => (
              <button
                key={option.family}
                type="button"
                role="menuitemradio"
                aria-checked={option.family === ai}
                className="xm-choice"
                disabled={!option.available}
                onClick={() => {
                  onChange(option.family)
                  setOpen(false)
                }}
              >
                <AiLogo family={option.family} size={20} />
                <span className="bots-grow">
                  <b>{option.displayName}</b>
                  {option.unavailableReason && <small>{option.unavailableReason}</small>}
                </span>
                {option.family === ai && <Icon name="check" size={16} className="xm-menu-check" />}
              </button>
            ))}
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

/** 权限、来源、文件夹这几处共用的一行：图标、名字、右边的按钮。 */
export function SettingRow({ icon, title, detail, warning, children }: { icon: IconName; title: string; detail?: string; warning?: boolean; children?: ReactNode }) {
  return (
    <div className={classNames('bots-setting', warning && 'warning')}>
      <span className="bots-setting-icon"><Icon name={icon} size={18} /></span>
      <div className="bots-grow">
        <b title={title}>{title}</b>
        {detail && <small title={detail}>{detail}</small>}
      </div>
      {children}
    </div>
  )
}

interface SiteRowsProps {
  sites: ReadonlyArray<CompanionSite>
  onAdd(address: string): ActionResult
  onRemove(siteId: string): ActionResult
  onNotify(message: ToastMessage): void
}

/** 能读的网站只有客户自己加的这些。 */
export function SiteRows({ sites, onAdd, onRemove, onNotify }: SiteRowsProps) {
  const [address, setAddress] = useState('')
  const [pending, run] = usePending()
  const input = useRef<HTMLInputElement>(null)
  function submit(event: FormEvent) {
    event.preventDefault()
    const normalized = normalizeSiteAddress(address)
    if (normalized === null || sites.length >= limits.maxSites) {
      input.current?.focus()
      onNotify({ text: normalized !== null ? `最多添加 ${limits.maxSites} 个网站` : address.trim() ? '请输入有效的网址' : '请输入网址' })
      return
    }
    // 没加上的留在框里，改一改再试。
    run(async () => { if (await onAdd(normalized) !== false) setAddress('') })
  }
  return (
    <>
      {sites.map(({ siteId, name, address: value }) => (
        <SettingRow key={siteId} icon="globe" title={name} detail={value}>
          <ActionButton variant="quiet" aria-label={`移除 ${name}`} onAction={() => onRemove(siteId)}>移除</ActionButton>
        </SettingRow>
      ))}
      <form className="bots-setting" onSubmit={submit}>
        <span className="bots-setting-icon"><Icon name="plus" size={18} /></span>
        <input ref={input} className="bots-grow" autoComplete="off" spellCheck={false} aria-label="添加网站" placeholder="输入网址" value={address} onChange={(event) => setAddress(event.target.value)} />
        <Button type="submit" disabled={pending}>添加</Button>
      </form>
    </>
  )
}

interface NoticeProps {
  tone: 'plain' | 'soft' | 'failed' | 'good'
  icon: IconName
  title: string
  detail?: string | null
  children?: ReactNode
}

export function Notice({ tone, icon, title, detail, children }: NoticeProps) {
  return (
    <div className={classNames('bots-notice', tone)} role="status">
      <div>
        <Icon name={icon} size={21} />
        <div className="bots-grow">
          <b>{title}</b>
          {detail && <span>{detail}</span>}
        </div>
      </div>
      {children && <div className="bots-notice-actions">{children}</div>}
    </div>
  )
}

/** 还在做的时候占着地方的灰条。 */
export function Skeleton({ lines }: { lines: number }) {
  return <div className="bots-skeleton" aria-hidden="true">{Array.from({ length: lines }, (_, index) => <i key={index} />)}</div>
}
