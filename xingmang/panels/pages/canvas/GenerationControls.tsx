import { useRef, useState, type ReactNode } from 'react'
import google from '../../assets/canvas/logos/google.svg'
import jimeng from '../../assets/canvas/logos/jimeng.svg'
import minimax from '../../assets/canvas/logos/minimax.svg'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, SettlingButton } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { Picture } from './Picture'
import { amountLabel, amountsFor, blockTexts, findModel, findProvider, maximumPrompt, providerTasks, ratiosFor, settleGeneration, sizeLabel, spendTitle, unavailableReason } from './generation-options'
import { useSubmitOnceShown } from '../../ui/use-submit-once'
import type { GenerationLogoName, GenerationOptions, GenerationTask } from './types'

const ownLogos = { google, jimeng, minimax } as const

export function GenerationLogo({ name, size = 20 }: { name: GenerationLogoName; size?: number }) {
  if (name === 'openai' || name === 'grok') return <ProviderLogo name={name} size={size} />
  return <img src={ownLogos[name]} width={size} height={size} alt="" />
}

interface ChoiceRowProps {
  selected: boolean
  title: string
  detail?: string
  leading?: ReactNode
  /** 选不了的原因。 */
  unavailable?: string
  onSelect(): void
}

function ChoiceRow({ selected, title, detail, leading, unavailable, onSelect }: ChoiceRowProps) {
  return (
    <button type="button" role="menuitemradio" aria-checked={selected} disabled={unavailable !== undefined} className={classNames('xm-choice', selected && !leading && 'selected')} onClick={onSelect}>
      {leading}
      <span className="xm-spacer"><b>{title}</b>{detail && <small>{detail}</small>}</span>
      {unavailable ? <span className="xm-choice-state">{unavailable}</span> : selected && <span className="xm-choice-check"><Icon name="check" size={17} /></span>}
    </button>
  )
}

interface GenerationControlProps {
  task: GenerationTask
  options: GenerationOptions
}

function useGeneration({ task, options }: GenerationControlProps) {
  const providers = task === 'video' ? options.video : options.image
  const selection = options.selections[task]
  const provider = findProvider(providers, selection)
  return { providers, selection, provider, model: findModel(provider, selection, task) }
}

/** 选厂商、型号和清晰度的那一条，跟首页是同一个样子。 */
export function ModelBar({ task, options }: GenerationControlProps) {
  const [menu, setMenu] = useState<'provider' | 'model' | 'resolution' | null>(null)
  const providerRef = useRef<HTMLButtonElement>(null)
  const modelRef = useRef<HTMLButtonElement>(null)
  const resolutionRef = useRef<HTMLButtonElement>(null)
  const { providers, selection, provider, model } = useGeneration({ task, options })
  if (options.block === 'prepare-models' || !model && (options.block === 'models-not-read' || options.block === 'offline' && !options.loading)) return null
  if (!providers.length) return <span className="canvas-model-empty">{options.loading ? '正在读取模型' : '暂无可用模型'}</span>
  function choose(change: Partial<typeof selection>) {
    options.onSelectionChange(task, settleGeneration(providers, task, { ...selection, ...change }))
    setMenu(null)
  }
  if (!provider || !model) {
    return (
      <span className="canvas-model-bar">
        <button ref={modelRef} type="button" className="canvas-model-choice" aria-haspopup="menu" aria-expanded={menu === 'model'} title="原模型没读到，请重新读取或另选模型" onClick={() => setMenu('model')}>
          <span>另选模型</span><Icon name="chevron-down" size={14} />
        </button>
        {menu === 'model' && (
          <Popover anchor={modelRef} width={300} label="另选模型" compact onClose={() => setMenu(null)}>
            <PopoverCard>{providers.flatMap((group) => group.models.map((item) => (
              <ChoiceRow key={`${group.id}:${item.id}`} selected={false} title={item.name} detail={group.name} unavailable={unavailableReason(task, item.tasks)}
                onSelect={() => choose({ providerId: group.id, modelIds: { ...selection.modelIds, [group.id]: item.id } })} />
            )))}</PopoverCard>
          </Popover>
        )}
      </span>
    )
  }
  return (
    <span className="canvas-model-bar">
      <button ref={providerRef} type="button" className="provider" aria-haspopup="menu" aria-expanded={menu === 'provider'} title={`切换厂商，当前为 ${provider.name}`} onClick={() => setMenu('provider')}>
        <GenerationLogo name={provider.logo} /><Icon name="chevron-down" size={14} />
      </button>
      <button ref={modelRef} type="button" className="canvas-model-choice" aria-haspopup="menu" aria-expanded={menu === 'model'} title="模型" onClick={() => setMenu('model')}>
        <span title={model.name}>{model.name}</span><Icon name="chevron-down" size={14} />
      </button>
      {selection.resolution && <button ref={resolutionRef} type="button" aria-haspopup="menu" aria-expanded={menu === 'resolution'} title="清晰度" onClick={() => setMenu('resolution')}>{selection.resolution}<Icon name="chevron-down" size={14} /></button>}
      {menu === 'provider' && (
        <Popover anchor={providerRef} width={264} label="厂商" compact onClose={() => setMenu(null)}>
          <PopoverCard>{providers.map((item) => (
            <ChoiceRow key={item.id} selected={item.id === provider.id} title={item.name} leading={<span className="xm-provider-badge"><GenerationLogo name={item.logo} /></span>} unavailable={unavailableReason(task, providerTasks(item))} onSelect={() => choose({ providerId: item.id })} />
          ))}</PopoverCard>
        </Popover>
      )}
      {menu === 'model' && (
        <Popover anchor={modelRef} width={300} label="模型" compact onClose={() => setMenu(null)}>
          <PopoverCard>{provider.models.map((item) => (
            <ChoiceRow key={item.id} selected={item.id === model.id} title={item.name} detail={item.detail} unavailable={unavailableReason(task, item.tasks)} onSelect={() => choose({ modelIds: { ...selection.modelIds, [provider.id]: item.id } })} />
          ))}</PopoverCard>
        </Popover>
      )}
      {menu === 'resolution' && (
        <Popover anchor={resolutionRef} width={180} label="清晰度" compact onClose={() => setMenu(null)}>
          <PopoverCard>
            <div className="canvas-menu-heading">清晰度</div>
            {model.resolutions.map((item) => <ChoiceRow key={item} selected={item === selection.resolution} title={item} onSelect={() => choose({ resolution: item })} />)}
          </PopoverCard>
        </Popover>
      )}
    </span>
  )
}

