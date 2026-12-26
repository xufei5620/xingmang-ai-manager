import { useState } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { Button, Segmented } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { Picture } from './Picture'
import type { EditableImage } from './types'

type UpscaleFactor = '2' | '4'

interface UpscalePageProps {
  image: EditableImage | undefined
  /** 放大好的那一张，宽高是真做出来的。没有时只放原图，不拿原图冒充放大后的样子。 */
  enlarged?: Omit<EditableImage, 'id'>
  recent: ReadonlyArray<{ id: string; url: string }>
  running?: boolean
  /** 上一次没放大成，主程序写好的原因。 */
  problem?: string
  onPickImage(): void
  onChoose(id: string): void
  onUpscale(factor: 2 | 4): void
}

export function UpscalePage({ image, enlarged, recent, running, problem, onPickImage, onChoose, onUpscale }: UpscalePageProps) {
  const [factor, setFactor] = useState<UpscaleFactor>('4')
  const [split, setSplit] = useState(50)
  if (!image) {
    return (
      <div className="canvas-section">
        <PageHeader title="高清放大" />
        <div className="canvas-nothing"><Icon name="image-upscale" size={34} /><b>选择要放大的图片</b><span>在本机处理，不扣费</span><Button variant="primary" onClick={onPickImage}>选择图片</Button></div>
      </div>
    )
  }
  const width = image.width * Number(factor)
  const height = image.height * Number(factor)
  return (
    <div className="canvas-section">
      <PageHeader title="高清放大">
        <Button variant="primary" title="在本机处理，不扣费" disabled={running} onClick={() => onUpscale(factor === '4' ? 4 : 2)}><Icon name="image-upscale" size={16} />{running ? '正在放大' : '放大并下载'}</Button>
      </PageHeader>
      <div className="canvas-scroll">
        <ScrollArea>
          <div className="canvas-upscale">
            {enlarged
              ? (
                <div className="canvas-compare">
                  <img src={enlarged.url} alt="放大后" />
                  <div className="before" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}><img src={image.url} alt="放大前" /></div>
                  <span className="before-label">放大前，{image.width} × {image.height}</span>
                  <span className="after-label">放大后，{enlarged.width} × {enlarged.height}</span>
                  <div className="handle" style={{ left: `${split}%` }}><span><Icon name="unfold-horizontal" size={20} /></span></div>
                  <input type="range" min={4} max={96} value={split} aria-label="拖动对比" onChange={(event) => setSplit(Number(event.target.value))} />
                </div>
              )
              : <div className="canvas-compare"><img src={image.url} alt="要放大的图片" /><span className="before-label">原图，{image.width} × {image.height}</span></div>}
            <div className="canvas-card canvas-upscale-options">
              <b>放大倍数</b>
              <Segmented<UpscaleFactor> label="放大倍数" options={[{ value: '2', label: '2 倍' }, { value: '4', label: '4 倍' }]} value={factor} onChange={setFactor} />
              {(enlarged?.width !== width || enlarged.height !== height) && <span className="canvas-upscale-size">放大后会变成 {width} × {height}</span>}
              <span className="xm-spacer" />
              <Button onClick={onPickImage}><Icon name="image-plus" size={16} />更换图片</Button>
            </div>
            {problem && !running && <p className="canvas-problem" role="alert"><Icon name="circle-alert" size={16} />{problem}</p>}
            <div className="canvas-recent-pictures">
              {recent.map(({ id, url }) => <button key={id} type="button" title="选择此图" aria-label="选择此图" aria-pressed={id === image.id} onClick={() => onChoose(id)}><Picture src={url} /></button>)}
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
