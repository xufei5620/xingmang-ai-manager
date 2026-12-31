import type { CompanionAiFamily, CompanionAiOption, CompanionAvatar, CompanionDraft } from '../../../core/companion-contract'
import { useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, Switch } from '../../ui/controls'
import { Icon } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { ActionButton, isRepeatedClick, usePending } from './ActionButton'
import { DescribeBox, SuggestedBots } from './BotOverview'
import { AiLogo, Bird, FrequencyMenu, Notice, SettingRow, SiteRows, TimeStepper } from './BotParts'
import { BotScene, type PerchedBird } from './BotScene'
import { avatars, formatFileSize, limits, resolveSteps, resolveTrialReadiness, summarizeFiles, type BirdPose } from './bot-state'
import { ResultCard } from './ResultCard'
import type { BotsActions, DraftChange, RequestDraft, SuggestedKind } from './types'

const describeBirds = (['owl', 'crane', 'pink'] as const).map((avatar): PerchedBird => ({ id: avatar, avatar, pose: 'rest', name: '', tone: 'quiet', statusLabel: '' }))

function resolveDescribeScale(avatar: CompanionAvatar): number {
  return avatar === 'pink' ? 1.5 : 1.22
}

interface DescribePageProps {
  requestDraft?: RequestDraft
  describing?: boolean
  failed: CompanionDraft | null
  request?: string
  suggestedKinds: ReadonlyArray<SuggestedKind>
  voiceButton?: ReactNode
  actions: BotsActions
}

function DraftFailure({ draft, title, onRecharge }: { draft: CompanionDraft; title: string; onRecharge: () => void }) {
  const detail = draft.phase === 'reviewing' ? `${draft.failureMessage}。下面是上一次的结果。` : draft.failureMessage ?? '请稍后重试。'
  return (
    <Notice tone="failed" icon="triangle-alert" title={title} detail={detail}>
      {draft.stopReason === 'insufficient-balance' && <Button variant="primary" onClick={onRecharge}>充值</Button>}
    </Notice>
  )
}

function AiChoices({ ai, options, onChange }: { ai: CompanionAiFamily; options: readonly CompanionAiOption[]; onChange: (ai: CompanionAiFamily) => void }) {
  return (
    <div className="bots-ai-choices" role="radiogroup" aria-label="使用的 AI">
      {options.map(({ family, displayName, available, unavailableReason }) => (
        <button key={family} type="button" role="radio" aria-checked={family === ai} disabled={!available} title={unavailableReason ? `${displayName}，${unavailableReason}` : displayName} onClick={() => onChange(family)}>
          <AiLogo family={family} size={20} />
          <span>{displayName}</span>
          <i><Icon name="check" size={11} /></i>
        </button>
      ))}
    </div>
  )
}

/** 说用不了的那一家先换成别家，客户再点一次就能成。不替客户重发。 */
function resolveNextAi({ ai, aiOptions, nextAi, stopReason }: CompanionDraft): CompanionAiFamily {
  if (stopReason !== 'ai-unavailable') return ai
  return nextAi ?? aiOptions.find(({ family, available }) => available && family !== ai)?.family ?? ai
}

/** 没生成成：说清楚为什么，能换一家 AI，再把原来那句话发一次。 */
function DescribeAgain({ failed, request, voiceButton, actions, requestDraft, describing }: Omit<DescribePageProps, 'failed' | 'suggestedKinds'> & { failed: CompanionDraft }) {
  const [chosen, setChosen] = useState<CompanionAiFamily | null>(null)
  const ai = chosen ?? resolveNextAi(failed)
  return (
    <>
      <DraftFailure draft={failed} title="没有生成配置" onRecharge={actions.onRecharge} />
      <DescribeBox initialRequest={request} failedRequest={failed.request} voiceButton={voiceButton} actions={actions} requestDraft={requestDraft} describing={describing} ai={ai} />
      <h2 className="bots-heading">使用的 AI</h2>
      <AiChoices ai={ai} options={failed.aiOptions} onChange={setChosen} />
    </>
  )
}

