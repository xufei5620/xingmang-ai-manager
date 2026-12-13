import { useState } from 'react'
import { Copy, Download, Trash2 } from 'lucide-react'
import { roles, safeProductText, type Product, type Role } from '../../../../electron/product-project'
import { Button, Dialog, Switch, Textarea } from '../../ui'
import { inspectModel } from '../chat/api'
import { imageQualityNames, imageSizeLabel } from '../chat/ImageOptions'
import { libraryImageUrl } from '../create/library'
import { channelNote, checklist, dimensions, frames, imageOptions, nextProduct, titles, type delivery, type EditChoice } from './model'

export function ReuseDialog({ item, onCreate, onClose }: { item: Product; onCreate: (next: Product) => void; onClose: () => void }) {
  const [style, setStyle] = useState(item.style)
  const [carry, setCarry] = useState(false)
  return <Dialog open title="复用到下一款" subtitle="只复用下面列出的偏好。新款需要重新填写资料、选图和核对。" onClose={onClose}
    footer={<><Button onClick={onClose}>取消</Button>
      <Button variant="primary" testId="product-reuse-create" disabled={carry && !safeProductText(style)} onClick={() => onCreate(nextProduct(item, carry ? style.trim() : ''))}>
        {carry ? '确认带入风格并新建' : '不带风格新建'}
      </Button></>}>
    <div className="product-dialog">
      <p>构图 · {roles.map(role => frames[role][item.shots[role].frame]).join('、')}</p>
      <p>尺寸 · {imageSizeLabel(item.size)}，画质{imageQualityNames[item.quality]}，{item.imageResolution}（以模型支持为准）</p>
      <p>检查 · {checklist.slice(0, item.checkEdges ? 4 : 3).join('、')}</p>
      <Textarea label="店铺风格预览（默认不带入）" value={style} rows={3} maxLength={400} testId="product-style-preview"
        onChange={e => { setStyle(e.target.value); setCarry(false) }} error={safeProductText(style) ? undefined : '请移除路径、链接或敏感内容。'} />
      <div className="product-dialog-line">
        <Switch label="确认已移除单款事实，带入以上风格" checked={carry} onChange={setCarry} disabled={!style.trim() || !safeProductText(style)} testId="product-carry" />
        <Button size="sm" variant="ghost" onClick={() => { setStyle(''); setCarry(false) }} testId="product-style-clear">清空</Button>
      </div>
      <p className="product-note">货号、事实、手写拍摄要求、图片和审批不会带入。可在新款生成前调整偏好。</p>
    </div>
  </Dialog>
}

export function ChargeDialog({ item, choice, balance, onClose, onSend, ready, originalOnly }: {
  item: Product; choice: EditChoice; balance: string | null; onClose: () => void; onSend: () => void; ready: boolean; originalOnly: boolean
}) {
  const options = imageOptions(item, choice.model)
  const cap = inspectModel(choice.model)
  const tooLarge = originalOnly && cap.kind === 'image' && cap.provider === 'gemini-image'
  const shot = item.shots[item.role]
  const again = Boolean(shot.attempt || shot.versions.length)
  return <Dialog open title={(again ? '重新生成' : '生成') + titles[item.role] + ' · 1 张'} onClose={onClose} testId="product-charge"
    subtitle="仅提交这一张。按实际用量计费，参考图可能增加费用。"
    footer={<><Button testId="product-cancel" onClick={onClose}>取消</Button>
      <Button variant="primary" disabled={!ready || tooLarge} testId="product-send" onClick={onSend}>{again ? '确认再次计费并生成 1 张' : '确认计费并生成 1 张'}</Button></>}>
    <div className="product-dialog">
      <div className="product-file">
        <img alt="本次提交的商品原图" src={libraryImageUrl(item.reference)} />
        <div><strong>{item.name}</strong><p>{frames[item.role][shot.frame]} · {imageSizeLabel(options.size)}
          {cap.kind === 'image' && cap.qualities.length > 0 && ' · 画质' + imageQualityNames[options.quality]}
          {cap.kind === 'image' && cap.resolutions.length > 1 && ' · ' + options.imageResolution}</p></div>
      </div>
      <p>{choice.model} · {choice.group}{balance ? ' · 余额 ' + balance : ''}</p>
      {tooLarge ? <p className="product-warning" role="alert">这个模型只接收 2 MB 以内、长边不超过 2048 像素的原图。为保留图片方向和原有标记，请取消后换图或换模型。</p>
        : <p className="product-note">确认后会向所选模型发送原图文件、商品资料、拍摄要求和本次适用的退回原因。原图可能含拍摄位置、时间、设备和内嵌文件名。不想发送可取消后换图。</p>}
      <p className="product-note">请核对 AI 生成内容，停止等待后仍可能计费。</p>
      {shot.attempt?.phase === 'download' && <p className="product-warning">尚可重新下载上次的结果。继续将产生新请求并替换原下载入口。</p>}
      {!ready && <p className="product-warning">网络、原图或模型状态已变化，请返回重新核对。</p>}
    </div>
  </Dialog>
}

export function DeliveryDialog({ list, name, busy, notice, onClose, onSave }: {
  list: ReturnType<typeof delivery>; name: string; busy: boolean; notice: string; onClose: () => void; onSave: (which: Role | 'copy') => void
}) {
  return <Dialog open title="交付清单" subtitle={name + ' · AI 生成 · 只列当前款已人工核对的三张图'} onClose={onClose}
    busy={busy} testId="product-delivery-dialog" width={640}
    footer={<><Button disabled={busy} onClick={onClose} testId="product-delivery-close">返回项目</Button>
      <Button variant="primary" icon={Copy} disabled={!list || busy} onClick={() => onSave('copy')} testId="product-copy">复制清单</Button></>}>
    <div className="product-dialog">
      {list ? <>
        {list.files.map(file => <div className="product-file" key={file.role}>
          <img src={libraryImageUrl(file.assetId)} alt={file.label} />
          <div><strong>{file.label}</strong><p>{dimensions(file.pixels)}</p></div>
          <Button size="sm" icon={Download} disabled={busy} onClick={() => onSave(file.role)} testId={'product-save-' + file.role}>另存原文件</Button>
        </div>)}
        {list.mixed && <p className="product-warning">图组比例不一致，刊登前请核对裁切。仍可分别保存。</p>}
        <p className="product-note">{channelNote}</p>
        {notice.includes('剪贴板') && <Textarea label="交付清单" readOnly rows={7} value={list.text} />}
      </> : <p className="product-warning">图片已失效或尚未核对，请返回项目检查。</p>}
      {notice && <p role="status" data-testid="product-export-status">{notice}</p>}
    </div>
  </Dialog>
}

export function DeleteDialog({ item, onRemove, onClose }: { item: Product; onRemove: () => void; onClose: () => void }) {
  return <Dialog open title="删除当前商品项目？" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button>
    <Button variant="danger" icon={Trash2} onClick={onRemove} testId="product-delete-confirm">删除项目</Button></>}>
    <p>将删除「{item.name || '未命名商品'}」的资料、版本记录和审批，无法撤销。作品库中的文件会保留。</p>
  </Dialog>
}
