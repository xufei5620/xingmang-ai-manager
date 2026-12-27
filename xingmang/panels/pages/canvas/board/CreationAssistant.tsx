import { useEffect, useRef, useState } from 'react'
import { Button, IconButton } from '../../../ui/controls'
import { Icon } from '../../../ui/Icon'
import { ProviderBadge, ProviderLogo, type ProviderLogoName } from '../../../ui/ProviderLogo'
import { ScrollArea } from '../../../ui/ScrollArea'
import { BlockNotice, SpendButton } from '../GenerationControls'
import { Picture } from '../Picture'
import { useSubmitOnce } from '../../../ui/use-submit-once'
import type { AssistantPlanItem, AssistantState, CanvasFeatures, GenerationOptions } from '../types'

const suggestions: ReadonlyArray<{ text: string; needs?: 'image' | 'video' }> = [
  { text: '再制作 3 种不同构图', needs: 'image' },
  { text: '为这张海报撰写标题文案' },
  { text: '将海报制作成 5 秒短视频', needs: 'video' },
]

export interface CreationAssistantProps {
  state: AssistantState
  provider: { name: string; logo: ProviderLogoName }
  options: GenerationOptions
  features: CanvasFeatures
  onAsk(text: string): void
  onAdd(): void
  onGenerate(): void
  onVoice?(): void
  onClose(): void
}

function PlanRow({ item, faded }: { item: AssistantPlanItem; faded: boolean }) {
  return (
    <div className="canvas-plan-row">
      <Picture src={item.previewUrl} className={faded ? 'faded' : undefined} /><span>{item.title}</span>
      {item.status === 'done' && <span className="canvas-plan-done" role="img" aria-label="已生成"><Icon name="check" size={17} /></span>}
      {item.status === 'running' && <span className="canvas-spin" role="img" aria-label="正在生成"><Icon name="loader-circle" size={16} /></span>}
      {item.status === 'failed' && <span className="canvas-plan-failed">生成失败</span>}
      {item.status === 'unconfirmed' && <span className="canvas-plan-failed">结果待核对</span>}
    </div>
  )
}

function AssistantReply({ state, options, onAdd, onGenerate }: Pick<CreationAssistantProps, 'state' | 'options' | 'onAdd' | 'onGenerate'>) {
  const once = useSubmitOnce()
  if (state.status === 'planning') return <div className="canvas-planning"><span className="canvas-spin"><Icon name="loader-circle" size={16} /></span>正在规划</div>
  if (state.status === 'failed') return <div className="canvas-assistant-summary">没有规划完成，可以换个说法再发一次。</div>
  return (
    <>
      <div className="canvas-assistant-summary">{state.summary}</div>
      {state.items.length > 0 && <div className="canvas-card">{state.items.map((item) => <PlanRow key={item.id} item={item} faded={item.status !== 'done'} />)}</div>}
      {state.status === 'planned' && state.items.length > 0 && <div><Button variant="primary" onClick={() => once(onAdd)}><Icon name="plus" size={16} />添加到画布</Button></div>}
      {state.status === 'added' && <><BlockNotice options={options} /><div><SpendButton task="image" options={options} label={`生成 ${state.items.length} 张`} work={`生成 ${state.items.length} 张图片`} replaces onSubmit={onGenerate} /></div></>}
    </>
  )
}

/** 说一句，它把要加的内容排好；点了才放上画布，再点一次才生成。 */
export function CreationAssistant({ state, provider, options, features, onAsk, onAdd, onGenerate, onVoice, onClose }: CreationAssistantProps) {
  const [text, setText] = useState('')
  const view = useRef<HTMLDivElement>(null)
  const busy = state.status === 'planning' || state.status === 'generating'
  const once = useSubmitOnce(busy)
  useEffect(() => {
    if (view.current) view.current.scrollTop = view.current.scrollHeight
  }, [state.status])
  function send() {
    const question = text.trim()
    if (!question || busy) return
    onAsk(question)
    setText('')
  }
  return (
    <aside className="canvas-assistant" aria-label="创作助手" data-board-control>
      <div className="canvas-assistant-title"><b>创作助手</b><IconButton icon="x" label="关闭创作助手" title="关闭" onClick={onClose} /></div>
      <div className="canvas-assistant-log">
        <ScrollArea viewRef={view}>
          {state.status === 'idle'
            ? <div className="canvas-suggestions">{suggestions.filter(({ needs }) => !needs || features[needs]).map((suggestion) => <Button key={suggestion.text} onClick={() => once(() => onAsk(suggestion.text))}>{suggestion.text}</Button>)}</div>
            : (
              <div className="canvas-assistant-turn">
                <div className="canvas-question">{state.question}</div>
                <div className="canvas-answer" aria-live="polite"><ProviderBadge name={provider.logo} /><div><AssistantReply state={state} options={options} onAdd={onAdd} onGenerate={onGenerate} /></div></div>
              </div>
            )}
        </ScrollArea>
      </div>
      <div className="canvas-card canvas-assistant-input">
        <input aria-label="描述需要添加或修改的内容" placeholder="描述需要添加或修改的内容" value={text} onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) send() }} />
        <div>
          <span className="canvas-assistant-provider"><ProviderLogo name={provider.logo} size={18} />{provider.name}</span><span className="xm-spacer" />
          {onVoice && <IconButton icon="mic" iconSize={17} label="语音输入" onClick={onVoice} />}
          <IconButton icon="arrow-up" label="发送" className="canvas-send" disabled={!text.trim() || busy} onClick={send} />
        </div>
      </div>
    </aside>
  )
}
