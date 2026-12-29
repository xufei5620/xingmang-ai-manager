import { useRef, useState, type ReactNode } from 'react'
import type { InvoiceOverview, InvoiceProfile, InvoiceProfileDetailField } from '../../../../core/invoice-contract'
import { classNames } from '../../../ui/class-names'
import { Button, IconButton } from '../../../ui/controls'
import { Dialog } from '../../../ui/Dialog'
import { Icon, type IconName } from '../../../ui/Icon'
import { Popover, PopoverCard } from '../../../ui/Popover'
import { ScrollArea } from '../../../ui/ScrollArea'
import { useUnsavedText } from '../../shared/unsaved-text'
import { describeRecentDay, toLocalDay, type Day } from '../records/calendar'
import { formatFen } from '../records/money'
import { Working } from '../records/RecordParts'
import { maximumInvoiceOrders, checkInvoiceDraft, findProfile, toggleOrders, type InvoiceDraft } from './invoice-draft'
import { describeInvoiceOrder, groupOrdersByMonth, isValidEmail, profileFieldLabels, sumOrders, type InvoiceOrderMonth } from './invoice-view'
import { InvoiceTypeChoice } from './InvoiceTypeChoice'
import { applyPastedText, canSaveProfile, findTaxIdProblem, normalizeTaxId, type InvoiceProfileDraft } from './profile-draft'
import '../records/records.css'
import './invoices.css'

interface InvoiceDialogProps {
  label: string
  width: number
  topPercent: number
  className?: string
  onClose(): void
  /** 内容再长，这一行也一直看得到。 */
  footer: ReactNode
  children: ReactNode
}

function InvoiceDialog({ label, width, topPercent, className, onClose, footer, children }: InvoiceDialogProps) {
  return (
    <Dialog label={label} width={width} topPercent={topPercent} className={classNames('invoice-dialog', className)} onClose={onClose}>
      <button type="button" className="invoice-close" title="关闭 Esc" aria-label="关闭" onClick={onClose}><Icon name="x" size={19} /></button>
      <div className="invoice-scroll">{children}</div>
      {footer}
    </Dialog>
  )
}

function DialogError({ message }: { message: string | null }) {
  return message ? <div className="invoice-error" role="alert"><Icon name="triangle-alert" size={16} />{message}</div> : null
}

function ProfileMark({ profile, size = 17 }: { profile: Pick<InvoiceProfile, 'kind'>; size?: number }) {
  return <span className="invoice-mark"><Icon name={profile.kind === 'business' ? 'building-2' : 'user'} size={size} /></span>
}

function CheckMark({ state }: { state: 'all' | 'some' | 'none' }) {
  return <i className={classNames('invoice-check', state)}>{state !== 'none' && <Icon name={state === 'all' ? 'check' : 'minus'} size={14} />}</i>
}

const monthRowHeight = 53
const orderRowHeight = 42
const mostListHeight = 240

function OrderPicker({ months, draft, today, locked, onChange }: { months: ReadonlyArray<InvoiceOrderMonth>; draft: InvoiceDraft; today: Day; locked: boolean; onChange(draft: InvoiceDraft): void }) {
  const openOrders = months.find(({ key }) => key === draft.openMonth)?.orders.length ?? 0
  const height = Math.min(mostListHeight, months.length * monthRowHeight - 1 + openOrders * orderRowHeight)
  return (
    <div className="rec-card invoice-orders" style={{ height }}>
      <ScrollArea>
        {months.map(({ key, label, orders }) => {
          const refs = orders.map(({ orderRef }) => orderRef)
          const chosen = refs.filter((ref) => draft.selectedRefs.includes(ref)).length
          const open = draft.openMonth === key
          const state = chosen === refs.length ? 'all' : chosen > 0 ? 'some' : 'none'
          return (
            <div key={key} className="invoice-month">
              <div>
                <button type="button" role="checkbox" aria-checked={state === 'all' ? true : state === 'some' ? 'mixed' : false} disabled={locked} onClick={() => onChange(toggleOrders(draft, refs))}>
                  <CheckMark state={state} /><b>{label}</b><span>{orders.length} 笔</span><span className="xm-spacer" /><b>{formatFen(sumOrders(orders))}</b>
                </button>
                <IconButton icon={open ? 'chevron-up' : 'chevron-down'} iconSize={17} label={`${open ? '收起' : '展开'} ${label}订单`} title={open ? '收起' : '展开'} aria-expanded={open} onClick={() => onChange({ ...draft, openMonth: open ? null : key })} />
              </div>
              {open && orders.map((order) => {
                const checked = draft.selectedRefs.includes(order.orderRef)
                return (
                  <button key={order.orderRef} type="button" className="invoice-order" role="checkbox" aria-checked={checked} disabled={locked} onClick={() => onChange(toggleOrders(draft, [order.orderRef]))}>
                    <CheckMark state={checked ? 'all' : 'none'} />
                    <span>{describeRecentDay(toLocalDay(order.occurredAt), today)}</span>
                    <span className="xm-spacer">{describeInvoiceOrder(order)}</span>
                    {formatFen(order.amountMinor)}
                  </button>
                )
              })}
            </div>
          )
        })}
      </ScrollArea>
    </div>
  )
}

