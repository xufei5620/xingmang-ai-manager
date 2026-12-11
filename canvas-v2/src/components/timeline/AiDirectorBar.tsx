import { useState } from 'react'
import { Check, Clapperboard, Film, ShieldAlert, Sparkles, X } from 'lucide-react'
import { formatCanvasDateTime, type TimelineAspectRatio } from './timeline-dock-types'

export interface AiDirectorTemplate {
  id: string
  label: string
  idea: string
  shotCount: number
  secondsPerShot: number
  aspectRatio: TimelineAspectRatio
}

export interface AiDirectorPlanRequest {
  idea: string
  shotCount: number
  secondsPerShot: number
  aspectRatio: TimelineAspectRatio
  includeCaptions: boolean
  templateId?: string
}

export interface AiDirectorQuoteSummary {
  /** 文本分镜单次预估费用（文案，如「约 $0.01」或「免费预演」）。 */
  storyboardCostText: string
  /** 后续整片实拍预估费用参考（此时不会立即扣费）。 */
  videoEstimateText?: string
  /** 当前余额参考（若有）。 */
  balanceText?: string
  /** 费用说明（向客户明确承诺生成 Animatic 预演不扣视频费用）。 */
  note?: string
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
  quote?: AiDirectorQuoteSummary
  plannedShots?: readonly AiDirectorPlannedShot[]
  lastGeneratedAt?: string
  errorMessage?: string
  onClose: () => void
  onRequestQuote?: (draft: AiDirectorPlanRequest) => void
  onConfirmPlan: (request: AiDirectorPlanRequest) => void
  onApplyToCanvas?: (shots: readonly AiDirectorPlannedShot[]) => void
}

export const aiDirectorScriptTemplates: readonly AiDirectorTemplate[] = [
  {
    id: 'product-30s',
    label: '30秒产品种草',
    idea: '一杯手冲咖啡在清晨阳光中缓缓注入玻璃杯，特写蒸汽与琥珀色液面，切至桌面轻松工作氛围，结尾定格品牌口号。',
    shotCount: 5,
    secondsPerShot: 6,
    aspectRatio: '9:16',
  },
  {
    id: 'story-60s',
    label: '60秒剧情短片',
    idea: '雨夜书店里一只流浪橘猫躲进旧书架，店主递来温热牛奶，第二天放晴后猫咪守在门口迎接第一位客人。',
    shotCount: 8,
    secondsPerShot: 6,
    aspectRatio: '16:9',
  },
  {
    id: 'mood-15s',
    label: '15秒情绪大片',
    idea: '海边公路黄昏逆光航拍，车窗掠过金色海浪，最后画面慢镜定格在海平线日落。',
    shotCount: 3,
    secondsPerShot: 5,
    aspectRatio: '16:9',
  },
  {
    id: 'dialogue-slice',
    label: '双人对话切片',
    idea: '咖啡馆窗边两位老友重逢，正反打镜头交替推进，从略显拘谨到相视大笑，暖色调电影质感。',
    shotCount: 4,
    secondsPerShot: 5,
    aspectRatio: '9:16',
  },
]

const directorAspectOptions: readonly TimelineAspectRatio[] = ['16:9', '9:16', '1:1']

/**
 * AI 导演可折叠侧栏：
 * - 一句话创意或快捷剧本模板 → 报价预检二次确认（严守 G1）→ 铺出分镜节点链 + 底部免费 Animatic 动态故事板预占位；
 * - 尊重 drama-gate（G3），门禁关闭时明确禁用并展示原因。
 */