/** 画面比例和张数；视频是比例和时长。 */
export function SizePicker({ task, options }: GenerationControlProps) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const { selection, provider } = useGeneration({ task, options })
  const ratios = ratiosFor(task, provider)
  const amountTitle = task === 'video' ? '时长' : '数量'
  return (
    <>
      <button ref={anchor} type="button" className="canvas-chip" aria-haspopup="menu" aria-expanded={open} title={ratios ? `比例与${amountTitle}` : amountTitle} onClick={() => setOpen(true)}>
        {sizeLabel(task, provider, selection)}<Icon name="chevron-down" size={14} />
      </button>
      {open && (
        <Popover anchor={anchor} width={300} label={ratios ? `比例与${amountTitle}` : amountTitle} compact onClose={() => setOpen(false)}>
          <PopoverCard className="canvas-size-menu">
            {ratios ? (
              <>
                <div className="canvas-faint">画面比例</div>
                <div className="canvas-ratios" role="radiogroup" aria-label="画面比例">
                  {ratios.map((ratio) => (
                    <button key={ratio.value} type="button" role="radio" aria-checked={ratio.value === selection.ratio} onClick={() => options.onSelectionChange(task, { ...selection, ratio: ratio.value })}>
                      <span><i style={{ width: ratio.width, height: ratio.height }} /></span>{ratio.value}
                    </button>
                  ))}
                </div>
              </>
            ) : task === 'image' && <p>画面比例由模型自动决定</p>}
            <div className="canvas-faint canvas-amount-title">{amountTitle}</div>
            <span className="xm-segmented canvas-amounts" role="radiogroup" aria-label={amountTitle}>
              {amountsFor(task).map((amount) => <button key={amount} type="button" role="radio" aria-checked={amount === selection.amount} onClick={() => options.onSelectionChange(task, { ...selection, amount })}>{amountLabel(task, amount)}</button>)}
            </span>
          </PopoverCard>
        </Popover>
      )}
    </>
  )
}

/** 断网、没余额时写明原因，能解决的给一个按钮。 */
export function BlockNotice({ options }: { options: GenerationOptions }) {
  if (!options.block) return null
  const { text, action } = blockTexts[options.block]
  return (
    <div className="canvas-block" role="status">
      <Icon name={options.block === 'insufficient-balance' ? 'wallet' : 'circle-alert'} size={16} /><span>{(options.block === 'models-not-read' || options.block === 'prepare-models') && options.loading ? '正在读取模型…' : text}</span>
      {action && <Button small onClick={options.block === 'insufficient-balance' ? options.onRecharge : options.onChooseFolder}>{action}</Button>}
    </div>
  )
}

interface SpendButtonProps extends GenerationControlProps {
  label: string
  /** 做几张、几秒，写进按钮的提示里。 */
  work: string
  /** 还缺什么，例如没写描述。 */
  incomplete?: boolean
  submitting?: boolean
  /** 就地顶替了别的按钮：连点前一个，第二下正好落在它上面，停手一秒才收。 */
  replaces?: boolean
  className?: string
  onSubmit(): void
}