function ProfilePicker({ profiles, value, locked, onChoose, onAdd }: { profiles: ReadonlyArray<InvoiceProfile>; value: InvoiceProfile | null; locked: boolean; onChoose(profile: InvoiceProfile): void; onAdd(): void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const close = () => setOpen(false)
  return (
    <>
      <button ref={button} type="button" className="rec-chip invoice-picker" disabled={locked} aria-haspopup="menu" aria-expanded={open} aria-label={`发票抬头，${value?.title ?? '选择抬头'}`} onClick={() => setOpen(true)}>
        <span>{value?.title ?? '选择抬头'}</span><Icon name="chevron-down" size={15} />
      </button>
      {open && (
        <Popover compact anchor={button} width={340} label="发票抬头" onClose={close}>
          <PopoverCard className="invoice-profile-menu">
            {profiles.map((profile) => (
              <button key={profile.id} type="button" className="xm-choice" role="menuitemradio" aria-checked={profile.id === value?.id} onClick={() => { close(); onChoose(profile) }}>
                <ProfileMark profile={profile} />
                <span className="xm-spacer"><b>{profile.title}</b>{profile.taxId && <small>{profile.taxId}</small>}</span>
                {profile.id === value?.id && <span className="xm-choice-check"><Icon name="check" size={17} /></span>}
              </button>
            ))}
            <button type="button" className="xm-choice" onClick={() => { close(); onAdd() }}><span className="invoice-mark"><Icon name="plus" size={17} /></span><span className="xm-spacer">新增抬头</span></button>
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

export interface InvoiceRequestDialogProps {
  draft: InvoiceDraft
  overview: InvoiceOverview
  today: Day
  submitting: boolean
  /** 上一次没提交成的原因，写在提交按钮上面；填的内容都留着。 */
  error: string | null
  /** 等太久没回音，不知道成没成。先让客户去看记录，不在这里给“重新提交”，免得同一笔开两张。 */
  outcomeUnknown: boolean
  onChange(draft: InvoiceDraft): void
  /** 专用发票要补资料时由外面换成抬头弹窗，补完再回来。 */
  onChooseSpecial(): void
  onChooseProfile(profile: InvoiceProfile): void
  onAddProfile(): void
  onSubmit(): void
  onShowRequests(): void
  onClose(): void
}

const requestTitles = { new: '开发票', resubmit: '修改申请', reissue: '申请重开' } as const

export function InvoiceRequestDialog({ draft, overview, today, submitting, error, outcomeUnknown, onChange, onChooseSpecial, onChooseProfile, onAddProfile, onSubmit, onShowRequests, onClose }: InvoiceRequestDialogProps) {
  const profile = findProfile(overview.profiles, draft.profileId)
  const check = checkInvoiceDraft(draft, overview)
  const { types } = overview.capabilities
  const { kind } = draft.purpose
  const title = requestTitles[kind]
  return (
    <InvoiceDialog
      label={title} width={620} topPercent={104 / 9} className="request" onClose={onClose}
      footer={(
        <>
          <DialogError message={outcomeUnknown ? '未收到结果，请先查看开票记录' : error} />
          <div className="invoice-submit">
            <span><small>开票金额</small><b>{formatFen(check.totalMinor)}</b>{check.shortByMinor > 0 && <small className="short">还差 {formatFen(check.shortByMinor)} 可开票</small>}{check.tooManyOrders && <small className="short">单次最多 {maximumInvoiceOrders} 笔订单</small>}</span>
            <Button disabled={submitting} onClick={onClose}>取消</Button>
            {outcomeUnknown
              ? <Button variant="primary" onClick={onShowRequests}>查看开票记录</Button>
              : <Button variant="primary" disabled={!check.canSubmit || submitting} onClick={onSubmit}>{submitting ? <Working label="正在提交" /> : '提交申请'}</Button>}
          </div>
        </>
      )}
    >
      <h2>{title}</h2>
      {kind === 'resubmit' && draft.reason && <div className="invoice-note danger"><Icon name="triangle-alert" size={17} /><span>{draft.reason}</span></div>}
      {kind === 'reissue' && <div className="invoice-note"><Icon name="info" size={17} /><span>{draft.replacesSpecial ? '开具后，原发票将红冲；已抵扣的，需在电子税务局确认' : '开具后，原发票将红冲'}</span></div>}
      <h3>订单</h3>
      <OrderPicker months={groupOrdersByMonth(draft.orders, today)} draft={draft} today={today} locked={kind !== 'new' || submitting} onChange={onChange} />
      <div className="rec-card invoice-form">
        <div><span>发票抬头</span><ProfilePicker profiles={overview.profiles} value={profile} locked={submitting} onChoose={onChooseProfile} onAdd={onAddProfile} /></div>
        {profile?.kind === 'business' && <div><span>税号</span><span className="value">{profile.taxId}</span></div>}
        {types.length > 1 && (
          <div>
            <span>发票类型</span>
            <InvoiceTypeChoice types={types} value={draft.type} businessProfile={profile?.kind === 'business'} onChange={(type) => type === 'special' ? onChooseSpecial() : onChange({ ...draft, type })} />
          </div>
        )}
        <div>
          <span>接收邮箱{check.updatesProfileEmail && <small>提交后，此抬头的邮箱会一起更改</small>}</span>
          <input className={classNames(!check.emailValid && 'invalid')} aria-label="接收邮箱" aria-invalid={!check.emailValid} autoComplete="off" value={draft.email} disabled={submitting} onChange={(event) => onChange({ ...draft, email: event.target.value.trim() })} />
        </div>
      </div>
    </InvoiceDialog>
  )
}

export interface InvoiceProfilesDialogProps {
  overview: InvoiceOverview
  onMakeDefault(profile: InvoiceProfile): void
  onEdit(profile: InvoiceProfile): void
  onAdd(): void
  onClose(): void
}

export function InvoiceProfilesDialog({ overview, onMakeDefault, onEdit, onAdd, onClose }: InvoiceProfilesDialogProps) {
  return (
    <InvoiceDialog
      label="发票抬头" width={520} topPercent={150 / 9} onClose={onClose}
      footer={(
        <div className="invoice-footer">
          <Button onClick={onAdd}><Icon name="plus" size={16} />新增抬头</Button>
          <span className="xm-spacer" />
          <Button variant="primary" onClick={onClose}>完成</Button>
        </div>
      )}
    >
      <h2>发票抬头</h2>
      {overview.profiles.length > 0 && (
        <div className="rec-card invoice-profiles">
          {overview.profiles.map((profile) => (
            <div key={profile.id}>
              <ProfileMark profile={profile} size={18} />
              <span className="xm-spacer"><b>{profile.title}</b><small>{profile.taxId || '个人'}</small></span>
              {overview.defaults.profileId === profile.id ? <span className="invoice-default">默认</span> : <Button variant="quiet" onClick={() => onMakeDefault(profile)}>设为默认</Button>}
              <IconButton icon="pencil" iconSize={16} label={`编辑 ${profile.title}`} title="编辑" onClick={() => onEdit(profile)} />
            </div>
          ))}
        </div>
      )}
    </InvoiceDialog>
  )
}

interface ProfileFieldProps {
  icon: IconName
  label: string
  value: string
  invalid?: boolean
  confirmed?: boolean
  focused?: boolean
  maxLength?: number
  onChange(value: string): void
  onLeave?(): void
}

function ProfileField({ icon, label, value, invalid, confirmed, focused, maxLength, onChange, onLeave }: ProfileFieldProps) {
  return (
    <label className={classNames('invoice-field', invalid && 'invalid')}>
      <Icon name={icon} size={17} />
      <input data-autofocus={focused || undefined} aria-label={label} aria-invalid={invalid} placeholder={label} autoComplete="off" spellCheck={false} maxLength={maxLength} value={value} onChange={(event) => onChange(event.target.value)} onBlur={onLeave} />
      {confirmed && <Icon name="check" size={17} className="confirmed" />}
    </label>
  )
}

const detailFields = Object.keys(profileFieldLabels) as ReadonlyArray<InvoiceProfileDetailField>
const detailIcons: Readonly<Record<InvoiceProfileDetailField, IconName>> = { address: 'map-pin', phone: 'phone', bankName: 'landmark', bankAccount: 'credit-card' }

export interface InvoiceProfileDialogProps {
  draft: InvoiceProfileDraft
  canRemove: boolean
  saving: boolean
  error: string | null
  onChange(draft: InvoiceProfileDraft): void
  onSave(): void
  onRemove(): void
  onCancel(): void
}

export function InvoiceProfileDialog({ draft, canRemove, saving, error, onChange, onSave, onRemove, onCancel }: InvoiceProfileDialogProps) {
  const completing = draft.requiredFields.length > 0
  const business = draft.kind === 'business'
  const problem = findTaxIdProblem(draft.taxId)
  const showProblem = draft.taxIdChecked && problem !== null
  const firstMissing = draft.requiredFields.find((field) => draft[field] === '')
  return (
    <InvoiceDialog
      label="发票抬头" width={520} topPercent={150 / 9} onClose={onCancel}
      footer={(
        <>
          <DialogError message={error} />
          <div className="invoice-footer">
            {canRemove && draft.id !== null && !completing && <Button variant="quiet" className="danger" disabled={saving} onClick={onRemove}>删除</Button>}
            <span className="xm-spacer" />
            <Button onClick={onCancel}>取消</Button>
            <Button variant="primary" disabled={!canSaveProfile(draft) || saving} onClick={onSave}>{saving ? <Working label="正在保存" /> : '保存'}</Button>
          </div>
        </>
      )}
    >
      <div className="invoice-title">
        <h2>{completing ? '补充开票信息' : draft.id === null ? '新增抬头' : '编辑抬头'}</h2>
        {!completing && (
          <span className="xm-segmented" role="radiogroup" aria-label="抬头类型">
            {(['business', 'personal'] as const).map((kind) => <button key={kind} type="button" role="radio" aria-checked={draft.kind === kind} onClick={() => onChange({ ...draft, kind })}>{kind === 'business' ? '企业' : '个人'}</button>)}
          </span>
        )}
      </div>
      {completing && <p>专用发票需填写{draft.requiredFields.map((field) => profileFieldLabels[field]).join('、')}</p>}
      {business && (
        <>
          <textarea
            data-autofocus={(!completing && draft.id === null) || undefined}
            className={classNames(draft.recognizedCount > 0 && 'recognized')}
            aria-label="粘贴开票信息"
            placeholder="粘贴整段开票信息，自动填写"
            value={draft.pasted}
            onChange={(event) => onChange(applyPastedText(draft, event.target.value))}
          />
          {draft.recognizedCount > 0 && <div className="invoice-recognized" role="status"><Icon name="check" size={15} />已识别 {draft.recognizedCount} 项</div>}
        </>
      )}
      <div className="invoice-fields">
        <ProfileField icon={business ? 'building-2' : 'user'} label={business ? '企业名称' : '姓名'} value={draft.title} focused={!completing && draft.id !== null} onChange={(title) => onChange({ ...draft, title })} />
        {business && (
          <>
            <ProfileField icon="hash" label="税号" maxLength={20} value={draft.taxId} invalid={showProblem} confirmed={draft.taxId !== '' && problem === null} onChange={(taxId) => onChange({ ...draft, taxId: normalizeTaxId(taxId) })} onLeave={() => !draft.taxIdChecked && onChange({ ...draft, taxIdChecked: true })} />
            {showProblem && <div className="invoice-problem" role="alert">{problem}</div>}
            {draft.showDetails
              ? detailFields.map((field) => <ProfileField key={field} icon={detailIcons[field]} label={profileFieldLabels[field]} value={draft[field]} focused={field === firstMissing} onChange={(value) => onChange({ ...draft, [field]: value })} />)
              : <Button variant="quiet" onClick={() => onChange({ ...draft, showDetails: true })}><Icon name="plus" size={15} />地址、电话和开户行</Button>}
          </>
        )}
        {draft.asksEmail && <ProfileField icon="mail" label="接收邮箱" value={draft.email} onChange={(email) => onChange({ ...draft, email })} />}
      </div>
    </InvoiceDialog>
  )
}

export function InvoiceEmailDialog({ email, onSave, onClose }: { email: string; onSave(email: string): void; onClose(): void }) {
  const [opened] = useState(email)
  const [value, setValue] = useState(opened)
  useUnsavedText('接收邮箱', value !== opened)
  const [rejected, setRejected] = useState(false)
  function save() {
    if (isValidEmail(value.trim())) onSave(value.trim())
    else setRejected(true)
  }
  return (
    <InvoiceDialog
      label="接收邮箱" width={440} topPercent={210 / 9} className="email" onClose={onClose}
      footer={(
        <div className="invoice-footer"><Button onClick={onClose}>取消</Button><Button variant="primary" onClick={save}>保存</Button></div>
      )}
    >
      <h2>接收邮箱</h2>
      <label className={classNames('invoice-field', rejected && 'invalid')}>
        <Icon name="mail" size={18} />
        <input data-autofocus aria-label="接收邮箱" aria-invalid={rejected} autoComplete="off" value={value} onChange={(event) => { setValue(event.target.value); setRejected(false) }} onKeyDown={(event) => event.key === 'Enter' && !event.nativeEvent.isComposing && save()} />
      </label>
      {rejected && <div className="invoice-problem" role="alert">请输入正确的邮箱</div>}
    </InvoiceDialog>
  )
}
