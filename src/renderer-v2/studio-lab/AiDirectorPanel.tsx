import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Film,
  FolderKanban,
  Image as ImageIcon,
  Music,
  Play,
  Plus,
  ShieldCheck,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react'
import { DIRECTOR_TEMPLATES } from './mock-data'
import { getArtThumbnailUrl } from './frame-renderer'
import type { AssetKind, DirectorTemplate, LibraryAsset } from './types'

export interface AiDirectorPanelProps {
  collapsed: boolean
  onToggleCollapse: () => void
  balanceUsd: number
  assets: LibraryAsset[]
  onConfirmDirectorRun: (template: DirectorTemplate, customPrompt: string, freeAnimaticOnly: boolean) => void
  onAddAssetToCanvas: (asset: LibraryAsset) => void
  onAddAssetToTimeline: (asset: LibraryAsset) => void
  onApplyBgmAsset: (asset: LibraryAsset) => void
}

export function AiDirectorPanel({
  collapsed,
  onToggleCollapse,
  balanceUsd,
  assets,
  onConfirmDirectorRun,
  onAddAssetToCanvas,
  onAddAssetToTimeline,
  onApplyBgmAsset,
}: AiDirectorPanelProps) {
  const [activeTab, setActiveTab] = useState<'director' | 'library'>('director')
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(DIRECTOR_TEMPLATES[0].id)
  const [promptText, setPromptText] = useState<string>(DIRECTOR_TEMPLATES[0].prompt)
  const [autoAssembleAnimatic, setAutoAssembleAnimatic] = useState(true)
  const [preflightOpen, setPreflightOpen] = useState(false)
  const [assetFilter, setAssetFilter] = useState<AssetKind>('video')

  const selectedTemplate = useMemo(() => {
    return DIRECTOR_TEMPLATES.find((item) => item.id === selectedTemplateId) ?? DIRECTOR_TEMPLATES[0]
  }, [selectedTemplateId])

  const filteredAssets = useMemo(() => {
    return assets.filter((item) => item.kind === assetFilter)
  }, [assets, assetFilter])

  const estimatedTotal = Number((selectedTemplate.shots.length * selectedTemplate.unitCostUsd).toFixed(2))

  useEffect(() => {
    if (!preflightOpen) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setPreflightOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [preflightOpen])

  const preflightModal =
    preflightOpen && typeof document !== 'undefined'
      ? createPortal(
          <div className="modal-backdrop" role="presentation" onMouseDown={() => setPreflightOpen(false)}>
            <div
              className="preflight-modal"
              role="dialog"
              aria-modal="true"
              aria-label="生成前费用透明预检"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <div className="modal-head">
                <div className="modal-head-copy">
                  <div className="modal-title-row">
                    <ShieldCheck size={16} />
                    <h2>生成前费用透明预检</h2>
                    <span className="free-badge">每镜单独计费</span>
                  </div>
                  <p>已选模板《{selectedTemplate.name}》，确认后将自动新增画布分镜并组装底部时间轴。</p>
                </div>
                <button
                  type="button"
                  className="icon-btn-xs"
                  onClick={() => setPreflightOpen(false)}
                  aria-label="关闭预检弹窗"
                >
                  <X size={16} />
                </button>
              </div>

              <div className="preflight-modal-body">
                <div className="preflight-rows">
                  <div className="preflight-row">
                    <span>新增分镜数量</span>
                    <strong className="mono-num">{selectedTemplate.shots.length} 镜</strong>
                  </div>
                  <div className="preflight-row">
                    <span>单镜云端渲染预估</span>
                    <strong className="mono-num">${selectedTemplate.unitCostUsd.toFixed(2)} / 镜</strong>
                  </div>
                  <div className="preflight-row">
                    <span>动态故事板预演与本地剪辑</span>
                    <strong className="mono-num is-free-text">$0.00 免费</strong>
                  </div>
                  <div className="preflight-row is-emphasis">
                    <span>直接云端出片预计总计</span>
                    <strong className="mono-num">${estimatedTotal.toFixed(2)}</strong>
                  </div>
                  <div className="preflight-row">
                    <span>当前账号可用余额</span>
                    <span className="mono-num">${balanceUsd.toFixed(2)}</span>
                  </div>
                </div>

                <div className="preflight-shots-preview">
                  <span className="preflight-shots-label">即将生成的 {selectedTemplate.shots.length} 个分镜：</span>
                  <ul>
                    {selectedTemplate.shots.map((shot) => (
                      <li key={shot.shotCode}>
                        <span className="mono-num">{shot.shotCode}</span>
                        <strong>{shot.title}</strong>
                        <em className="mono-num">{shot.duration.toFixed(1)}s</em>
                      </li>
                    ))}
                  </ul>
                </div>

                <p className="preflight-note">
                  推荐先点左侧「免费动态故事板」零成本预演镜头节奏、字幕与构图，满意后再按单镜云端渲染出片。
                </p>
              </div>

              <div className="preflight-modal-foot">
                <button
                  type="button"
                  className="preflight-btn-primary"
                  onClick={() => {
                    onConfirmDirectorRun(selectedTemplate, promptText, true)
                    setPreflightOpen(false)
                  }}
                >
                  <Clapperboard size={14} />
                  <span>先生成免费动态故事板（$0.00）</span>
                </button>
                <button
                  type="button"
                  className="preflight-btn-secondary"
                  onClick={() => {
                    onConfirmDirectorRun(selectedTemplate, promptText, false)
                    setPreflightOpen(false)
                  }}
                >
                  <span>确认并直接云端出片（预估 ${estimatedTotal.toFixed(2)}）</span>
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )
      : null

  function handleSelectTemplate(template: DirectorTemplate) {
    setSelectedTemplateId(template.id)
    setPromptText(template.prompt)
  }

  if (collapsed) {
    return (
      <aside className="director-rail is-collapsed" aria-label="AI 导演与素材库（已收起）">
        <button
          type="button"
          className="rail-expand-btn"
          onClick={onToggleCollapse}
          title="展开 AI 导演与素材库"
        >
          <ChevronRight size={15} />
        </button>
        <button
          type="button"
          className={`rail-mini-tab ${activeTab === 'director' ? 'is-active' : ''}`}
          onClick={() => {
            setActiveTab('director')
            onToggleCollapse()
          }}
          title="AI 导演"
        >
          <Wand2 size={15} />
          <span>导演</span>
        </button>
        <button
          type="button"
          className={`rail-mini-tab ${activeTab === 'library' ? 'is-active' : ''}`}
          onClick={() => {
            setActiveTab('library')
            onToggleCollapse()
          }}
          title="作品与素材库"
        >
          <FolderKanban size={15} />
          <span>素材</span>
        </button>
      </aside>
    )
  }

  return (
    <aside className="director-rail" aria-label="AI 导演与作品素材库">
      <div className="director-head">
        <div className="director-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'director'}
            className={`director-tab ${activeTab === 'director' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('director')}
          >
            <Wand2 size={13} />
            <span>AI 导演</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'library'}
            className={`director-tab ${activeTab === 'library' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('library')}
          >
            <FolderKanban size={13} />
            <span>作品与素材库</span>
          </button>
        </div>
        <button
          type="button"
          className="icon-btn-xs"
          onClick={onToggleCollapse}
          title="收起左侧栏腾出更大空间"
          aria-label="收起左侧栏"
        >
          <ChevronLeft size={15} />
        </button>
      </div>

      {activeTab === 'director' ? (
        <div className="director-body">
          <div className="director-section">
            <div className="section-label-row">
              <label htmlFor="director-prompt-input">一句话构想或分镜剧本</label>
              <span className="section-hint">零门槛成片</span>
            </div>
            <textarea
              id="director-prompt-input"
              className="director-textarea"
              rows={4}
              value={promptText}
              onChange={(event) => setPromptText(event.target.value)}
              placeholder="描述你想拍的画面、角色与情绪，例如：雨夜橘猫穿过暖黄巷口回到亮灯的家…"
            />
          </div>

          <div className="director-section">
            <div className="section-label-row">
              <span>快捷剧本模板</span>
              <span className="section-hint">一键套用</span>
            </div>
            <div className="template-list">
              {DIRECTOR_TEMPLATES.map((tpl) => {
                const active = tpl.id === selectedTemplate.id
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    className={`template-card ${active ? 'is-active' : ''}`}
                    onClick={() => handleSelectTemplate(tpl)}
                  >
                    <div className="template-card-top">
                      <strong>{tpl.name}</strong>
                      <span className="template-badge">{tpl.badge}</span>
                    </div>
                    <p>{tpl.toneSummary}</p>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="director-option-box">
            <label className="director-check-row">
              <input
                type="checkbox"
                checked={autoAssembleAnimatic}
                onChange={(event) => setAutoAssembleAnimatic(event.target.checked)}
              />
              <span>自动在底部组装免费动态故事板，确认即可播放预演字幕与节奏</span>
            </label>
          </div>

          <button
            type="button"
            className="director-submit-btn"
            onClick={() => setPreflightOpen(true)}
          >
            <Sparkles size={14} />
            <span>生成分镜（费用预检）</span>
          </button>
        </div>
      ) : (
        <div className="library-body">
          <div className="asset-filter-row" role="tablist" aria-label="素材类别过滤">
            <button
              type="button"
              role="tab"
              aria-selected={assetFilter === 'video'}
              className={`asset-filter-pill ${assetFilter === 'video' ? 'is-active' : ''}`}
              onClick={() => setAssetFilter('video')}
            >
              <Film size={12} />
              <span>视频</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={assetFilter === 'image'}
              className={`asset-filter-pill ${assetFilter === 'image' ? 'is-active' : ''}`}
              onClick={() => setAssetFilter('image')}
            >
              <ImageIcon size={12} />
              <span>图片</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={assetFilter === 'audio'}
              className={`asset-filter-pill ${assetFilter === 'audio' ? 'is-active' : ''}`}
              onClick={() => setAssetFilter('audio')}
            >
              <Music size={12} />
              <span>音频</span>
            </button>
          </div>

          <div className="asset-grid">
            {filteredAssets.map((asset) => {
              const thumb = getArtThumbnailUrl(asset.artId, 0, 1.8, 220, 124)
              return (
                <article key={asset.id} className="asset-card">
                  <div className="asset-thumb-wrap">
                    {asset.kind === 'audio' ? (
                      <div className="asset-audio-cover">
                        <Music size={18} />
                        <div className="asset-mini-bars" aria-hidden="true">
                          <span style={{ height: '38%' }} />
                          <span style={{ height: '78%' }} />
                          <span style={{ height: '55%' }} />
                          <span style={{ height: '92%' }} />
                          <span style={{ height: '48%' }} />
                          <span style={{ height: '70%' }} />
                          <span style={{ height: '36%' }} />
                        </div>
                      </div>
                    ) : (
                      <img className="asset-thumb-img" src={thumb} alt={asset.title} />
                    )}
                    <span className="asset-corner-tag">{asset.tag}</span>
                    {asset.duration ? (
                      <span className="asset-duration-tag mono-num">{asset.duration.toFixed(1)}s</span>
                    ) : null}

                    <div className="asset-hover-bar">
                      {asset.kind === 'audio' ? (
                        <button
                          type="button"
                          className="asset-action-btn is-gold"
                          onClick={() => onApplyBgmAsset(asset)}
                        >
                          <Play size={11} />
                          <span>设为当前配乐 · 免费</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="asset-action-btn"
                            onClick={() => onAddAssetToCanvas(asset)}
                          >
                            <Plus size={11} />
                            <span>加入画布</span>
                          </button>
                          <button
                            type="button"
                            className="asset-action-btn is-gold"
                            onClick={() => onAddAssetToTimeline(asset)}
                          >
                            <Film size={11} />
                            <span>直接入轨 · 免费</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="asset-meta">
                    <strong title={asset.title}>{asset.title}</strong>
                    <span>{asset.subtitle}</span>
                  </div>
                </article>
              )
            })}
          </div>
        </div>
      )}
      {preflightModal}
    </aside>
  )
}
