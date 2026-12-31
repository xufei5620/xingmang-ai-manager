import { useEffect, useRef, useState } from 'react'
import type { AutomationAiOption, AutomationFolder, AutomationRunView, AutomationTaskDraft } from '../../../core/automation-contract'
import newTaskImage from '../../assets/automations/new-task.webp'
import type { DesktopPlatform } from '../../app/types'
import { classNames } from '../../ui/class-names'
import { Button, IconButton, MenuRow, Segmented, Switch } from '../../ui/controls'
import { isRepeatedClick } from '../../ui/deliberate-click'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { Popover, PopoverCard } from '../../ui/Popover'
import { ProviderLogo } from '../../ui/ProviderLogo'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { changeFrequency, describeTrial, describeWaiting, findAi, findDraftProblem, findToolProblem, frequencyOptions, isUnderway, resolveAiLogo, shiftDay, shiftTime, showTime, weekdays } from './automation-state'
import { findTemplate } from './templates'

/** 对应主进程接口里的长度上限。 */
const titleLimit = 40
const contentLimit = 4000

export interface TaskEditorProps {
  /** 新建时为 null。改过名字但没保存时，删除针对的仍是原任务。 */
  savedTitle: string | null
  draft: AutomationTaskDraft
  /** 草稿里只有文件夹编号，名字另外带着。 */
  folder: AutomationFolder | null
  folderUnavailable?: boolean
  restored: boolean
  /** 改过还没保存。编辑时点空白处、按 Esc 都不关，免得改的内容没了。 */
  changed: boolean
  busy: boolean
  aiOptions: ReadonlyArray<AutomationAiOption>
  launchAtLogin: boolean | null
  folders: boolean
  platform?: DesktopPlatform
  onChange(change: Partial<AutomationTaskDraft>): void
  onChooseFolder(): void
  onRemoveFolder(): void
  onAddPlugin?(): void
  onOpenAgents?(): void
  onLaunchAtLogin(enabled: boolean): void
  onClear(): void
  onRemove(): void
  onTry(): void
  trial?: AutomationRunView
  trialChanged?: boolean
  trialError?: string
  onStop(runId: string): void
  onSave(): void
  onNotify(message: { text: string }): void
  onClose(): void
}

interface StepperProps {
  label: string
  value: string
  lessLabel: string
  moreLabel: string
  onLess(): void
  onMore(): void
}

function Stepper({ label, value, lessLabel, moreLabel, onLess, onMore }: StepperProps) {
  return (
    <span className="automations-stepper" role="group" aria-label={label}>
      <button type="button" title={lessLabel} aria-label={lessLabel} onClick={onLess}><Icon name="minus" size={16} /></button>
      <b aria-live="polite">{value}</b>
      <button type="button" title={moreLabel} aria-label={moreLabel} onClick={onMore}><Icon name="plus" size={16} /></button>
    </span>
  )
}

interface AiInstallProps {
  options: ReadonlyArray<AutomationAiOption>
  busy: boolean
  onOpenAgents?(): void
}

export function AiInstallItem({ options, busy, onOpenAgents }: AiInstallProps) {
  if (!onOpenAgents || findToolProblem(options)?.field !== 'install') return null
  return <PopoverCard><MenuRow icon="download" label="去安装" disabled={busy} onSelect={onOpenAgents} /></PopoverCard>
}

interface AiPickerProps extends AiInstallProps {
  providerId: string
  onSelect(providerId: string): void
}

function AiPicker({ options, providerId, onSelect, busy, onOpenAgents }: AiPickerProps) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const current = findAi(options, providerId)
  const placeholder = options.some(({ available }) => available) ? '选择 AI' : '暂无可用 AI'
  const logo = resolveAiLogo(providerId)
  return (
    <>
      <button ref={anchor} type="button" className="automations-chip" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)}>
        {current && logo && <ProviderLogo name={logo} size={17} />}{current?.displayName ?? placeholder}<Icon name="chevron-down" size={15} />
      </button>
      {open && (
        <Popover anchor={anchor} width={260} label={placeholder} compact onClose={() => setOpen(false)}>
          <PopoverCard>
            {options.length === 0 && <p className="automations-menu-empty">暂无可用的 AI</p>}
            {options.map((option) => {
              const optionLogo = resolveAiLogo(option.providerId)
              return (
                <button
                  key={option.providerId}
                  type="button"
                  role="menuitemradio"
                  aria-checked={option.providerId === providerId}
                  disabled={!option.available}
                  className="xm-choice"
                  onClick={() => { onSelect(option.providerId); setOpen(false) }}
                >
                  {optionLogo && <ProviderLogo name={optionLogo} size={20} />}
                  <span className="xm-spacer"><b>{option.displayName}</b>{!option.available && <small>{option.unavailableReason ?? '暂不可用'}</small>}</span>
                  <span className="xm-choice-check">{option.providerId === providerId && <Icon name="check" size={17} />}</span>
                </button>
              )
            })}
          </PopoverCard>
          <AiInstallItem options={options} busy={busy} onOpenAgents={onOpenAgents} />
        </Popover>
      )}
    </>
  )
}