function DescribePage({ failed, request, suggestedKinds, voiceButton, actions, requestDraft, describing }: DescribePageProps) {
  return (
    <ScrollArea>
      <div className="bots-describe-page">
        <div className="bots-scene"><BotScene birds={describeBirds} height={336} branchTop={248} birdScale={resolveDescribeScale} /></div>
        <div className="bots-own">
          <h1>新建 Bot</h1>
          {failed
            ? <DescribeAgain key={failed.draftId} failed={failed} request={request} voiceButton={voiceButton} actions={actions} requestDraft={requestDraft} describing={describing} />
            : <DescribeBox initialRequest={request} voiceButton={voiceButton} actions={actions} requestDraft={requestDraft} describing={describing} />}
          {suggestedKinds.length > 0 && <><h2 className="bots-heading spacious">推荐模板</h2><SuggestedBots kinds={suggestedKinds} onAdd={actions.onAddSuggested} /></>}
        </div>
      </div>
    </ScrollArea>
  )
}

const badgePoses: Readonly<Record<CompanionDraft['phase'], BirdPose>> = { writing: 'rest', configuring: 'rest', trying: 'fly', reviewing: 'hold', failed: 'rest' }

/** 左边那张工牌：名字、任务、时间都能直接改。 */
function Badge({ draft, actions }: { draft: CompanionDraft; actions: BotsActions }) {
  const [name, setName] = useState(draft.name)
  const [description, setDescription] = useState(draft.description)
  const typing = useRef(false)
  const editable = draft.phase === 'configuring' || draft.phase === 'failed'
  const position = avatars.indexOf(draft.avatar)
  /** 没存上就变回原来的字，框里写的跟真正用的一直是一回事。 */
  function save(change: DraftChange, restore: () => void) {
    void Promise.resolve(actions.onChangeDraft(change)).then((saved) => { if (saved === false) restore() })
  }
  function turn(step: number) {
    const avatar = avatars[(position + step + avatars.length) % avatars.length]
    if (avatar) actions.onChangeDraft({ avatar })
  }
  function commitName() {
    if (name.trim() === '') setName(draft.name)
    else if (name.trim() !== draft.name) save({ name: name.trim() }, () => setName(draft.name))
  }
  function commitDescription() {
    if (description.trim() === '') setDescription(draft.description)
    else if (description.trim() !== draft.description) save({ description: description.trim() }, () => setDescription(draft.description))
  }
  // 离开输入框就存。用快捷键去别的页面时输入框来不及离开，拿掉之前替它存一次；已经在存的不再存。
  const leaving = useRef(() => undefined as void)
  useLayoutEffect(() => { leaving.current = () => { if (typing.current) commitDescription() } })
  useLayoutEffect(() => () => leaving.current(), [])
  return (
    <div className="bots-badge">
      <i className="strap" /><i className="strap back" />
      <div className="bots-card">
        <div className="bots-photo" data-bird={draft.avatar}>
          <u />
          <Bird avatar={draft.avatar} pose={badgePoses[draft.phase]} scale={draft.avatar === 'crane' ? .98 : 1.42} />
          {editable && <><IconButton className="previous" icon="chevron-left" iconSize={19} label="上一个形象" title="更换形象" onClick={() => turn(-1)} /><IconButton className="next" icon="chevron-right" iconSize={19} label="下一个形象" title="更换形象" onClick={() => turn(1)} /></>}
        </div>
        {draft.phase === 'writing'
          ? <div className="bots-badge-writing"><span className="bots-working">正在生成配置</span><i /><i /><i /><ActionButton onAction={actions.onDiscardDraft}>停止</ActionButton></div>
          : (
            <>
              {/* 看试运行结果时不能改任务，结果是照当时那句做的，要改就写修改意见。 */}
              <input className="bots-badge-name" aria-label="名称" readOnly={draft.phase === 'trying'} maxLength={limits.maxNameLength} autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} onBlur={commitName} />
              <textarea className="bots-badge-task" aria-label="任务描述" readOnly={!editable} maxLength={limits.maxDescriptionLength} value={description} onChange={(event) => {
                typing.current = true
                setDescription(event.target.value)
              }} onBlur={() => {
                typing.current = false
                commitDescription()
              }} />
              <div className="bots-badge-time" inert={draft.phase === 'trying'}>
                <FrequencyMenu schedule={draft.schedule} onChange={(schedule) => actions.onChangeDraft({ schedule })} />
                <TimeStepper time={draft.schedule.time} onChange={(time) => actions.onChangeDraft({ schedule: { ...draft.schedule, time } })} />
              </div>
            </>
          )}
      </div>
    </div>
  )
}

