import { useEffect, useRef, useState, type ReactNode } from 'react'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { PageHeader } from '../../app/PageHeader'
import { Button, SettlingButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { PromptBar, type PromptReference } from './GenerationControls'
import { spendTitle } from './generation-options'
import { OutputTile, type OutputAction, type OutputRecovery } from './OutputTile'
import { Picture } from './Picture'
import { useSubmitOnce, useSubmitOnceShown } from '../../ui/use-submit-once'
import { VideoPlayer, type FindVideo } from './VideoPlayer'
import type { CanvasFeatures, EditTool, GenerationOptions, GenerationOutput, GenerationTurn, VideoTurn } from './types'

interface PromptState {
  text: string
  references: ReadonlyArray<PromptReference>
  submitting?: boolean
  onTextChange(text: string): void
  onAddReference(): void
  onRemoveReference(id: string): void
  onVoice?(): void
  onSubmit(): void
}

export interface TurnActions {
  /** 主程序已登记重试的原图或视频。 */
  redone?: ReadonlySet<string>
  /** 按原来的描述再做整整一轮。 */
  onRegenerate(turnId: string): void
  /** 只重做没成的那一张，做好的几张不再扣一遍。 */
  onRetry(turnId: string, outputId: string): void
  onStop(turnId: string): void
  onCheck(turnId: string, outputId: string, checkCharge?: true): void
}

function isWaiting(output: GenerationOutput): boolean {
  return output.status === 'running' || output.status === 'queued'
}

interface TurnHeaderProps {
  turn: { id: string; prompt: string; detail: string; referenceUrl?: string }
  outputs: ReadonlyArray<GenerationOutput>
  options: GenerationOptions
  actions: TurnActions
  /** 视频交出去以后停不下来，也不给一个点了没用的按钮。 */
  video?: boolean
  /** 现在一个能用的模型都没有，再做一次也发不出去。 */
  blocked?: boolean
}

/** 点「停止」时最后一张可能正好做完，它就出现在鼠标底下。 */
function RegenerateButton({ replacesStop, disabled, onRegenerate }: { replacesStop: boolean; disabled: boolean; onRegenerate(): void }) {
  const guard = useSubmitOnceShown({ replaces: replacesStop })
  return <SettlingButton guard={guard} variant="quiet" title={spendTitle('按这段描述再生成一次')} disabled={disabled} onSubmit={onRegenerate}><Icon name="refresh-cw" size={15} />重新生成</SettlingButton>
}

function TurnHeader({ turn, outputs, options, actions, video, blocked }: TurnHeaderProps) {
  const waiting = outputs.some(video ? ({ status }) => status === 'queued' : isWaiting)
  const [hadStop, setHadStop] = useState(waiting)
  if (waiting && !hadStop) setHadStop(true)
  return (
    <div className="canvas-turn-header">
      {turn.referenceUrl && <Picture src={turn.referenceUrl} />}
      <b title={turn.detail}>{turn.prompt || '描述没有留下来'}</b>
      {waiting
        ? <Button variant="quiet" onClick={() => actions.onStop(turn.id)}><Icon name="square" size={13} />停止</Button>
        : outputs.every(({ status }) => status === 'done') && <RegenerateButton replacesStop={hadStop} disabled={blocked || options.block !== undefined} onRegenerate={() => actions.onRegenerate(turn.id)} />}
    </div>
  )
}

function GenerationLayout({ title, video, unavailable, options, prompt, count, focusRequest, children }: { title: string; video?: boolean; unavailable?: string; options: GenerationOptions; prompt: PromptState; count: number; focusRequest: number; children: ReactNode }) {
  const view = useRef<HTMLDivElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const seen = useRef(count)
  // 新的一轮加在最下面，翻到它那里；刚打开时停在最上面。
  useEffect(() => {
    if (count > seen.current && view.current) view.current.scrollTop = view.current.scrollHeight
    seen.current = count
  }, [count])
  useEffect(() => {
    if (focusRequest > 0) bar.current?.querySelector('input')?.focus()
  }, [focusRequest])
  return (
    <div className={video ? 'canvas-section canvas-video-page' : 'canvas-section'}>
      <PageHeader title={title} />
      <div className="canvas-scroll">
        <ScrollArea viewRef={view}>
          {count > 0
            ? <div className="canvas-turns">{children}</div>
            : <div className="canvas-nothing"><img src={emptyBird} height={170} alt="" /><b>{unavailable ? '现在不能生成视频' : video ? '开始生成视频' : '开始生成图片'}</b><span role={unavailable && 'status'}>{unavailable ?? '输入描述，或添加参考图'}</span></div>}
        </ScrollArea>
      </div>
      {unavailable === undefined
        ? <div className="canvas-floating-prompt" ref={bar}><PromptBar task={video ? 'video' : 'image'} options={options} {...prompt} /></div>
        : count > 0 && <div className="canvas-floating-prompt"><div className="canvas-prompt"><div className="canvas-block" role="status"><Icon name="circle-alert" size={16} /><span>{unavailable}</span></div></div></div>}
    </div>
  )
}

interface ImageGenerationPageProps {
  features: CanvasFeatures
  turns: ReadonlyArray<GenerationTurn>
  options: GenerationOptions
  prompt: PromptState
  actions: TurnActions
  onAddToBoard(outputId: string): void
  onEdit(outputId: string, tool: EditTool): void
  onUpscale(outputId: string): void
  onDownload(outputId: string): void
}

export function ImageGenerationPage({ features, turns, options, prompt, actions, onAddToBoard, onEdit, onUpscale, onDownload }: ImageGenerationPageProps) {
  const [focusRequest, setFocusRequest] = useState(0)
  function outputActions(output: GenerationOutput): OutputAction[] {
    return [
      { icon: 'workflow', label: '添加到画布', onClick: () => onAddToBoard(output.id) },
      { icon: 'brush', label: '局部修改', onClick: () => onEdit(output.id, 'mask') },
      ...(features.upscale ? [{ icon: 'maximize-2' as const, label: '放大', onClick: () => onUpscale(output.id) }] : []),
      { icon: 'download', label: '下载', onClick: () => onDownload(output.id) },
    ]
  }
  function recovery(turn: GenerationTurn, output: GenerationOutput): OutputRecovery {
    return {
      blocked: options.block !== undefined || prompt.submitting === true,
      onRetry: () => actions.onRetry(turn.id, output.id),
      redone: actions.redone?.has(output.id),
      onEditPrompt: () => {
        prompt.onTextChange(turn.prompt)
        setFocusRequest((current) => current + 1)
      },
      onRecharge: options.onRecharge,
      onCheck: () => actions.onCheck(turn.id, output.id, output.status === 'unconfirmed' ? true : undefined),
    }
  }
  return (
    <GenerationLayout title="生成图片" options={options} prompt={prompt} count={turns.length} focusRequest={focusRequest}>
      {turns.map((turn, index) => (
        <section key={turn.id}>
          <TurnHeader turn={turn} outputs={turn.outputs} options={options} actions={actions} blocked={prompt.submitting} />
          <div className="canvas-outputs">
            {turn.outputs.map((output, position) => <OutputTile key={output.id} output={output} label={`${turn.prompt}，第 ${position + 1} 张`} highlighted={index === 0 && position === 0 && turns.length > 1} actions={outputActions(output)} {...recovery(turn, output)} />)}
          </div>
        </section>
      ))}
    </GenerationLayout>
  )
}

interface VideoGenerationPageProps {
  turns: ReadonlyArray<VideoTurn>
  /** 截取画面的那一段，其他片段等它结束。 */
  grabbing?: string
  /** 一个能用的模型都没有时写为什么，不给点了必失败的按钮。以前做好的照样看得到。 */
  unavailable?: string
  options: GenerationOptions
  prompt: PromptState
  actions: TurnActions
  /** 没过审核的，描述、首尾帧、比例、时长一起放回下面，改了再发。 */
  onEditAgain(turnId: string): void
  /** 点了播放，片子的地址却没有：再去找一次，真没有的由它说一声。 */
  onFindVideo: FindVideo
  onAddToBoard(outputId: string): void
  onGrabFrame(outputId: string, seconds: number): void
  onDownload(outputId: string): void
}

function VideoTurnView({ turn, blocked, options, actions, grabbing, unavailable, onEditPrompt, ...handlers }: Pick<VideoGenerationPageProps, 'options' | 'actions' | 'grabbing' | 'unavailable' | 'onFindVideo' | 'onAddToBoard' | 'onGrabFrame' | 'onDownload'> & { turn: VideoTurn; blocked: boolean; onEditPrompt(): void }) {
  const player = useRef<HTMLVideoElement>(null)
  const grabOnce = useSubmitOnce()
  const { output } = turn
  const capturing = grabbing === output.id
  return (
    <section>
      <TurnHeader turn={turn} outputs={[output]} options={options} actions={actions} video blocked={blocked} />
      <div className="canvas-video-row">
        {output.status === 'done'
          ? (
            <Picture className="canvas-video" src={turn.posterUrl}>
              <VideoPlayer key={output.id} label="播放视频" player={player} src={turn.videoUrl} durationLabel={turn.durationLabel} onFind={() => handlers.onFindVideo(output.id)} />
            </Picture>
          )
          : <div className="canvas-video"><OutputTile output={output} label={turn.prompt || turn.detail} video actions={[]} blocked={options.block !== undefined || blocked} redone={actions.redone?.has(output.id)} onRetry={() => actions.onRetry(turn.id, output.id)} editUnavailable={unavailable} onEditPrompt={onEditPrompt} onRecharge={options.onRecharge} onCheck={() => actions.onCheck(turn.id, output.id)} /></div>}
        {(turn.firstFrameUrl || turn.lastFrameUrl) && (
          <div className="canvas-frames">
            {turn.firstFrameUrl && <Picture src={turn.firstFrameUrl} alt="首帧"><span>首帧</span></Picture>}
            {turn.lastFrameUrl && <Picture src={turn.lastFrameUrl} alt="尾帧"><span>尾帧</span></Picture>}
          </div>
        )}
      </div>
      {output.status === 'done' && (
        <div className="canvas-video-actions">
          <Button onClick={() => handlers.onAddToBoard(output.id)}><Icon name="workflow" size={16} />添加到画布</Button>
          <Button disabled={grabbing !== undefined} aria-busy={capturing} onClick={() => grabOnce(() => handlers.onGrabFrame(output.id, player.current?.currentTime ?? 0))}><Icon name="image" size={16} />{capturing ? '正在截取' : '截取画面'}</Button>
          <Button onClick={() => handlers.onDownload(output.id)}><Icon name="download" size={16} />导出 MP4</Button>
        </div>
      )}
    </section>
  )
}

export function VideoGenerationPage({ turns, unavailable, options, prompt, actions, onEditAgain, ...rest }: VideoGenerationPageProps) {
  const [focusRequest, setFocusRequest] = useState(0)
  return (
    <GenerationLayout title="生成视频" video unavailable={unavailable} options={options} prompt={prompt} count={turns.length} focusRequest={focusRequest}>
      {turns.map((turn) => (
        <VideoTurnView
          key={turn.id}
          turn={turn}
          blocked={unavailable !== undefined || prompt.submitting === true}
          unavailable={unavailable}
          options={options}
          actions={actions}
          onEditPrompt={() => {
            onEditAgain(turn.id)
            setFocusRequest((current) => current + 1)
          }}
          {...rest}
        />
      ))}
    </GenerationLayout>
  )
}
