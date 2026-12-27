const patience = 15_000
const framePatience = 2_000
const frameRetry = 20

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

/**
 * 挪到位以后，浏览器偶尔还没把那一帧交出来，这时画上去的是一张全透明的空白图。
 * 视频的画面不会是透明的，看中间一个点就知道画上了没有。
 */
async function drawFrame(video: HTMLVideoElement): Promise<HTMLCanvasElement> {
  const canvas = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight })
  const context = canvas.getContext('2d')
  if (!context) throw new Error('没有截到画面')
  const deadline = Date.now() + framePatience
  for (;;) {
    context.drawImage(video, 0, 0)
    if (context.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[3] !== 0) return canvas
    if (Date.now() >= deadline) throw new Error('没有截到画面')
    await new Promise((resolve) => { setTimeout(resolve, frameRetry) })
  }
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
    const canvas = await drawFrame(video)
    const picture = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/png') })
    if (!picture) throw new Error('没有截到画面')
    return new Uint8Array(await picture.arrayBuffer())
  } finally {
    video.removeAttribute('src')
    video.load()
  }
}