function SourceFiles({ draft, actions }: { draft: CompanionDraft; actions: BotsActions }) {
  const selected = draft.files.filter((file) => file.selected).map(({ fileId }) => fileId)
  return (
    <div className="bots-source-files">
      <div><b className="bots-grow">发送给 AI 的文件</b><span>{summarizeFiles(draft.files)}</span></div>
      {draft.files.length === 0 && <p>这个文件夹里没有能读取的文件</p>}
      {draft.files.map((file) => (
        <button
          key={file.fileId}
          type="button"
          role="checkbox"
          aria-checked={file.selected}
          disabled={file.unsupportedReason !== null || (!file.selected && selected.length >= limits.maxSourceFiles)}
          title={file.unsupportedReason ?? file.name}
          onClick={() => actions.onChangeDraft({ selectedFileIds: file.selected ? selected.filter((id) => id !== file.fileId) : [...selected, file.fileId] })}
        >
          <i><Icon name="check" size={13} /></i>
          <span className="bots-grow">{file.name}</span>
          <span>{file.unsupportedReason ?? formatFileSize(file.sizeBytes)}</span>
        </button>
      ))}
    </div>
  )
}

function Configure({ draft, actions, requestDraft, describing }: { draft: CompanionDraft; actions: BotsActions; requestDraft?: RequestDraft; describing?: boolean }) {
  const { ready, hint } = resolveTrialReadiness(draft)
  const allowed = draft.folder?.allowed ?? false
  const [rewriting, setRewriting] = useState(false)
  return (
    <>
      {draft.phase === 'failed' && <DraftFailure draft={draft} title="试运行没有完成" onRecharge={actions.onRecharge} />}
      <h2 className="bots-heading first">权限</h2>
      <div className="bots-card bots-settings">
        {draft.needsFolder && (
          <>
            <SettingRow icon="folder" title={draft.folder?.displayName ?? '选择文件夹'} detail="只读，仅限已选文件" warning={!allowed}>
              <ActionButton variant="quiet" onAction={actions.onChooseDraftFolder}>{draft.folder ? '更换' : '选择'}</ActionButton>
              {draft.folder && <Switch checked={allowed} label="允许访问此文件夹" onChange={(folderAllowed) => actions.onChangeDraft({ folderAllowed })} />}
            </SettingRow>
            {allowed && <SourceFiles draft={draft} actions={actions} />}
          </>
        )}
        <SettingRow icon="globe" title="网页" detail={draft.webAllowed ? '仅限以下网站' : undefined}>
          <Switch checked={draft.webAllowed} label="允许访问网页" onChange={(webAllowed) => actions.onChangeDraft({ webAllowed })} />
        </SettingRow>
        {draft.webAllowed && <SiteRows sites={draft.sites} onAdd={(addSite) => actions.onChangeDraft({ addSite })} onRemove={(removeSiteId) => actions.onChangeDraft({ removeSiteId })} onNotify={actions.onNotify} />}
        <SettingRow icon="folder-open" title="输出文件夹"><Icon name="check" size={18} className="bots-ready" /></SettingRow>
      </div>
      <h2 className="bots-heading">使用的 AI</h2>
      <AiChoices ai={draft.ai} options={draft.aiOptions} onChange={(ai) => actions.onChangeDraft({ ai })} />
      <div className="bots-trial">
        <ActionButton variant="primary" disabled={!ready} onAction={() => actions.onTryDraft()}>试运行</ActionButton>
        <span className="bots-grow">{hint}</span>
        <Button variant="quiet" onClick={() => setRewriting(true)}>重新描述</Button>
      </div>
      {rewriting && <DescribeBox requestDraft={requestDraft} actions={actions} describing={describing} replacing={{ original: draft.request, onBack: () => setRewriting(false) }} />}
    </>
  )
}

