import { useState, type Ref } from 'react'

interface VideoPlayerProps {
  src: string
  player?: Ref<HTMLVideoElement>
  onEnded?(): void
}

/** 正在放的视频。放不出来时写一句，不留一块黑的让客户等。 */
export function VideoPlayer({ src, player, onEnded }: VideoPlayerProps) {
  const [broken, setBroken] = useState(false)
  if (broken) return <span className="canvas-video-broken" role="status">视频打不开，可能已经移走了</span>
  return <video ref={player} src={src} controls autoPlay onEnded={onEnded} onError={() => setBroken(true)} />
}
