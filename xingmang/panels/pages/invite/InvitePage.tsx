import { useEffect, useRef, useState, type ReactNode } from 'react'
import wordmark from '../../assets/brand/wordmark-white.svg'
import skyDay from '../../assets/login/login_day.jpg'
import skyNight from '../../assets/login/login_night.jpg'
import { Avatar } from '../../ui/Avatar'
import { BackButton, type BackTarget } from '../../ui/BackButton'
import { Button, IconButton } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import { ScrollArea } from '../../ui/ScrollArea'
import { sceneImages } from '../home/scene-images'
import { backgroundPicture, defaultInviteText, drawInviteImage, findUploadProblem, inviteBackgrounds, inviteTextLimit, qrPath, uploadTypes, type InviteBackground } from './invite-image'
import { InviteFlock } from './InviteFlock'
import { canTransfer, formatReward, transferButtonLabel } from './reward'
import { TransferDialog } from './TransferDialog'
import type { InviteState, InviteSummary, TransferOutcome, TransferRequest } from './types'
import './invite.css'

export interface InvitePageProps {
  back: BackTarget
  dark: boolean
  name: string
  avatarUrl?: string
  balance: number | null
  state: InviteState
  /** 人数比上次来看时多了，最后那只鸟飞进来。 */
  justJoined?: boolean
  initialBackground?: InviteBackground
  initialText?: string
  initialTransfer?: { text?: string; error?: string }
  onCopyCode(): void
  onCopyLink(): void
  onCopyImage(image: Blob): Promise<void>
  onSaveImage(image: Blob): Promise<void>
  /** 图片没画出来、没复制成、没保存成，或者选的文件不是图片。 */
  onImageFailed(message: string): void
  onTransfer(request: TransferRequest): Promise<TransferOutcome>
  /** 转入的请求抛错：弹窗已经关掉，这里提示客户核对余额，并重新读取。 */
  onTransferLost(): void
  onReload(): void
}

export const imageNotCopied = '图片没有复制成功，请重试'
export const imageNotSaved = '图片没有保存成功，请重试'

const emptySummary: InviteSummary = {
  code: null, qr: null, rebatePercent: null, invitedCount: 0, availableReward: 0, totalReward: 0, records: null, transferAllOnly: false,
}

function rules(rebatePercent: number | null): ReadonlyArray<{ icon: IconName; title: string; text: string }> {
  return [
    { icon: 'link', title: '好友注册', text: '通过链接注册，或注册时填写邀请码' },
    { icon: 'wallet', title: '好友充值', text: rebatePercent === null ? '每笔充值到账后计入返利' : `每笔充值到账后，按 ${rebatePercent}% 计入返利` },
    { icon: 'arrow-right-left', title: '转入余额', text: '可用于对话、图片等全部功能' },
  ]
}

function RewardCard({ state, summary, onTransfer, onReload }: { state: InviteState; summary: InviteSummary; onTransfer(): void; onReload(): void }) {
  const ready = state.status === 'ready'
  const value = (text: string): ReactNode => ready ? text : '—'
  return (
    <section className="invite-reward" aria-label="返利" aria-busy={state.status === 'loading'}>
      <div className="invite-available">
        <span><small>可用返利</small><b className={ready && canTransfer(summary) ? undefined : 'invite-nothing'}>{value(formatReward(summary.availableReward))}</b></span>
        {state.status === 'failed'
          ? <Button onClick={onReload}><Icon name="refresh-cw" size={16} />重新读取</Button>
          : ready && <Button variant={canTransfer(summary) ? 'primary' : 'plain'} disabled={!canTransfer(summary)} onClick={onTransfer}>{transferButtonLabel(summary)}</Button>}
      </div>
      {state.status === 'failed' && <p role="alert">{state.message?.trim() || '暂时读不到邀请数据，请稍后再试'}</p>}
      <div className="invite-totals">
        <span><small>已邀请</small><b>{value(`${summary.invitedCount} 人`)}</b></span>
        <i />
        <span><small>累计返利</small><b>{value(formatReward(summary.totalReward))}</b></span>
      </div>
      {summary.records?.length
        ? (
          <>
            <b className="invite-label">邀请记录</b>
            <ul className="invite-records">
              {summary.records.map((record) => (
                <li key={record.id}><span><b>{record.account}</b>{record.joinedLabel && <small>{record.joinedLabel}</small>}</span><em>+{formatReward(record.earned)}</em></li>
              ))}
            </ul>
          </>
        )
        : (
          <>
            <b className="invite-label">返利规则</b>
            <ol className="invite-rules">
              {rules(summary.rebatePercent).map(({ icon, title, text }) => (
                <li key={title}><span><Icon name={icon} size={18} /></span><div><b>{title}</b><small>{text}</small></div></li>
              ))}
            </ol>
          </>
        )}
    </section>
  )
}