function TrialStatus({ run, changed, busy, onStop }: { run: AutomationRunView; changed?: boolean; busy: boolean; onStop(runId: string): void }) {
  if (changed && run.status === 'completed') return null
  const { icon, tone, label } = describeTrial(run)
  return (
    <div className="automations-trial" aria-live="polite">
      <span className={`automations-tone-${tone}`}><Icon name={icon} size={16} /></span>
      <span className="automations-trial-result">{label}{changed && '（修改前的内容）'}</span>
      {run.costLabel && <span className="automations-trial-cost">{run.costLabel}</span>}
      {isUnderway(run) && <Button small disabled={busy} onClick={() => onStop(run.runId)}>停止</Button>}
    </div>
  )
}

export function TaskEditor(props: TaskEditorProps) {
  const { savedTitle, draft, folder, restored, busy, aiOptions, launchAtLogin, onChange } = props
  const [asking, setAsking] = useState(false)
  const mode = savedTitle === null ? 'create' : 'edit'
  const content = useRef<HTMLTextAreaElement>(null)
  const [submitted, setSubmitted] = useState(false)
  const problem = findDraftProblem(draft, aiOptions)
  const toolProblem = problem?.field === 'install' || problem?.field === 'tools' ? problem : null
  const { schedule } = draft
  const template = findTemplate(draft.templateId)
  const waiting = describeWaiting(props.platform, draft.providerId)
  const name = mode === 'create' ? '新建任务' : '编辑任务'

  useEffect(() => {
    // 恢复草稿时不把新输入接到旧稿上，确认清空后再聚焦空白正文。
    if (mode === 'create' && !draft.templateId && !restored) content.current?.focus({ preventScroll: true })
  }, [restored])

  function submit(run: () => void) {
    if (props.folderUnavailable) {
      props.onNotify({ text: '原文件夹记录已失效，请重新选择或移除文件夹' })
      return
    }
    if (!problem) {
      run()
      return
    }
    if (toolProblem) {
      setSubmitted(true)
      return
    }
    if (problem.field === 'content') content.current?.focus()
    props.onNotify({ text: problem.text })
  }

  return (
    <Dialog label={name} width={660} topPercent={schedule.frequency === 'weekly' ? 4 : 100 * 60 / 900} closeOnScrim className="automations-editor" onClose={props.changed ? undefined : props.onClose}>
      <div className="automations-editor-close"><IconButton icon="x" iconSize={19} label="关闭" title={props.changed ? '关闭' : '关闭 Esc'} onClick={props.onClose} /></div>
      <div className={classNames('automations-editor-picture', template && 'automations-from-template')} style={{ backgroundImage: `url("${template?.image ?? newTaskImage}")` }}>
        {restored && <span className="automations-restored">已恢复未完成的内容<button type="button" disabled={busy} onClick={() => setAsking(true)}>清空</button></span>}
      </div>
      <div className="automations-editor-body">
        <input className="automations-title" aria-label="任务名称" placeholder="输入任务名称" maxLength={titleLimit} value={draft.title} onChange={(event) => onChange({ title: event.target.value })} />
        <span className="automations-label">任务内容</span>
        <div className="automations-content">
          <textarea ref={content} aria-label="任务内容" placeholder="输入任务内容" maxLength={contentLimit} value={draft.content} onChange={(event) => onChange({ content: event.target.value })} />
          <div className="automations-content-tools">
            {props.folders && props.folderUnavailable && (
              <button type="button" className="automations-chip" disabled={busy} onClick={props.onChooseFolder}>重新选择文件夹</button>
            )}
            {props.folders && (folder
              ? <span className="automations-folder"><Icon name="folder" size={16} /><span title={folder.displayName}>{folder.displayName}</span><button type="button" title="移除文件夹" aria-label="移除文件夹" onClick={props.onRemoveFolder}><Icon name="x" size={14} /></button></span>
              : <button type="button" className="automations-chip" onClick={props.onChooseFolder}><Icon name="folder" size={16} />选择文件夹</button>)}
            {props.onAddPlugin && <button type="button" className="automations-chip" onClick={props.onAddPlugin}><Icon name="puzzle" size={16} />添加插件<Icon name="chevron-down" size={15} /></button>}
            <span className="xm-spacer" />
            <AiPicker options={aiOptions} providerId={draft.providerId} busy={busy} onOpenAgents={props.onOpenAgents} onSelect={(providerId) => onChange({ providerId })} />
          </div>
        </div>
        {waiting && <span className="automations-hint">{waiting}</span>}
        <span className="automations-label">执行时间</span>
        <div className="automations-when">
          <Segmented label="多久执行一次" options={frequencyOptions} value={schedule.frequency} onChange={(frequency) => onChange({ schedule: changeFrequency(schedule, frequency) })} />
          <Stepper
            label="几点执行"
            value={showTime(schedule.time)}
            lessLabel="提前 30 分钟"
            moreLabel="推后 30 分钟"
            onLess={() => onChange({ schedule: { ...schedule, time: shiftTime(schedule.time, -30) } })}
            onMore={() => onChange({ schedule: { ...schedule, time: shiftTime(schedule.time, 30) } })}
          />
          {schedule.frequency === 'monthly' && (
            <Stepper
              label="每月几日"
              value={`${schedule.day} 日`}
              lessLabel="提前 1 天"
              moreLabel="推后 1 天"
              onLess={() => onChange({ schedule: { ...schedule, day: shiftDay(schedule.day, -1) } })}
              onMore={() => onChange({ schedule: { ...schedule, day: shiftDay(schedule.day, 1) } })}
            />
          )}
        </div>
        {schedule.frequency === 'weekly' && (
          <div className="automations-weekdays" role="radiogroup" aria-label="每周几执行">
            {weekdays.map(({ value, label }) => (
              <button key={value} type="button" role="radio" aria-checked={value === schedule.weekday} aria-label={`每周${label}`} onClick={() => onChange({ schedule: { ...schedule, weekday: value } })}>{label}</button>
            ))}
          </div>
        )}
        <span className="automations-hint">执行时电脑需保持开机，错过的任务将在开机后补充执行。</span>
        {launchAtLogin === false && (
          <div className="automations-option">
            <span>开机自动启动<small>未开启时，重启电脑后需打开星芒 AI 才会执行</small></span>
            <Switch label="开机自动启动" checked={false} onChange={props.onLaunchAtLogin} />
          </div>
        )}
        <div className="automations-option">
          <span>完成后桌面通知</span>
          <Switch label="完成后桌面通知" checked={draft.notifyOnCompletion} onChange={(notifyOnCompletion) => onChange({ notifyOnCompletion })} />
        </div>
      </div>
      <div className="automations-editor-actions">
        {props.trial && <TrialStatus run={props.trial} changed={props.trialChanged} busy={busy} onStop={props.onStop} />}
        {props.trialError && <div className="automations-trial" role="alert"><span className="automations-trial-result">{props.trialError}</span></div>}
        {submitted && toolProblem && (
          <div className="automations-install" role="status">
            <span>{toolProblem.text}</span>
            {props.onOpenAgents && (
              <button type="button" className="xm-link" disabled={busy} onClick={props.onOpenAgents}>
                {toolProblem.field === 'install' ? '去安装' : '查看工具'}
              </button>
            )}
          </div>
        )}
        {mode === 'edit' && <Button variant="quiet" className="automations-remove" disabled={busy} onClick={() => setAsking(true)}>删除</Button>}
        <span className="xm-spacer" />
        <Button className="automations-try" disabled={busy} onClick={() => submit(props.onTry)}><Icon name="play" size={16} />试运行</Button>
        <Button variant="primary" className="automations-save" disabled={busy} onClick={() => submit(props.onSave)}>{mode === 'create' ? '创建' : '保存'}</Button>
      </div>
      {asking && (
        <SettingsSubdialog label={mode === 'edit' ? '删除自动任务' : '清空草稿'} width={420} top={270} className="small centered" onClose={() => setAsking(false)} footer={<>
          <Button data-autofocus onClick={() => setAsking(false)}>取消</Button>
          <Button variant="danger" disabled={busy} onClick={(event) => {
            if (isRepeatedClick(event)) return
            setAsking(false)
            if (mode === 'edit') props.onRemove()
            else props.onClear()
          }}>{mode === 'edit' ? '删除' : '清空'}</Button>
        </>}>
          <h2>{mode === 'edit' ? '删除自动任务？' : '清空草稿？'}</h2>
          {mode === 'edit'
            ? <p style={{ overflowWrap: 'anywhere' }}>“{savedTitle}”将不再自动执行，任务内容和执行时间会一起删除。{props.changed && '未保存的修改也会丢失。'}</p>
            : <p>草稿里的任务名称、任务内容和执行设置都会清空，无法恢复。</p>}
        </SettingsSubdialog>
      )}
    </Dialog>
  )
}
