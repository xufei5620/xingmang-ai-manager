import { useState } from 'react'
import { ArrowRight, Check, ChevronDown, Download, RefreshCw, RotateCcw, Sparkles, Square } from 'lucide-react'
import { roles, safeProductText, versionLimit, type Product, type Role } from '../../../../electron/product-project'
import { Button, ChoiceMenu, Dialog, Input, Switch, Textarea } from '../../ui'
import { inspectModel } from '../chat/api'
import { imageQualityNames, imageSizeChoices, imageSizeLabel } from '../chat/ImageOptions'
import { approved, changeFacts, changeShot, checklist, frames, imageOptions, lastVersion, review, titles, type EditChoice } from './model'
import type { ProductProps, useProductActions } from './useProductActions'

export type Panel = 'facts' | 'shoot' | 'review'
type Studio = ReturnType<typeof useProductActions>
interface InspectorProps {
  studio: Studio
  chat: ProductProps['chat']
  item: Product
  panel: Panel
  versionIndex: number
  onPanel: (panel: Panel) => void
  onVersion: (index: number) => void
  onRole: (role: Role) => void
  onConfirm: (choice: EditChoice) => void
}

export function Preference({ label, value, options, onChange, testId, disabled }: {
  label: string; value: string; options: { value: string; label: string; hint?: string }[]
  onChange: (value: string) => void; testId: string; disabled?: boolean
}) {
  return <ChoiceMenu label={label} align="start" anchor={<Button iconRight={ChevronDown} size="sm" aria-label={label}
    disabled={disabled} title={label} testId={testId}>{options.find(entry => entry.value === value)?.label || label}</Button>}
    sections={[{ label, value, options, onChange }]} />
}
const privateText = '请使用普通文字，勿填写路径、链接、密钥或图片数据。'

function ProductFacts({ item, studio }: InspectorProps) {
  const update = (key: 'name' | 'facts' | 'keep' | 'avoid' | 'style', value: string) => {
    if (!safeProductText(value)) { studio.tell(privateText); return }
    studio.tell('')
    void studio.store.update(changeFacts(item, { [key]: value }))
  }
  return <>
    {roles.some(role => lastVersion(item, role)) && <p className="product-warning">改名或换图后需重新生成。其他资料变动后，三张图都要重新核对。</p>}
    <Input label="商品名或货号" placeholder="填写当前款的名称或编号" value={item.name} maxLength={80} testId="product-name" onChange={e => update('name', e.target.value)} />
    <Textarea label="已核实的材质、颜色和规格" placeholder="只写已确认的事实，不确定的留空" rows={2} maxLength={600} value={item.facts} testId="product-facts" onChange={e => update('facts', e.target.value)} />
    <Input label="必须保留" placeholder="如商标位置、纹理、部件数量" maxLength={400} value={item.keep} testId="product-keep" onChange={e => update('keep', e.target.value)} />
    <Input label="不能新增" placeholder="如配件、印字、宣传语" maxLength={400} value={item.avoid} testId="product-avoid" onChange={e => update('avoid', e.target.value)} />
    <Input label="店铺风格（可选）" placeholder="如柔和侧光，低饱和背景" maxLength={400} value={item.style} testId="product-style" onChange={e => update('style', e.target.value)} />
    <Switch label="加查边缘和留白" checked={item.checkEdges} testId="product-edges" onChange={checkEdges => void studio.store.update(changeFacts(item, { checkEdges }))} />
    <p className="product-note">项目保存在本机当前账号下。仅生成时向所选模型发送原图和拍摄资料，请确认素材使用权。</p>
  </>
}

