import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'

export type FindVideo = (id: string) => Promise<string | undefined> | void

interface VideoPlayerProps {
  label: string
  src?: string
  player?: RefObject<HTMLVideoElement | null>
  durationLabel?: string
  board?: boolean
  onFind?(): ReturnType<FindVideo>
}

/** 只播放这次点击找到的片子。硬盘接回后自动补齐封面，不替先前没找到的几段一起按播放。 */
export function VideoPlayer({ label, src, player, durationLabel, board, onFind }: VideoPlayerProps) {
  const [playing, setPlaying] = useState<string>()
  const [finding, setFinding] = useState(false)
  async function play() {
    if (src) return setPlaying(src)
    if (!onFind || finding) return
    setFinding(true)
    try {
      const found = await onFind()
      if (found) setPlaying(found)
    } finally {
      setFinding(false)
    }
  }
  if (playing && playing === src) {
    return <Playback key={playing} src={playing} player={player} onEnded={board ? () => setPlaying(undefined) : undefined} />
  }
  return (
    <>
      <button type="button" className={board ? 'canvas-play' : 'canvas-play large'} data-board-control aria-label={label} disabled={finding || (!src && !onFind)} aria-busy={finding} onClick={play}>
        <Icon name={finding ? 'loader-circle' : 'play'} size={board ? 23 : 29} />
      </button>
      {durationLabel && <span className="canvas-duration">{durationLabel}</span>}
    </>
  )
}

function Playback({ src, player, onEnded }: { src: string; player?: VideoPlayerProps['player']; onEnded?(): void }) {
  const [broken, setBroken] = useState(false)
  const local = useRef<HTMLVideoElement>(null)
  const ref = player ?? local
  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true })
  }, [ref, broken])
  if (broken) {
    return (
      <span className="canvas-video-broken" data-board-control>
        <span role="status">视频打不开，可能已经移走了</span>
        <Button small onClick={() => setBroken(false)}>重试播放</Button>
      </span>
    )
  }
  return <video ref={ref} src={src} controls autoPlay data-board-control onEnded={onEnded} onError={() => setBroken(true)} />
}
