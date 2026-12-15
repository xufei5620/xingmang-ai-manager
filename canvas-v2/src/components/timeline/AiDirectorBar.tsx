import { useState } from 'react'
import { Clapperboard, Film, ShieldAlert, Sparkles, X } from 'lucide-react'
import { DIRECTOR_SCRIPT_TEMPLATES } from '../../timeline/director-storyboard'
import { formatCanvasDateTime, type DirectorPanelInset, type TimelineAspectRatio } from './timeline-dock-types'

export interface AiDirectorTemplate {
  id: string
  label: string
  idea: string
  aspectRatio: TimelineAspectRatio
}

export interface AiDirectorPlanRequest {
  idea: string
  aspectRatio: TimelineAspectRatio
  templateId?: string
}

export interface AiDirectorPlannedShot {
  id: string
  title: string
  prompt: string
  durationSeconds: number
  caption?: string
  camera?: string
}

export interface AiDirectorBarProps {
  open: boolean
  busy?: boolean
  dramaGateBlocked?: boolean
  dramaGateReason?: string
  plannedShots?: readonly AiDirectorPlannedShot[]
  lastGeneratedAt?: string
  errorMessage?: string
  onClose: () => void
  onConfirmPlan: (request: AiDirectorPlanRequest) => void
  onApplyToCanvas?: (shots: readonly AiDirectorPlannedShot[]) => void
  /** Set by the dock so the panel never covers its toolbar; see resolveDirectorPanelInset. */
  inset?: DirectorPanelInset
}

// 面板上列的模板就是 buildDirectorStoryboardPlan 认得的那几套：以前这里另写了四个编号对不上的「快捷模板」，
// 点了只是把一句话填进输入框，再被拆开套固定句式，客户选的模板其实没用上。
export const aiDirectorScriptTemplates: readonly AiDirectorTemplate[] = DIRECTOR_SCRIPT_TEMPLATES.map((template) => ({
  id: template.id,
  label: template.title,
  idea: template.summary,
  aspectRatio: template.aspectRatio,
}))

const directorAspectOptions: readonly TimelineAspectRatio[] = ['16:9', '9:16', '1:1']

/**
 * 分镜模板侧栏：选一套模板或写一句话，在本机按模板拼出 4 个镜头的分镜节点和底部的动态分镜，不调用任何模型、不扣费。
 * 镜头数、每个镜头的时长、字幕都由模板定（buildDirectorStoryboardPlan 不收这几项），所以面板上不给可选项，只写明。
 * 尊重 drama-gate（G3），门禁关闭时明确禁用并展示原因。
 */
export function AiDirectorBar({
  open,
  busy = false,
  dramaGateBlocked = false,
  dramaGateReason,
  plannedShots = [],
  lastGeneratedAt,
  errorMessage,
  onClose,
  onConfirmPlan,
  onApplyToCanvas,
  inset,
}: AiDirectorBarProps) {
  const [idea, setIdea] = useState('')
  const [aspectRatio, setAspectRatio] = useState<TimelineAspectRatio>('16:9')
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | undefined>(undefined)

  if (!open) return null

  const cleanedIdea = idea.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim()
  const canGenerate = !busy && !dramaGateBlocked && cleanedIdea.length > 0

  function applyTemplate(template: AiDirectorTemplate): void {
    setIdea(template.idea)
    setAspectRatio(template.aspectRatio)
    setSelectedTemplateId(template.id)
  }

  function handleGenerate(): void {
    if (!canGenerate) return
    onConfirmPlan({
      idea: cleanedIdea,
      aspectRatio,
      ...(selectedTemplateId ? { templateId: selectedTemplateId } : {}),
    })
  }

  return (
    <aside
      className="tl-director-bar"
      style={inset && { top: inset.top, bottom: inset.bottom }}
      data-testid="ai-director-bar"
      aria-label="分镜模板"
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header className="tl-director-head">
        <span className="tl-director-title">
          <Clapperboard size={15} />
          <strong>分镜模板</strong>
          <small>按模板生成动态分镜</small>
        </span>
        <button
          type="button"
          className="tl-icon-btn"
          aria-label="收起分镜模板"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>

      <div className="tl-director-body">
        {dramaGateBlocked && (
          <div className="tl-director-gate" role="alert" data-testid="ai-director-gate-blocked">
            <ShieldAlert size={14} />
            <span>{dramaGateReason ?? '当前版本暂不支持分镜模板。'}</span>
          </div>
        )}

        <div className="tl-director-templates">
          <span className="tl-director-section-label">剧本模板</span>
          <div className="tl-director-template-list">
            {aiDirectorScriptTemplates.map((template) => (
              <button
                key={template.id}
                type="button"
                className={`tl-chip-btn${selectedTemplateId === template.id ? ' is-active' : ''}`}
                disabled={busy || dramaGateBlocked}
                onClick={() => applyTemplate(template)}
              >
                {template.label}
              </button>
            ))}
          </div>
        </div>

        <label className="tl-field">
          <span>一句话创意构想（{cleanedIdea.length}/2000）</span>
          <textarea
            rows={4}
            maxLength={2000}
            placeholder="描述故事主题、画面风格与情绪节奏，例如：雨夜书店里流浪猫与店主的温暖相遇"
            value={idea}
            disabled={busy || dramaGateBlocked}
            onChange={(event) => {
              setIdea(event.target.value)
              // 改了模板填进来的那句，就按客户自己写的这句来拼，不再套原来那套模板。
              setSelectedTemplateId(undefined)
            }}
          />
        </label>

        <label className="tl-field">
          <span>画面比例</span>
          <select
            value={aspectRatio}
            disabled={busy || dramaGateBlocked}
            onChange={(event) => setAspectRatio(event.target.value as TimelineAspectRatio)}
          >
            {directorAspectOptions.map((ratio) => (
              <option key={ratio} value={ratio}>{ratio}</option>
            ))}
          </select>
        </label>

        <p className="tl-director-note" data-testid="ai-director-note">按模板生成 4 个镜头，含字幕。不调用模型，不扣费。</p>

        {errorMessage && (
          <p className="tl-director-error" role="alert">{errorMessage}</p>
        )}

        <button
          type="button"
          className="tl-primary-btn tl-director-submit"
          data-testid="ai-director-generate-btn"
          disabled={!canGenerate}
          onClick={handleGenerate}
        >
          <Sparkles size={14} />
          <span>{busy ? '正在生成分镜…' : '生成分镜'}</span>
        </button>

        {plannedShots.length > 0 && (
          <div className="tl-director-shots" data-testid="ai-director-shots">
            <div className="tl-director-shots-head">
              <span className="tl-director-section-label">
                <Film size={12} /> 已规划 {plannedShots.length} 个分镜
              </span>
              {lastGeneratedAt && <small>{formatCanvasDateTime(lastGeneratedAt)}</small>}
            </div>
            <ol className="tl-director-shot-list">
              {plannedShots.map((shot, index) => (
                <li key={shot.id}>
                  <div className="tl-director-shot-meta">
                    <strong>镜 {index + 1} · {shot.title}</strong>
                    <span>{shot.durationSeconds}s</span>
                  </div>
                  <p>{shot.prompt}</p>
                  {shot.caption && <small>字幕：{shot.caption}</small>}
                </li>
              ))}
            </ol>
            {onApplyToCanvas && (
              <button
                type="button"
                className="tl-primary-btn tl-director-submit"
                data-testid="ai-director-apply-btn"
                onClick={() => onApplyToCanvas(plannedShots)}
              >
                <span>铺入画布和时间轴</span>
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