/** 会花钱的按钮都用它：连点只算一次，没有能用的型号、断网、没余额时按不动。 */
export function SpendButton({ task, options, label, work, incomplete, submitting, replaces = false, className, onSubmit }: SpendButtonProps) {
  const prepare = options.block === 'prepare-models' && task !== 'video' ? options.onPrepareGeneration : undefined
  const [preparedHere, setPreparedHere] = useState(false)
  // 在同一个位置换成真会扣费的按钮，双击的第二下不能直接出图。
  const guard = useSubmitOnceShown({ replaces: replaces || preparedHere, submitting, place: prepare ? 'prepare' : 'generate' })
  const { model } = useGeneration({ task, options })
  if (prepare) {
    return <SettlingButton guard={guard} variant="primary" className={className} title="先准备绘图密钥并读取模型，不会直接出图" disabled={options.loading || submitting} onSubmit={() => {
      setPreparedHere(true)
      prepare()
    }}>生成</SettlingButton>
  }
  const ready = !incomplete && !submitting && !options.block && model?.tasks.includes(task) === true
  return <SettlingButton guard={guard} variant="primary" className={className} title={spendTitle(work)} disabled={!ready} onSubmit={onSubmit}>{label}</SettlingButton>
}

/** 一次做几张。 */
export function pictureWork(options: GenerationOptions, task: Exclude<GenerationTask, 'video'>): string {
  return `生成 ${amountLabel(task, options.selections[task].amount)}图片`
}

export interface PromptReference {
  id: string
  name: string
  url: string
}

interface PromptBarProps extends GenerationControlProps {
  text: string
  /** 画布上已经连着文字，会一起算进描述里，这里空着也能生成。 */
  hasLinkedText?: boolean
  references?: ReadonlyArray<PromptReference>
  multiline?: boolean
  /** 正在交给主程序，这时再点不算数。 */
  submitting?: boolean
  /** 这一页刚打开。双击别处打开的，第二下可能正好落在「生成」上，停手一秒才收。只看它出来那一刻的。 */
  justOpened?: boolean
  onTextChange(text: string): void
  onAddReference(): void
  onRemoveReference?(id: string): void
  /** 没装语音就不给，按钮不显示。 */
  onVoice?(): void
  onSubmit(): void
}

/** 画布里几处写描述的框：参考图、比例、型号、生成。 */
export function PromptBar({ task, options, text, hasLinkedText, references = [], multiline, submitting, justOpened = false, onTextChange, onAddReference, onRemoveReference, onVoice, onSubmit }: PromptBarProps) {
  const video = task === 'video'
  const placeholder = video ? '描述你想生成的视频' : '描述你想生成的图片'
  const { provider } = useGeneration({ task, options })
  const bar = useRef<HTMLDivElement>(null)
  const [replaces] = useState(justOpened)
  // 回车跟点按钮走同一条路，连点的锁只有一把。
  function submit() {
    bar.current?.querySelector<HTMLButtonElement>('.canvas-prompt-tools > .xm-button')?.click()
  }
  return (
    <div ref={bar} className={classNames('canvas-prompt', multiline && 'multiline')}>
      <BlockNotice options={options} />
      {references.length > 0 && (
        <div className="canvas-references">
          {references.map((reference) => (
            <span key={reference.id}><Picture src={reference.url} />{reference.name}{onRemoveReference && <button type="button" aria-label={`移除${reference.name}`} onClick={() => onRemoveReference(reference.id)}><Icon name="x" size={13} /></button>}</span>
          ))}
        </div>
      )}
      {multiline
        ? <textarea maxLength={maximumPrompt} aria-label={placeholder} placeholder={placeholder} value={text} onChange={(event) => onTextChange(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) submit() }} />
        : <div className="canvas-prompt-line"><input maxLength={maximumPrompt} aria-label={placeholder} placeholder={placeholder} value={text} onChange={(event) => onTextChange(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit() }} /></div>}
      <div className="canvas-prompt-tools">
        <IconButton icon="plus" iconSize={20} label="添加参考图" className="canvas-add" onClick={onAddReference} />
        <SizePicker task={task} options={options} />
        {video && <button type="button" className="canvas-chip quiet" onClick={onAddReference}><Icon name="images" size={16} />{provider?.lastFrame ? '首尾帧' : '首帧'}</button>}
        <span className="xm-spacer" />
        <ModelBar task={task} options={options} />
        {onVoice && <IconButton icon="mic" iconSize={multiline ? 18 : 19} label="语音输入" onClick={onVoice} />}
        <SpendButton task={task} options={options} label="生成" work={task === 'video' ? `生成 ${amountLabel(task, options.selections.video.amount)}视频` : pictureWork(options, task)} incomplete={!hasLinkedText && !text.trim()} submitting={submitting} replaces={replaces} onSubmit={onSubmit} />
      </div>
    </div>
  )
}