function Review({ draft, actions }: { draft: CompanionDraft; actions: BotsActions }) {
  const [feedback, setFeedback] = useState('')
  const [asking, setAsking] = useState(false)
  const [pending, run] = usePending()
  function retry(event: FormEvent) {
    event.preventDefault()
    if (feedback.trim() !== '') run(() => actions.onTryDraft(feedback.trim()))
  }
  return (
    <>
      {draft.failureMessage !== null && <DraftFailure draft={draft} title="没有重新生成" onRecharge={actions.onRecharge} />}
      {draft.result && <ResultCard result={draft.result} onOpenOutput={actions.onOpenDraftOutput} onPrint={actions.onPrintDraft} />}
      <div className="bots-review">
        <form onSubmit={retry}>
          <input className="bots-grow" autoComplete="off" maxLength={limits.maxMemoryLength} placeholder="输入修改意见" aria-label="修改意见" value={feedback} onChange={(event) => setFeedback(event.target.value)} />
          <Button type="submit" variant="quiet" disabled={pending}>重新生成</Button>
        </form>
        <Button variant="primary" disabled={pending} onClick={() => run(actions.onEnableDraft)}>确认并启用</Button>
        <Button variant="quiet" disabled={pending} onClick={() => setAsking(true)}>放弃并新建</Button>
      </div>
      {asking && (
        <SettingsSubdialog label="放弃草稿" width={420} top={270} className="small centered" onClose={() => setAsking(false)} footer={<>
          <Button data-autofocus onClick={() => setAsking(false)}>取消</Button>
          <Button variant="danger" onClick={(event) => {
            if (isRepeatedClick(event)) return
            setAsking(false)
            run(actions.onDiscardDraft)
          }}>确认放弃</Button>
        </>}>
          <h2>放弃草稿并新建 Bot？</h2>
          <p style={{ overflowWrap: 'anywhere' }}>“{draft.name}”的配置和试运行结果将无法恢复。你可以在新建页修改原来的描述。</p>
        </SettingsSubdialog>
      )}
    </>
  )
}

const pageTitles: Readonly<Record<CompanionDraft['phase'], string>> = { writing: '', configuring: '确认配置', trying: '试运行', reviewing: '确认结果', failed: '确认配置' }

interface BotCreateProps {
  requestDraft?: RequestDraft
  describing?: boolean
  draft: CompanionDraft | null
  request?: string
  suggestedKinds: ReadonlyArray<SuggestedKind>
  voiceButton?: ReactNode
  actions: BotsActions
}

/** 新建：说一句话，写成一张工牌；权限由客户自己点开；试运行满意了再启用。 */
export function BotCreate({ draft, request, suggestedKinds, voiceButton, actions, requestDraft, describing }: BotCreateProps) {
  if (draft === null || (draft.phase === 'failed' && draft.failedAt === 'writing')) {
    return <DescribePage failed={draft} request={request} suggestedKinds={suggestedKinds} voiceButton={voiceButton} actions={actions} requestDraft={requestDraft} describing={describing} />
  }
  return (
    <ScrollArea>
      <div className="bots-create-page">
        <Badge key={`${draft.draftId}:${draft.phase === 'writing'}`} draft={draft} actions={actions} />
        <div className="bots-create-panel">
          <h1>{pageTitles[draft.phase]}</h1>
          {(draft.phase === 'configuring' || draft.phase === 'failed') && <Configure key={draft.draftId} draft={draft} actions={actions} requestDraft={requestDraft} describing={describing} />}
          {draft.phase === 'trying' && draft.progress && (
            <div className="bots-steps">
              {resolveSteps(draft.progress).map(({ label, state }) => (
                <div key={label} className={state}>{state === 'done' ? <Icon name="check" size={15} /> : <i />}<span className={classNames(state === 'current' && 'bots-working')}>{label}</span></div>
              ))}
              <ActionButton onAction={actions.onStopDraft}>停止</ActionButton>
            </div>
          )}
          {draft.phase === 'reviewing' && <Review key={draft.draftId} draft={draft} actions={actions} />}
        </div>
      </div>
    </ScrollArea>
  )
}
