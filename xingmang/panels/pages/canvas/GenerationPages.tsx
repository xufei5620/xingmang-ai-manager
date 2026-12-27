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
import { VideoPlayer } from './VideoPlayer'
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
  /** 按原来的描述再做整整一轮。 */
  onRegenerate(turnId: string): void
  /** 只重做没成的那一张，做好的几张不再扣一遍。 */
  onRetry(turnId: string, outputId: string): void
  onStop(turnId: string): void
  onCheck(turnId: string, outputId: string): void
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
    <div className="canvas-section">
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

interface RetriedOutput {
  outputId: string
  prompt: string
  /** 点「重试」那时已经有的几轮。 */
  earlier: ReadonlySet<string>
}

/**
 * 点过「重试」、新的一轮也出来了的那几张。旧的「重试」留着，双击弹窗里的「重新生成」时，
 * 第二下会落在它上面，又问一遍一样的话。客户说了先不生成的，没有新的一轮，还能再重试。
 */
function useRedoneOutputs(turns: ReadonlyArray<Pick<GenerationTurn, 'id' | 'prompt'>>) {
  const [retried, setRetried] = useState<ReadonlyArray<RetriedOutput>>([])
  function isRedone({ prompt, earlier }: RetriedOutput): boolean {
    return turns.some((turn) => turn.prompt === prompt && !earlier.has(turn.id))
  }
  return {
    redone: new Set(retried.filter(isRedone).map(({ outputId }) => outputId)),
    /** 之前点了又没做的，到这里就忘掉，不然会把这一次的新图算成它的。 */
    noteRetry: ({ prompt }: Pick<GenerationTurn, 'prompt'>, outputId: string) => setRetried([...retried.filter(isRedone), { outputId, prompt, earlier: new Set(turns.map(({ id }) => id)) }]),
  }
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
  const { redone, noteRetry } = useRedoneOutputs(turns)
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
      blocked: options.block !== undefined,
      onRetry: () => {
        noteRetry(turn, output.id)
        actions.onRetry(turn.id, output.id)
      },
      redone: redone.has(output.id),
      onEditPrompt: () => {
        prompt.onTextChange(turn.prompt)
        setFocusRequest((current) => current + 1)
      },
      onRecharge: options.onRecharge,
      onCheck: () => actions.onCheck(turn.id, output.id),
    }
  }
  return (
    <GenerationLayout title="生成图片" options={options} prompt={prompt} count={turns.length} focusRequest={focusRequest}>
      {turns.map((turn, index) => (
        <section key={turn.id}>
          <TurnHeader turn={turn} outputs={turn.outputs} options={options} actions={actions} />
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
  /** 一个能用的模型都没有时写为什么，不给点了必失败的按钮。以前做好的照样看得到。 */
  unavailable?: string
  options: GenerationOptions
  prompt: PromptState
  actions: TurnActions
  /** 没过审核的，描述、首尾帧、比例、时长一起放回下面，改了再发。 */
  onEditAgain(turnId: string): void
  /** 点了播放，片子的地址却没有：再去找一次，真没有的由它说一声。 */
  onFindVideo(outputId: string): void
  onAddToBoard(outputId: string): void
  onGrabFrame(outputId: string, seconds: number): void
  onDownload(outputId: string): void
}

function VideoTurnView({ turn, unavailable, options, actions, redone, onEditPrompt, ...handlers }: Pick<VideoGenerationPageProps, 'unavailable' | 'options' | 'actions' | 'onFindVideo' | 'onAddToBoard' | 'onGrabFrame' | 'onDownload'> & { turn: VideoTurn; redone: boolean; onEditPrompt(): void }) {
  const [playing, setPlaying] = useState(false)
  const player = useRef<HTMLVideoElement>(null)
  const grabOnce = useSubmitOnce()
  const { output } = turn
  function play() {
    setPlaying(true)
    if (!turn.videoUrl) handlers.onFindVideo(output.id)
  }
  return (
    <section>
      <TurnHeader turn={turn} outputs={[output]} options={options} actions={actions} video blocked={unavailable !== undefined} />
      <div className="canvas-video-row">
        {output.status === 'done'
          ? (
            <Picture className="canvas-video" src={turn.posterUrl}>
              {playing && turn.videoUrl
                ? <VideoPlayer player={player} src={turn.videoUrl} />
                : <><button type="button" className="canvas-play large" aria-label="播放视频" onClick={play}><Icon name="play" size={29} /></button><span className="canvas-duration">{turn.durationLabel}</span></>}
            </Picture>
          )
          : <div className="canvas-video"><OutputTile output={output} label={turn.prompt || turn.detail} video actions={[]} blocked={options.block !== undefined || unavailable !== undefined} redone={redone} onRetry={() => actions.onRetry(turn.id, output.id)} onEditPrompt={onEditPrompt} onRecharge={options.onRecharge} onCheck={() => actions.onCheck(turn.id, output.id)} /></div>}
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
          <Button onClick={() => grabOnce(() => handlers.onGrabFrame(output.id, player.current?.currentTime ?? 0))}><Icon name="image" size={16} />截取画面</Button>
          <Button onClick={() => handlers.onDownload(output.id)}><Icon name="download" size={16} />导出 MP4</Button>
        </div>
      )}
    </section>
  )
}

export function VideoGenerationPage({ turns, unavailable, options, prompt, actions, onEditAgain, ...rest }: VideoGenerationPageProps) {
  const [focusRequest, setFocusRequest] = useState(0)
  const { redone, noteRetry } = useRedoneOutputs(turns)
  return (
    <GenerationLayout title="生成视频" video unavailable={unavailable} options={options} prompt={prompt} count={turns.length} focusRequest={focusRequest}>
      {turns.map((turn) => (
        <VideoTurnView
          key={turn.id}
          turn={turn}
          unavailable={unavailable}
          options={options}
          redone={redone.has(turn.output.id)}
          actions={{
            ...actions,
            onRetry: (turnId, outputId) => {
              noteRetry(turn, outputId)
              actions.onRetry(turnId, outputId)
            },
          }}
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
