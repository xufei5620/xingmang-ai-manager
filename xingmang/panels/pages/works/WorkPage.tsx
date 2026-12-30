import type { ReactNode } from 'react'
import { PageHeader } from '../../app/PageHeader'
import emptyBird from '../../assets/illustrations/empty-bird.png'
import { AppTile } from '../../ui/AppTile'
import type { BackTarget } from '../../ui/BackButton'
import { Button } from '../../ui/controls'
import { Icon, type IconName } from '../../ui/Icon'
import './works.css'

export type WorkViewState =
  | { status: 'opening' }
  /** wantsInternet：网页里引用了网上的内容，在这里不会显示。 */
  | { status: 'open'; wantsInternet?: true }
  | { status: 'failed'; message: string }

export interface WorkPageProps {
  back: BackTarget
  title: string
  icon: IconName
  background: string
  state: WorkViewState
  /** 回到做它的那段对话。那段对话已经删了就不给。 */
  onContinue?(): void
  onSaveAs?(): void
  onReload(): void
  /** 作品的画面。正式版里是一块空地，主进程把隔离的那一层摆在它上面。 */
  children: ReactNode
}

export function WorkPage({ back, title, icon, background, state, onContinue, onSaveAs, onReload, children }: WorkPageProps) {
  return (
    <div className="works-page">
      <PageHeader back={back} media={<AppTile icon={icon} background={background} size={28} />} title={title}>
        {onContinue && <Button onClick={onContinue}><Icon name="message-circle" size={16} />继续编辑</Button>}
        {onSaveAs && state.status === 'open' && <Button onClick={onSaveAs}><Icon name="download" size={16} />另存为</Button>}
      </PageHeader>
      <div className="works-frame">
        {state.status !== 'failed' && children}
        {state.status === 'opening' && <div className="works-message" role="status"><span className="works-busy"><Icon name="loader-circle" size={22} /></span><span>正在打开</span></div>}
        {state.status === 'failed' && <div className="works-message" role="alert"><img src={emptyBird} height={150} alt="" /><b>{state.message}</b><Button onClick={onReload}><Icon name="refresh-cw" size={16} />重新打开</Button></div>}
      </div>
    </div>
  )
}
