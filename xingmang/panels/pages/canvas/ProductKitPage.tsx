import { useState } from 'react'
import { PageHeader } from '../../app/PageHeader'
import { Button } from '../../ui/controls'
import { classNames } from '../../ui/class-names'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { BlockNotice, ModelBar, SpendButton } from './GenerationControls'
import { OutputTile } from './OutputTile'
import { spendTitle } from './generation-options'
import { pictureReceipt } from './picture-receipt'
import { useSubmitOnce } from '../../ui/use-submit-once'
import type { EarlierKitAttempt, GenerationOptions, KitItem, KitItemId } from './types'

const kitKinds: ReadonlyArray<{ id: KitItemId; label: string; ratio: string }> = [
  { id: 'main', label: '主图', ratio: '1:1' },
  { id: 'poster', label: '海报', ratio: '3:4' },
  { id: 'banner', label: '横幅', ratio: '16:9' },
  { id: 'detail', label: '详情图', ratio: '9:16' },
]

interface ProductKitPageProps {
  productUrl?: string
  styleUrl?: string
  items: ReadonlyArray<KitItem>
  options: GenerationOptions
  submitting?: boolean
  onPickPicture(slot: 'product' | 'style'): void
  onGenerate(items: ReadonlyArray<KitItemId>): void
  onCancel(outputId: string): void
  onEdit(outputId: string): void
  onDownload(outputId: string): void
  onAddToBoard(): void
  onDownloadAll(): void
  onCheck(outputId: string, checkCharge?: true): void
}

function KitPicture({ title, url, onPick }: { title: string; url: string | undefined; onPick(): void }) {
  return (
    <div className="canvas-card canvas-kit-picture">
      <b>{title}</b>
      <button type="button" title={url ? '更换' : '选择图片'} aria-label={`${url ? '更换' : '选择'}${title}`} onClick={onPick}>
        {url && <img src={url} alt="" />}<span><Icon name="image-plus" size={15} />{url ? '更换' : '选择图片'}</span>
      </button>
    </div>
  )
}

function EarlierPictures({ label, earlierIds = [], earlierAttempts, onCheck }: Pick<KitItem, 'earlierIds' | 'earlierAttempts'> & Pick<ProductKitPageProps, 'onCheck'> & { label: string }) {
  const attempts: readonly EarlierKitAttempt[] = earlierAttempts ?? earlierIds.map((id, index) => ({ id, attempt: index + 1, status: 'unconfirmed' }))
  if (!attempts.length) return null
  return (
    <div className="canvas-kit-earlier">
      {earlierIds.length > 0 && <b>之前有 {earlierIds.length} 张没拿到</b>}
      {attempts.map((item) => {
        const title = `${label}第 ${item.attempt} 次`
        const check = item.status === 'unconfirmed'
        const action = check ? '查询结果' : '重新保存'
        const detail = item.status === 'failed' ? pictureReceipt(item.charge, item.message)
          : item.message ?? (check ? '可能已扣费，查询不会再扣' : '图片还没有存下来，重新保存不会再扣费')
        return (
          <div key={item.id}>
            <span role="status"><b>{title}</b>　{detail}</span>
            {item.status !== 'failed' && (
              <Button small aria-label={`${title}，${action}`} onClick={() => onCheck(item.id, check ? true : undefined)}>{action}</Button>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function ProductKitPage({ productUrl, styleUrl, items, options, submitting, onPickPicture, onGenerate, onCancel, onEdit, onDownload, onAddToBoard, onDownloadAll, onCheck }: ProductKitPageProps) {
  const once = useSubmitOnce(submitting)
  const [chosen, setChosen] = useState<ReadonlySet<KitItemId>>(new Set(['main', 'poster', 'banner']))
  function toggle(id: KitItemId) {
    const next = new Set(chosen)
    if (!next.delete(id)) next.add(id)
    setChosen(next)
  }
  const made = new Map(items.map((item) => [item.id, item]))
  const waiting = items.some(({ output }) => output?.status === 'running' || output?.status === 'queued')
  const finished = items.some(({ output }) => output?.status === 'done')
  return (
    <div className="canvas-section">
      <PageHeader title="商品套图">
        <Button disabled={!finished} onClick={onAddToBoard}><Icon name="workflow" size={16} />添加到画布</Button>
        <Button variant="primary" disabled={!finished} onClick={onDownloadAll}><Icon name="download" size={16} />全部下载</Button>
      </PageHeader>
      <div className="canvas-scroll">
        <ScrollArea>
          <div className="canvas-kit">
            <div className="canvas-kit-form">
              <KitPicture title="商品图" url={productUrl} onPick={() => onPickPicture('product')} />
              <KitPicture title="参考风格" url={styleUrl} onPick={() => onPickPicture('style')} />
              <div className="canvas-card canvas-kit-items">
                <b>生成内容</b>
                {kitKinds.map(({ id, label, ratio }) => (
                  <button key={id} type="button" role="checkbox" aria-checked={chosen.has(id)} onClick={() => toggle(id)}><i>{chosen.has(id) && <Icon name="check" size={14} />}</i><span>{label}</span><span className="xm-number">{ratio}</span></button>
                ))}
                <div className="canvas-kit-model"><ModelBar task="edit" options={options} /></div>
                <BlockNotice options={options} />
                <SpendButton task="edit" options={options} label="生成套图" work={`生成 ${chosen.size} 张图片`} className="canvas-kit-submit" incomplete={!productUrl || chosen.size === 0} submitting={submitting || waiting} onSubmit={() => onGenerate(kitKinds.map(({ id }) => id).filter((id) => chosen.has(id)))} />
              </div>
            </div>
            <div className="canvas-kit-results">
              {kitKinds.map(({ id, label }) => {
                const { output, earlierIds, earlierAttempts } = made.get(id) ?? {}
                if (!output) {
                  return (
                    <div key={id} className={`canvas-kit-slot ${id}`}>
                      {chosen.has(id)
                        ? <><Icon name="circle-check" size={30} className="chosen" /><b>{label}待生成</b></>
                        : <><Icon name="image-plus" size={30} /><Button onClick={() => toggle(id)}>添加{label}</Button></>}
                    </div>
                  )
                }
                return (
                  <div key={id} className={classNames('canvas-kit-result', id)}>
                    <OutputTile
                      output={output}
                      label={label}
                      actions={[
                        { icon: 'brush', label: '局部修改', onClick: () => onEdit(output.id) },
                        { icon: 'refresh-cw', label: '重新生成', title: spendTitle(`重新生成${label}`), disabled: options.block !== undefined || waiting, onClick: () => once(() => onGenerate([id])) },
                        { icon: 'download', label: '下载', onClick: () => onDownload(output.id) },
                      ]}
                      blocked={options.block !== undefined || Boolean(submitting) || waiting}
                      onCancel={() => onCancel(output.id)}
                      onRetry={() => onGenerate([id])}
                      editLabel={styleUrl ? '更换参考风格' : '更换商品图'}
                      onEditPrompt={() => onPickPicture(styleUrl ? 'style' : 'product')}
                      onRecharge={options.onRecharge}
                      onCheck={() => onCheck(output.id, output.status === 'unconfirmed' ? true : undefined)}
                    />
                    <span className="canvas-kit-label">{label}</span>
                    <EarlierPictures label={label} earlierIds={earlierIds} earlierAttempts={earlierAttempts} onCheck={onCheck} />
                  </div>
                )
              })}
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