export function AiDirectorBar({
  open,
  busy = false,
  dramaGateBlocked = false,
  dramaGateReason,
  quote,
  plannedShots = [],
  lastGeneratedAt,
  errorMessage,
  onClose,
  onRequestQuote,
  onConfirmPlan,
  onApplyToCanvas,
}: AiDirectorBarProps) {
  const [idea, setIdea] = useState('')
  const [shotCount, setShotCount] = useState(4)
  const [secondsPerShot, setSecondsPerShot] = useState(5)
  const [aspectRatio, setAspectRatio] = useState<TimelineAspectRatio>('16:9')
  const [includeCaptions, setIncludeCaptions] = useState(true)
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | undefined>(undefined)
  const [awaitingConfirm, setAwaitingConfirm] = useState(false)

  if (!open) return null

  const cleanedIdea = idea.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim()
  const canStartPreflight = !busy && !dramaGateBlocked && cleanedIdea.length > 0

  function buildRequest(): AiDirectorPlanRequest {
    return {
      idea: cleanedIdea,
      shotCount,
      secondsPerShot,
      aspectRatio,
      includeCaptions,
      ...(selectedTemplateId ? { templateId: selectedTemplateId } : {}),
    }
  }

  function applyTemplate(template: AiDirectorTemplate): void {
    setIdea(template.idea)
    setShotCount(template.shotCount)
    setSecondsPerShot(template.secondsPerShot)
    setAspectRatio(template.aspectRatio)
    setSelectedTemplateId(template.id)
    setAwaitingConfirm(false)
  }

  function handleOpenPreflight(): void {
    if (!canStartPreflight) return
    const draft = buildRequest()
    onRequestQuote?.(draft)
    setAwaitingConfirm(true)
  }

  function handleConfirmGenerate(): void {
    if (!canStartPreflight) return
    const draft = buildRequest()
    setAwaitingConfirm(false)
    onConfirmPlan(draft)
  }

  const totalPreviewSeconds = shotCount * secondsPerShot

  return (
    <aside
      className="tl-director-bar"
      data-testid="ai-director-bar"
      aria-label="AI 导演分镜编排"
      onKeyDown={(event) => event.stopPropagation()}
    >
      <header className="tl-director-head">
        <span className="tl-director-title">
          <Clapperboard size={15} />
          <strong>AI 导演</strong>
          <small>免费动态故事板预演</small>
        </span>
        <button
          type="button"
          className="tl-icon-btn"
          aria-label="收起 AI 导演栏"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </header>

      <div className="tl-director-body">
        {dramaGateBlocked && (
          <div className="tl-director-gate" role="alert" data-testid="ai-director-gate-blocked">
            <ShieldAlert size={14} />
            <span>{dramaGateReason ?? '当前账号或环境未开启 AI 导演分镜编排能力。'}</span>
          </div>
        )}

        <div className="tl-director-templates">
          <span className="tl-director-section-label">快捷剧本模板</span>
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
            placeholder="描述你的故事主题、画面风格与情绪节奏，例如：雨夜书店里流浪猫与店主的温暖相遇……"
            value={idea}
            disabled={busy || dramaGateBlocked}
            onChange={(event) => {
              setIdea(event.target.value)
              setAwaitingConfirm(false)
            }}
          />
        </label>

        <div className="tl-inspector-grid-2">
          <label className="tl-field">
            <span>画面比例</span>
            <select
              value={aspectRatio}
              disabled={busy || dramaGateBlocked}
              onChange={(event) => {
                setAspectRatio(event.target.value as TimelineAspectRatio)
                setAwaitingConfirm(false)
              }}
            >
              {directorAspectOptions.map((ratio) => (
                <option key={ratio} value={ratio}>{ratio}</option>
              ))}
            </select>
          </label>
          <label className="tl-field">
            <span>镜头数量</span>
            <select
              value={shotCount}
              disabled={busy || dramaGateBlocked}
              onChange={(event) => {
                setShotCount(Number(event.target.value))
                setAwaitingConfirm(false)
              }}
            >
              {[3, 4, 5, 6, 8, 10, 12].map((count) => (
                <option key={count} value={count}>{count} 个镜头</option>
              ))}
            </select>
          </label>
        </div>

        <div className="tl-inspector-grid-2">
          <label className="tl-field">
            <span>单镜时长</span>
            <select
              value={secondsPerShot}
              disabled={busy || dramaGateBlocked}
              onChange={(event) => {
                setSecondsPerShot(Number(event.target.value))
                setAwaitingConfirm(false)
              }}
            >
              {[3, 4, 5, 6, 8, 10].map((seconds) => (
                <option key={seconds} value={seconds}>{seconds} 秒</option>
              ))}
            </select>
          </label>
          <label className="tl-director-checkbox">
            <input
              type="checkbox"
              checked={includeCaptions}
              disabled={busy || dramaGateBlocked}
              onChange={(event) => setIncludeCaptions(event.target.checked)}
            />
            <span>自动写入字幕轨</span>
          </label>
        </div>

        {errorMessage && (
          <p className="tl-director-error" role="alert">{errorMessage}</p>
        )}

        {awaitingConfirm ? (
          <div className="tl-director-preflight" data-testid="ai-director-preflight">
            <strong>报价预检与扣费确认</strong>
            <ul>
              <li>本次文本分镜规划：{quote?.storyboardCostText ?? '按当前文字模型标准计费'}</li>
              <li>预计成片节奏：{shotCount} 镜 × {secondsPerShot} 秒 = {totalPreviewSeconds} 秒（{aspectRatio}）</li>
              {quote?.videoEstimateText && <li>后续实拍视频参考：{quote.videoEstimateText}</li>}
              {quote?.balanceText && <li>当前账号余额：{quote.balanceText}</li>}
            </ul>
            <small>
              {quote?.note ?? '确认后仅生成分镜节点与底部免费 Animatic 动态故事板预占位，不会立即扣视频生成费用。'}
            </small>
            <div className="tl-director-preflight-actions">
              <button
                type="button"
                className="tl-chip-btn"
                onClick={() => setAwaitingConfirm(false)}
              >
                返回修改
              </button>
              <button
                type="button"
                className="tl-primary-btn"
                data-testid="ai-director-confirm-btn"
                disabled={!canStartPreflight}
                onClick={handleConfirmGenerate}
              >
                <Check size={13} />
                <span>确认生成分镜与 Animatic 预览</span>
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="tl-primary-btn tl-director-submit"
            data-testid="ai-director-preflight-btn"
            disabled={!canStartPreflight}
            onClick={handleOpenPreflight}
          >
            <Sparkles size={14} />
            <span>{busy ? '正在编写分镜…' : '查看报价并生成分镜规划'}</span>
          </button>
        )}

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
                <span>铺入画布并填入免费 Animatic 时间轴</span>
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
