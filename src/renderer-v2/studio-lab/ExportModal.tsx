import { useEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  Cpu,
  Download,
  Film,
  FolderCheck,
  Music,
  ShieldCheck,
  Subtitles,
  X,
} from 'lucide-react'
import { renderMonitorFrame } from './frame-renderer'
import { formatShortDuration, getActiveTake, getSequenceTotalDuration } from './mock-data'
import type { AspectRatio, SequenceTrackData } from './types'

export interface ExportModalProps {
  open: boolean
  projectTitle: string
  sequence: SequenceTrackData
  onClose: () => void
}

type ExportPhase = 'config' | 'running' | 'done'

interface ExportStageSpec {
  id: string
  label: string
  detail: string
  threshold: number
}

const EXPORT_STAGES: ExportStageSpec[] = [
  { id: 'read', label: '读取分片', detail: '校验本地视频片段索引、转场参数与音轨采样率', threshold: 26 },
  { id: 'render', label: '渲染帧与字幕', detail: '逐帧合成画面滤镜、接缝转场与自适应安全区字幕', threshold: 82 },
  { id: 'mux', label: '写入成片', detail: '混录原声与配乐片尾淡出斜坡，封装本机 MP4 成片', threshold: 100 },
]

export function ExportModal({ open, projectTitle, sequence, onClose }: ExportModalProps) {
  const [aspect, setAspect] = useState<AspectRatio>(sequence.aspect)
  const [resolution, setResolution] = useState<'720p' | '1080p'>('1080p')
  const [burnSubtitles, setBurnSubtitles] = useState(true)
  const [mixBgm, setMixBgm] = useState(true)
  const [phase, setPhase] = useState<ExportPhase>('config')
  const [progress, setProgress] = useState(0)
  const [completedAt, setCompletedAt] = useState('')
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null)

  const totalDuration = useMemo(() => getSequenceTotalDuration(sequence.clips), [sequence.clips])
  const totalFrames = Math.max(24, Math.round(totalDuration * 24))

  useEffect(() => {
    if (open) {
      setAspect(sequence.aspect)
      setPhase('config')
      setProgress(0)
    }
  }, [open, sequence.aspect])

  useEffect(() => {
    if (!open || phase !== 'running') return
    const timer = window.setInterval(() => {
      setProgress((prev) => {
        const next = Math.min(100, prev + (prev < 26 ? 5.5 : prev < 82 ? 3.8 : 6.2))
        if (next >= 100) {
          window.clearInterval(timer)
          setCompletedAt(new Date().toLocaleString('zh-CN', { hour12: false }))
          setPhase('done')
        }
        return next
      })
    }, 95)
    return () => window.clearInterval(timer)
  }, [open, phase])

  useEffect(() => {
    if (!open || (phase !== 'running' && phase !== 'done')) return
    const canvas = previewCanvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const w = aspect === '9:16' ? 180 : 320
    const h = aspect === '9:16' ? 320 : 180
    canvas.width = w
    canvas.height = h

    const clips = sequence.clips
    if (!clips.length) return
    const clipIdx = Math.min(clips.length - 1, Math.floor((progress / 100) * clips.length))
    const clip = clips[clipIdx]
    const take = getActiveTake(clip.takes, clip.activeTakeId)

    renderMonitorFrame(ctx, w, h, {
      artId: clip.artId,
      variantIndex: take.variantIndex,
      localTime: ((progress % 25) / 25) * take.duration,
      duration: take.duration,
      aspect,
      subtitle: burnSubtitles ? clip.subtitle : undefined,
      subtitlePosition: sequence.subtitlePosition,
      isAnimatic: clip.isAnimatic,
    })
  }, [aspect, burnSubtitles, open, phase, progress, sequence.clips, sequence.subtitlePosition])

  if (!open) return null

  const activeStageIndex = progress < 26 ? 0 : progress < 82 ? 1 : 2
  const renderedFrames = Math.min(totalFrames, Math.round((progress / 100) * totalFrames))
  const estimatedSizeMb = Number((totalDuration * (resolution === '1080p' ? 1.42 : 0.78)).toFixed(1))
  const outputFileName = `${projectTitle.replace(/\s+/g, '_')}_${aspect.replace(':', 'x')}_${resolution}.mp4`

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="export-modal"
        role="dialog"
        aria-modal="true"
        aria-label="本机免费导出 MP4"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-head">
          <div className="modal-head-copy">
            <div className="modal-title-row">
              <Film size={16} />
              <h2>本机免费导出 MP4</h2>
              <span className="free-badge">$0.00 本机合成</span>
            </div>
            <p>使用本机硬件编码流式合成成片，绝不消耗账号云端余额。</p>
          </div>
          <button type="button" className="icon-btn-xs" onClick={onClose} aria-label="关闭导出弹窗">
            <X size={16} />
          </button>
        </div>

        {phase === 'config' ? (
          <div className="export-config-body">
            <div className="export-field-group">
              <span className="export-field-label">画幅比例</span>
              <div className="export-choice-row">
                <button
                  type="button"
                  className={`export-choice-card ${aspect === '16:9' ? 'is-active' : ''}`}
                  onClick={() => setAspect('16:9')}
                >
                  <strong>16:9 横屏电影</strong>
                  <span>适合 B 站、视频号横屏与桌面演示</span>
                </button>
                <button
                  type="button"
                  className={`export-choice-card ${aspect === '9:16' ? 'is-active' : ''}`}
                  onClick={() => setAspect('9:16')}
                >
                  <strong>9:16 竖屏短片</strong>
                  <span>自动适配竖屏安全区并上移字幕</span>
                </button>
              </div>
            </div>

            <div className="export-field-group">
              <span className="export-field-label">清晰度规格</span>
              <div className="export-choice-row">
                <button
                  type="button"
                  className={`export-choice-card ${resolution === '720p' ? 'is-active' : ''}`}
                  onClick={() => setResolution('720p')}
                >
                  <strong>720p 高清快速</strong>
                  <span>体积更小，快速传群审片</span>
                </button>
                <button
                  type="button"
                  className={`export-choice-card ${resolution === '1080p' ? 'is-active' : ''}`}
                  onClick={() => setResolution('1080p')}
                >
                  <strong>1080p 超清交付</strong>
                  <span>保留完整电影质感与细腻雨丝细节</span>
                </button>
              </div>
            </div>

            <div className="export-switches">
              <label className="export-switch-row">
                <div className="export-switch-copy">
                  <Subtitles size={15} />
                  <div>
                    <strong>烧录时间轴字幕</strong>
                    <span>按当前「{sequence.subtitlePosition === 'top' ? '顶部' : sequence.subtitlePosition === 'center' ? '中间' : '底部'}」位置硬压进画面</span>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={burnSubtitles}
                  onChange={(event) => setBurnSubtitles(event.target.checked)}
                />
              </label>

              <label className="export-switch-row">
                <div className="export-switch-copy">
                  <Music size={15} />
                  <div>
                    <strong>配乐混音与片尾淡出</strong>
                    <span>混入《{sequence.bgmTitle}》并保留末尾 {sequence.bgmFadeOutSec.toFixed(1)}s 平滑淡出</span>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={mixBgm}
                  onChange={(event) => setMixBgm(event.target.checked)}
                />
              </label>
            </div>

            <div className="export-summary-bar">
              <div className="export-summary-meta">
                <Cpu size={14} />
                <span>
                  共 {sequence.clips.length} 镜 · 时长 {formatShortDuration(totalDuration)} · 预计体积约 {estimatedSizeMb} MB
                </span>
              </div>
              <span className="export-guard-pill">
                <ShieldCheck size={13} />
                <span>本机免费合成</span>
              </span>
            </div>

            <div className="modal-foot">
              <button type="button" className="btn-ghost" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="primary-export-btn"
                onClick={() => {
                  setProgress(2)
                  setPhase('running')
                }}
              >
                <Download size={14} />
                <span>开始本机合成导出</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="export-progress-body">
            <div className="export-live-box">
              <div className={`export-preview-frame is-${aspect === '9:16' ? 'vertical' : 'wide'}`}>
                <canvas ref={previewCanvasRef} />
              </div>

              <div className="export-stage-col">
                <div className="export-meter-top">
                  <strong>
                    {phase === 'done' ? '成片已写入本机目录' : EXPORT_STAGES[activeStageIndex].label}
                  </strong>
                  <span className="mono-num">{Math.round(progress)}%</span>
                </div>
                <div className="export-bar-track">
                  <div className="export-bar-fill" style={{ width: `${Math.min(100, progress)}%` }} />
                </div>
                <p className="export-live-stat mono-num">
                  已处理 {renderedFrames} / {totalFrames} 帧 · {aspect} · {resolution} · {burnSubtitles ? '含烧录字幕' : '无字幕'} · {mixBgm ? '含双轨混音' : '仅原声'}
                </p>

                <ol className="export-step-list">
                  {EXPORT_STAGES.map((stage, idx) => {
                    const done = phase === 'done' || progress >= stage.threshold
                    const active = phase === 'running' && idx === activeStageIndex
                    return (
                      <li key={stage.id} className={done ? 'is-done' : active ? 'is-active' : ''}>
                        <span className="export-step-dot" />
                        <div>
                          <strong>{stage.label}</strong>
                          <span>{stage.detail}</span>
                        </div>
                      </li>
                    )
                  })}
                </ol>
              </div>
            </div>

            {phase === 'done' ? (
              <div className="export-result-card">
                <div className="export-result-head">
                  <CheckCircle2 size={18} />
                  <div>
                    <strong>{outputFileName}</strong>
                    <span>完成于 {completedAt} · 体积 {estimatedSizeMb} MB · 本次费用 $0.00</span>
                  </div>
                </div>
                <div className="export-result-actions">
                  <button type="button" className="btn-ghost" onClick={() => setPhase('config')}>
                    调整规格再导一版
                  </button>
                  <button type="button" className="primary-export-btn" onClick={onClose}>
                    <FolderCheck size={14} />
                    <span>完成并返回工坊</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="modal-foot">
                <button type="button" className="btn-ghost" onClick={() => setPhase('config')}>
                  中止合成
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
