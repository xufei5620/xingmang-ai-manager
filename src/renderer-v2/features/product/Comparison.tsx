import { useState, type KeyboardEvent, type PointerEvent } from 'react'
import { ArrowLeftRight, Download, ImageOff, Images, Import, Minus, Plus, RefreshCw, RotateCcw, ScanLine } from 'lucide-react'
import { roles, type Product, type Role, type ShotVersion } from '../../../../electron/product-project'
import { Button } from '../../ui'
import { libraryImageUrl } from '../create/library'
import { approved, dimensions, lastVersion, titles, type Measurements } from './model'

function shotState(item: Product, role: Role, sizes: Measurements, generating: boolean): string {
  if (generating) return '处理中'
  const last = lastVersion(item, role)
  const attempt = item.shots[role].attempt
  if (attempt?.revision === item.revision && attempt.phase === 'download') return '待下载'
  if (!last) return attempt?.phase === 'submitted' ? '待查结果' : '待生成'
  if (sizes[last.assetId] === null) return '成图缺失'
  if (last.identity !== item.identity) return '需重新生成'
  if (item.reference && sizes[item.reference] === null) return '原图缺失'
  if (last.revision !== item.revision) return '重新核对'
  if (approved(item, role, sizes)) return '已通过'
  return last.status === 'returned' ? '已退回' : '待核对'
}

export function ShotStrip({ item, sizes, onSelect, busy, generating }: {
  item: Product; sizes: Measurements; onSelect: (role: Role) => void; busy: boolean; generating: boolean
}) {
  return <nav className="product-strip" aria-label="三张商品图">
    {roles.map((role, i) => {
      const last = lastVersion(item, role)
      const status = shotState(item, role, sizes, generating && role === item.role)
      const current = role === item.role
      return <button key={role} type="button" onClick={() => onSelect(role)} aria-current={current ? 'step' : undefined}
        data-testid={'product-role-' + role} data-passed={status === '已通过'} disabled={busy}>
        <span className="product-mini">{last && last.identity === item.identity && sizes[last.assetId]
          ? <img src={libraryImageUrl(last.assetId)} alt="" /> : '0' + (i + 1)}</span>
        <span><strong>{titles[role]}</strong><small>{status}</small></span>
      </button>
    })}
  </nav>
}

interface ComparisonProps {
  item: Product
  sizes: Measurements
  version?: ShotVersion
  busy: boolean
  generating: boolean
  onPick: (library: boolean) => void
  onSave: () => void
  onCheck: () => void
}

export function Comparison({ item, sizes, version, busy, generating, onPick, onSave, onCheck }: ComparisonProps) {
  const [zoom, setZoom] = useState(1)
  const [center, setCenter] = useState({ x: 50, y: 50 })
  const origin = center.x + '% ' + center.y + '%'
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (zoom === 1 || !e.buttons) return
    const box = e.currentTarget.getBoundingClientRect()
    setCenter({ x: 100 * (e.clientX - box.left) / box.width, y: 100 * (e.clientY - box.top) / box.height })
  }
  const nudge = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
    e.preventDefault()
    const bound = (n: number) => Math.min(100, Math.max(0, n))
    setCenter({ x: bound(center.x + (e.key === 'ArrowLeft' ? -8 : e.key === 'ArrowRight' ? 8 : 0)),
      y: bound(center.y + (e.key === 'ArrowUp' ? -8 : e.key === 'ArrowDown' ? 8 : 0)) })
  }
  function image(id: string, label: string) {
    const pixels = sizes[id]
    return <figure>
      <figcaption><span>{label}</span><small>{dimensions(pixels)}</small></figcaption>
      <div className="product-frame" tabIndex={zoom > 1 ? 0 : undefined} data-zoomed={zoom > 1} aria-label={label}
        onPointerDown={move} onPointerMove={move} onKeyDown={nudge}>
        {pixels === null ? <div className="product-placeholder"><ImageOff size={28} />
          <strong>{id === item.reference ? '原图无法读取' : '成图无法读取'}</strong>
          <p>{id === item.reference ? '请选择原文件或从作品库重新导入。' : '请检查作品库，或回到拍摄页重新生成。'}</p>
          <Button icon={RefreshCw} size="sm" onClick={onCheck}>重新检查</Button></div>
          : pixels ? <img draggable={false} alt={label} src={libraryImageUrl(id)}
            style={{ transform: 'scale(' + zoom + ')', transformOrigin: origin }} /> : <span>正在读取…</span>}
      </div>
    </figure>
  }
  if (!item.reference) return <div className="product-import">
    <div className="product-placeholder">
      <div className="product-aperture"><ScanLine size={36} /></div>
      <h2>从一张商品原图开始</h2>
      <p>选择轮廓完整、标签清楚的实拍图。三次拍摄都以这张图为参考，分别生成、逐张核对。</p>
      <small>本地导入 · PNG、JPG 或 WebP，20 MB、3200 万像素以内</small>
      <Button icon={Import} variant="primary" disabled={busy} onClick={() => onPick(false)} testId="product-import">导入原图</Button>
      <Button icon={Images} variant="ghost" size="sm" disabled={busy} onClick={() => onPick(true)} testId="product-library">从作品库选择</Button>
    </div>
  </div>
  return <div className="product-compare">
    <div className="product-frames" data-pair={Boolean(version)}>
      {image(item.reference, '商品原图')}
      {version && image(version.assetId, 'AI 生成')}
    </div>
    <div className="product-compare-tools">
      <div>
        <Button icon={ArrowLeftRight} size="sm" variant="ghost" disabled={busy} onClick={() => onPick(false)} testId="product-import">更换原图</Button>
        <Button icon={Images} size="sm" variant="ghost" title="从作品库更换原图" aria-label="从作品库更换原图" disabled={busy} onClick={() => onPick(true)} testId="product-library" />
        <Button icon={Download} size="sm" variant="ghost" title="另存原图" aria-label="另存原图" disabled={busy || !sizes[item.reference]} onClick={onSave} testId="product-save-original" />
      </div>
      <div aria-label="同步缩放">
        <Button icon={Minus} size="xs" variant="ghost" disabled={zoom <= 1} aria-label="缩小" onClick={() => setZoom(zoom - .5)} />
        <span>{zoom * 100}%</span>
        <Button icon={Plus} size="xs" variant="ghost" aria-label="放大" disabled={zoom >= 4} onClick={() => setZoom(zoom + .5)} testId="product-zoom" />
        <Button icon={RotateCcw} size="xs" variant="ghost" aria-label="复位" disabled={zoom === 1} onClick={() => { setZoom(1); setCenter({ x: 50, y: 50 }) }} />
      </div>
    </div>
    <p className="product-caption">{generating ? '正在处理当前一张。返回创作后仍可回来查看。' : zoom > 1 ? '在图上按住移动，或用方向键同步查看细节。' : version ? '两图按相同画框适配。可同步放大核对标签和纹理。' : '这张原图用于全部三项拍摄。更换后，旧成图只保留作历史。'}</p>
  </div>
}
