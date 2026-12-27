const patience = 15_000

function waitFor(video: HTMLVideoElement, event: 'loadeddata' | 'seeked', start: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('视频没有读出来')), patience)
    const arrived = () => finish()
    const failed = () => finish(new Error('视频打不开'))
    function finish(problem?: Error): void {
      clearTimeout(timer)
      video.removeEventListener(event, arrived)
      video.removeEventListener('error', failed)
      if (problem) reject(problem)
      else resolve()
    }
    video.addEventListener(event, arrived)
    video.addEventListener('error', failed)
    start()
  })
}

/** 从视频里截一张 PNG。另开一份来截，不打断客户正在看的那一份。 */
export async function captureFrame(mediaUrl: string, seconds: number): Promise<Uint8Array> {
  const video = document.createElement('video')
  // 不带这一句，画上去的画面取不出来。
  video.crossOrigin = 'anonymous'
  video.muted = true
  video.preload = 'auto'
  try {
    await waitFor(video, 'loadeddata', () => { video.src = mediaUrl })
    const last = Number.isFinite(video.duration) ? Math.max(0, video.duration - .05) : seconds
    const at = Math.min(Math.max(0, seconds), last)
    if (at > 0) await waitFor(video, 'seeked', () => { video.currentTime = at })
    const canvas = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight })
    canvas.getContext('2d')?.drawImage(video, 0, 0)
    const picture = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/png') })
    if (!picture) throw new Error('没有截到画面')
    return new Uint8Array(await picture.arrayBuffer())
  } finally {
    video.removeAttribute('src')
    video.load()
  }
}