function ShootForm({ item, studio, chat }: InspectorProps) {
  const { choice, choices, store, tell } = studio
  const shot = item.shots[item.role]
  const last = lastVersion(item)
  const capability = choice ? inspectModel(choice.model) : null
  const options = imageOptions(item, choice?.model || '')
  const sizes = capability?.kind === 'image' ? imageSizeChoices(capability, options.size) : []
  return <>
    <div className="product-field">
      <span>构图</span>
      <Preference testId="product-frame" label="构图" value={String(shot.frame)}
        options={frames[item.role].map((label, i) => ({ label, value: String(i) }))}
        onChange={value => void store.update(changeShot(item, { frame: Number(value) }))} />
    </div>
    <Textarea label="拍摄要求" value={shot.brief} maxLength={800} rows={4} testId="product-brief" onChange={e => {
      if (!safeProductText(e.target.value)) { tell(privateText); return }
      tell('')
      void store.update(changeShot(item, { brief: e.target.value }))
    }} />
    {last?.status === 'returned' && last.revision === item.revision && <p className="product-warning">返工时将附上退回原因 · {last.reason}</p>}
    <div className="product-field">
      <span>参考图编辑模型</span>
      <div className="product-inline">
        <Preference testId="product-model" label="选择模型" value={choice?.model ?? ''} disabled={!choices.length}
          options={choices.map(c => ({ label: c.model, value: c.model, hint: c.group }))}
          onChange={value => studio.setSelection(choices.find(c => c.model === value) ?? null)} />
        <Button size="sm" variant="ghost" icon={RefreshCw} aria-label="刷新可用模型" title="刷新可用模型" testId="product-refresh"
          loading={chat.groupLoading} disabled={studio.offline} onClick={() => void chat.refreshModels()} />
      </div>
    </div>
    {choice && capability?.kind === 'image' ? <>
      <div className="product-inline">
        <Preference label="尺寸" value={options.size} testId="product-size" options={sizes.map(value => ({ label: imageSizeLabel(value), value }))}
          onChange={size => void store.update({ ...item, size })} />
        {!!capability.qualities.length && <Preference label="画质" value={options.quality} testId="product-quality"
          options={capability.qualities.map(value => ({ label: '画质 · ' + imageQualityNames[value], value }))}
          onChange={v => void store.update({ ...item, quality: capability.qualities.find(q => q === v) ?? options.quality })} />}
        {capability.resolutions.length > 1 && <Preference label="分辨率" value={options.imageResolution} testId="product-resolution"
          options={capability.resolutions.map(value => ({ label: value, value }))}
          onChange={v => void store.update({ ...item, imageResolution: capability.resolutions.find(r => r === v) ?? options.imageResolution })} />}
      </div>
      <p className="product-note">{choice.group} · 每次仅生成当前一张，按实际用量计费。携带原图可能增加费用。</p>
    </> : <p className="product-warning">{chat.groupLoading ? '正在读取模型…' : choices.length ? '原模型或分组已变化，请重新选择。' : '没有就绪的参考图编辑模型，请检查分组权限或刷新模型。'}</p>}
    {shot.versions.length >= versionLimit && <p className="product-warning">本任务已保留 {versionLimit} 版，请新建项目继续。</p>}
  </>
}

function ReviewForm({ item, studio, versionIndex, onVersion, onPanel }: InspectorProps) {
  const shot = item.shots[item.role]
  const version = shot.versions[versionIndex]
  const latest = versionIndex === shot.versions.length - 1
  const valid = version?.identity === item.identity && studio.sizes[item.reference] && studio.sizes[version.assetId]
  if (!version) return <p>请先生成这一张。</p>
  const fresh = version.revision === item.revision
  const passed = fresh && version.status === 'passed'
  const returned = fresh && version.status === 'returned'
  return <>
    <div className="product-field">
      <span>{latest ? '当前版本' : '历史版本 · 只读'}</span>
      <Preference label="选择版本" testId="product-version" value={String(versionIndex)}
        options={shot.versions.map((v, i) => ({ value: String(i), label: 'V' + (i + 1) + ' · ' + (v.identity !== item.identity ? '旧商品或原图' : v.revision !== item.revision ? '资料已变' : v.status === 'returned' ? '已退回' : v.status === 'passed' ? '已通过' : '待核对') }))}
        onChange={value => onVersion(Number(value))} />
    </div>
    {(!latest || !valid) && <p className="product-warning">{!latest ? '历史版本只能对照，不进入交付。' : !valid && version.identity !== item.identity ? '原图或商品已更换，旧图无法用于当前款。' : '请先恢复缺失的原图或重新生成当前图片。'}</p>}
    {valid && latest && !fresh && <p className="product-warning">资料已变更。已撤销原有验收，请对照新资料重新核对。</p>}
    {latest && valid && <>
      <div className="product-evidence">
        <strong>{item.name}</strong>
        {item.facts && <p>{item.facts}</p>}{item.keep && <p>保留 · {item.keep}</p>}{item.avoid && <p>禁止 · {item.avoid}</p>}
      </div>
      <div className="product-checks" aria-label="人工核对">
        {checklist.slice(0, item.checkEdges ? 4 : 3).map((text, index) => {
          const checks = fresh ? version.checks : 0
          const checked = Boolean(checks & (1 << index))
          return <button key={text} type="button" role="checkbox" aria-checked={checked} data-testid={'product-check-' + index}
            disabled={passed || returned} onClick={() => void studio.store.update(review(item, { checks: checks ^ (1 << index), status: 'pending' }))}>
            <span>{checked && <Check size={14} />}</span>{text}
          </button>
        })}
      </div>
      <p className="product-note">{passed ? '已人工核对通过，可在交付前重新检查。' : 'AI 可能改变商品细节，请放大对照原图。不确定时请退回。'}</p>
      {passed && <Button size="sm" variant="ghost" icon={RotateCcw} testId="product-reopen" onClick={() => void studio.store.update(review(item, { checks: 0, status: 'pending' }))}>撤销通过</Button>}
    </>}
    {version.reason && <p className="product-warning">退回原因 · {version.reason}</p>}
    {latest && <Button size="sm" variant="ghost" onClick={() => onPanel('shoot')} testId="product-adjust">修改要求或重新生成</Button>}
  </>
}

