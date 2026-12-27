import crane from '../../assets/invite/bird-crane.webp'
import mail from '../../assets/invite/bird-mail.webp'
import news from '../../assets/invite/bird-news.webp'
import owl from '../../assets/invite/bird-owl.webp'
import pink from '../../assets/invite/bird-pink.webp'
import tidy from '../../assets/invite/bird-tidy.webp'
import { classNames } from '../../ui/class-names'

interface Bird {
  url: string
  zoom: number
}

const leader: Bird = { url: mail, zoom: .44 }
const friends: ReadonlyArray<Bird> = [
  { url: crane, zoom: .5 },
  { url: pink, zoom: .5 },
  { url: tidy, zoom: .44 },
  { url: owl, zoom: .42 },
  { url: news, zoom: .42 },
  { url: crane, zoom: .5 },
]
/** 最前面是自己，后面一位接一位往左下排。 */
const places: ReadonlyArray<{ left: number; top: number; zoom: number }> = [
  { left: 400, top: 10, zoom: 1 },
  { left: 262, top: 34, zoom: .88 },
  { left: 150, top: 6, zoom: .82 },
  { left: 64, top: 104, zoom: .8 },
  { left: -34, top: 40, zoom: .7 },
  { left: -96, top: 132, zoom: .66 },
  { left: 330, top: 150, zoom: .62 },
]
export const maximumFlockFriends = 5

/** 每邀请一位好友，天上多一只纸鸟；空着的位置留给下一位。`justJoined` 时最后那只飞进来。 */
export function InviteFlock({ invitedCount, justJoined }: { invitedCount: number; justJoined?: boolean }) {
  const shown = Math.min(Math.max(0, Math.floor(invitedCount)), maximumFlockFriends)
  const flock = [
    { bird: leader, tone: 'leader' },
    ...friends.slice(0, shown).map((bird, index) => ({ bird, tone: justJoined && index === shown - 1 ? 'arriving' : '' })),
    ...friends.slice(shown, shown + 1).map((bird) => ({ bird, tone: 'waiting' })),
  ]
  return (
    <div className="invite-flock" role="img" aria-label={`已邀请 ${invitedCount} 位好友`}>
      {flock.map(({ bird, tone }, index) => {
        const place = places[index]
        return place && (
          <span key={`${index}${tone}`} className={classNames('invite-bird', tone)} style={{ left: place.left, top: place.top, '--bird-delay': `${(index * .37).toFixed(2)}s` }}>
            <img src={bird.url} alt="" style={{ zoom: Number((bird.zoom * place.zoom).toFixed(3)) }} />
          </span>
        )
      })}
    </div>
  )
}
