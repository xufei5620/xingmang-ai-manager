import { Button } from '../ui/controls'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'

export interface Announcement {
  dateLabel: string
  /** 一段一行。 */
  title: ReadonlyArray<string>
  sections: ReadonlyArray<{ title: string; text: string }>
  imageUrl: string
  imageTitle: string
  actionLabel: string
}

export function AnnouncementDialog({ announcement, onAccept, onClose }: { announcement: Announcement; onAccept(): void; onClose(): void }) {
  return (
    <Dialog label={announcement.title.join('')} width={1008} className="xm-announcement" onClose={onClose}>
      <div className="xm-announcement-text">
        <div className="xm-announcement-body" role="region" aria-label="公告正文" tabIndex={0}>
          <span className="date">{announcement.dateLabel}</span>
          <h1>{announcement.title.map((line) => <span key={line}>{line}</span>)}</h1>
          {announcement.sections.map((section) => <section key={section.title}><b>{section.title}</b><p>{section.text}</p></section>)}
        </div>
        <Button variant="primary" onClick={onAccept}>{announcement.actionLabel}</Button>
      </div>
      <div className="xm-announcement-picture" style={{ backgroundImage: `url("${announcement.imageUrl}")` }}>
        <div>{announcement.imageTitle}</div>
      </div>
      <button type="button" className="xm-announcement-close" title="关闭 Esc" aria-label="关闭" onClick={onClose}><Icon name="x" size={19} /></button>
    </Dialog>
  )
}