export function Inspector(props: InspectorProps) {
  const { studio, item, panel, onPanel, onRole, onVersion, onConfirm, versionIndex } = props
  const { work, store, choice, offline, sizes } = studio
  const shot = item.shots[item.role]
  const last = lastVersion(item)
  const [reason, setReason] = useState<string | null>(null)
  const attempt = shot.attempt?.revision === item.revision ? shot.attempt : null
  const returned = last?.revision === item.revision && last.status === 'returned'
  const approvedHere = approved(item, item.role, sizes)
  const complete = last?.revision === item.revision && last.checks === (item.checkEdges ? 15 : 7)
  const next = roles.find(role => !approved(item, role, sizes))
  const available = Boolean(item.name.trim() && sizes[item.reference])
  const canRun = available && choice && !offline && shot.brief.trim() && shot.versions.length < versionLimit && store.saving !== 'failed'
  const attemptText = attempt && {
    download: '已生成，下载失败。可重新下载，无需再次生成。',
    expired: '原下载已不可用。请先查作品库和用量，重新生成将再次计费。',
    submitted: '上次请求结果未确认。请先查看作品库和用量，不会自动重发。',
    stopped: '已停止等待。请核对作品库和用量后再操作。',
    failed: '本次未获得可用成图。已保留此前版本，请先核对作品库和用量。',
  }[attempt.phase]
  return <aside className="product-inspector">
    <nav aria-label="处理步骤" className="product-tabs">{(['facts', 'shoot', 'review'] as const).map(tab =>
      <button key={tab} type="button" aria-current={tab === panel ? 'step' : undefined} data-testid={'product-tab-' + tab}
        disabled={Boolean(work) || (tab === 'review' && !last)} onClick={() => onPanel(tab)}>
        {{ facts: '商品资料', shoot: '拍摄要求', review: '人工核对' }[tab]}
      </button>)}</nav>
    <div className="product-scroll" key={panel + item.role}>
      <fieldset disabled={Boolean(work)}>
        {panel === 'facts' ? <ProductFacts {...props} /> : panel === 'shoot' ? <ShootForm {...props} /> : <ReviewForm {...props} />}
        {panel !== 'facts' && !work && attemptText && <p className="product-warning" data-testid="product-attempt">{attemptText}</p>}
        {panel !== 'facts' && attempt?.phase === 'download' && <Button icon={Download} size="sm" disabled={offline} testId="product-redownload" onClick={() => void studio.run('download')}>重新下载 · 不重新生成</Button>}
      </fieldset>
    </div>
    <div className="product-controls">
      {work === 'generate' ? <Button icon={Square} testId="product-stop" onClick={studio.stop}>停止等待</Button>
        : work ? <Button loading>处理中</Button>
        : panel === 'facts' ? <Button iconRight={ArrowRight} variant="primary" disabled={!available} testId="product-next" onClick={() => onPanel('shoot')}>{!item.name.trim() ? '请填写商品名或货号' : !sizes[item.reference] ? '请导入可读的原图' : '查看' + titles[item.role] + '要求'}</Button>
        : panel === 'shoot' ? <Button icon={Sparkles} variant="primary" disabled={!canRun} onClick={() => choice && onConfirm(choice)} testId="product-generate">{offline ? '离线，暂不能生成' : last || attempt ? '重新生成 1 张 · 计费' : '生成 1 张 · 计费'}</Button>
        : versionIndex !== shot.versions.length - 1 ? <Button onClick={() => onVersion(shot.versions.length - 1)}>回到当前版本</Button>
        : returned || !last || last.identity !== item.identity || !sizes[last.assetId] || !available ? <Button variant="primary" onClick={() => onPanel(available ? 'shoot' : 'facts')} testId="product-rework">{!available ? '检查商品资料' : returned ? '带原因返工' : '查看拍摄要求'}</Button>
        : approvedHere && next ? <Button variant="primary" iconRight={ArrowRight} onClick={() => onRole(next)} testId="product-continue">继续{titles[next]}</Button>
        : approvedHere ? <p className="product-done" role="status"><Check size={17} />三张已通过，可在交付清单中另存</p>
        : <><Button onClick={() => setReason('')} testId="product-return">退回</Button>
          <Button variant="primary" icon={Check} disabled={!complete} testId="product-approve" onClick={() => void store.update(review(item, { status: 'passed' }))}>核对通过</Button></>}
    </div>
    {reason !== null && <ReturnDialog value={reason} onChange={setReason} onSubmit={() => {
      if (!reason.trim() || !safeProductText(reason)) return
      void store.update(review(item, { status: 'returned', reason: reason.trim() }))
      setReason(null)
    }} />}
  </aside>
}

function ReturnDialog({ value, onChange, onSubmit }: { value: string; onChange: (value: string | null) => void; onSubmit: () => void }) {
  return <Dialog open title="退回当前版本" subtitle="下一次生成这张图时，会把原因一并交给模型。退回本身不发请求。" onClose={() => onChange(null)}
    footer={<><Button onClick={() => onChange(null)}>取消</Button>
      <Button variant="primary" testId="product-return-confirm" disabled={!value.trim() || !safeProductText(value)} onClick={onSubmit}>确认退回</Button></>}>
    <Textarea label="退回原因" rows={3} maxLength={400} value={value} testId="product-reason" onChange={e => onChange(e.target.value)}
      error={safeProductText(value) ? undefined : privateText} />
  </Dialog>
}