export function InvitePage(props: InvitePageProps) {
  const { state, name, avatarUrl, dark } = props
  const summary = state.status === 'ready' ? state.summary : emptySummary
  const { code, qr, rebatePercent } = summary
  const [background, setBackground] = useState<InviteBackground>(props.initialBackground ?? { kind: 'scene', id: 'origami-birds' })
  const [text, setText] = useState(props.initialText ?? defaultInviteText)
  const [transferOpen, setTransferOpen] = useState(props.initialTransfer !== undefined)
  const [working, setWorking] = useState(false)
  const upload = useRef<HTMLInputElement>(null)
  const customUrl = background.kind === 'custom' ? background.url : undefined
  useEffect(() => () => { if (customUrl) URL.revokeObjectURL(customUrl) }, [customUrl])

  const picture = backgroundPicture(background)
  const canShare = code !== null && qr !== null && !working

  async function shareImage(send: (image: Blob) => Promise<void>, failedText: string) {
    if (code === null || qr === null || working) return
    setWorking(true)
    let problem = '图片生成失败，请重试'
    try {
      const image = await drawInviteImage({ background, text, name, avatarUrl, code, qr })
      problem = failedText
      await send(image)
    } catch {
      props.onImageFailed(problem)
    } finally {
      setWorking(false)
    }
  }

  function chooseFile(file: File | undefined) {
    if (!file) return
    const problem = findUploadProblem(file)
    if (problem) props.onImageFailed(problem)
    else setBackground({ kind: 'custom', url: URL.createObjectURL(file) })
  }

  return (
    <div className="invite-page">
      <ScrollArea>
        <div className="invite-sky" style={{ backgroundImage: `radial-gradient(620px 300px at 0 20%, #0a2c6573, #0a2c6500), url("${dark ? skyNight : skyDay}")`, backgroundPosition: `0 0, 50% ${dark ? 70 : 64}%` }} />
        <div className="invite-back"><BackButton {...props.back} /></div>
        <InviteFlock invitedCount={summary.invitedCount} justJoined={props.justJoined} />
        <header className="invite-header">
          <h1>邀请好友</h1>
          <p>{rebatePercent === null ? '好友充值后，您可获得返利' : `好友充值后，您可获得 ${rebatePercent}% 返利`}</p>
          <div>
            <span className="invite-code"><small>邀请码</small><b>{code ?? '—'}</b><IconButton icon="copy" iconSize={16} label="复制邀请码" disabled={code === null} onClick={props.onCopyCode} /></span>
            <Button className="invite-link" disabled={code === null} onClick={props.onCopyLink}><Icon name="link" size={17} />复制邀请链接</Button>
          </div>
        </header>
        <div className="invite-cards">
          <section className="invite-picture" aria-label="邀请图片">
            <div className="invite-card" style={{ backgroundImage: `linear-gradient(#0a2c6540, #0a2c6500 46%), url("${picture.url}")`, backgroundPosition: `0 0, ${picture.focusPercent}% 50%` }}>
              <img className="invite-wordmark" src={wordmark} height={25} alt="星芒 AI" />
              <b className="invite-slogan">{text || '\u00a0'}</b>
              <div className="invite-contact">
                <span>
                  <span><Avatar name={name} size={30} imageUrl={avatarUrl} /><b>{name}</b></span>
                  <small>邀请您使用星芒 AI</small>
                  <em>邀请码 {code ?? '—'}</em>
                </span>
                {qr
                  ? <svg width={92} height={92} viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label="邀请链接二维码" shapeRendering="crispEdges"><path fill="#14284a" d={qrPath(qr)} /></svg>
                  : <i className="invite-no-qr" />}
              </div>
            </div>
            <div className="invite-editor">
              <h2>邀请图片</h2>
              <span className="invite-label">背景</span>
              <div className="invite-backgrounds" role="radiogroup" aria-label="背景">
                {inviteBackgrounds.map(({ id, label }) => (
                  <button key={id} type="button" role="radio" aria-checked={background.kind === 'scene' && background.id === id} aria-label={label} title={label} style={{ backgroundImage: `url("${sceneImages[id].dayThumbnail}")` }} onClick={() => setBackground({ kind: 'scene', id })} />
                ))}
                <button type="button" className={customUrl ? undefined : 'invite-upload'} role={customUrl ? 'radio' : undefined} aria-checked={customUrl ? true : undefined} title="上传图片" aria-label="上传图片" style={customUrl ? { backgroundImage: `url("${customUrl}")` } : undefined} onClick={() => upload.current?.click()}>
                  {!customUrl && <Icon name="plus" size={20} />}
                </button>
                <input ref={upload} type="file" hidden accept={uploadTypes.join(',')} onChange={(event) => { chooseFile(event.target.files?.[0]); event.target.value = '' }} />
              </div>
              <span className="invite-label">文字</span>
              <label className="invite-input">
                <input maxLength={inviteTextLimit} aria-label="图片上的文字" value={text} onChange={(event) => setText(event.target.value)} />
                <span>{text.length}/{inviteTextLimit}</span>
              </label>
              <span className="xm-spacer" />
              <div className="invite-actions">
                <Button variant="primary" disabled={!canShare} onClick={() => void shareImage(props.onCopyImage, imageNotCopied)}><Icon name="copy" size={17} />复制图片</Button>
                <Button disabled={!canShare} onClick={() => void shareImage(props.onSaveImage, imageNotSaved)}><Icon name="download" size={17} />保存</Button>
              </div>
            </div>
          </section>
          <RewardCard state={state} summary={summary} onTransfer={() => setTransferOpen(true)} onReload={props.onReload} />
        </div>
      </ScrollArea>
      {transferOpen && state.status === 'ready' && (
        <TransferDialog
          summary={summary}
          balance={props.balance}
          initialText={props.initialTransfer?.text}
          initialError={props.initialTransfer?.error}
          onTransfer={props.onTransfer}
          onLost={() => {
            setTransferOpen(false)
            props.onTransferLost()
          }}
          onClose={() => setTransferOpen(false)}
        />
      )}
    </div>
  )
}
