import { useLayoutEffect, useRef } from 'react'
import { createThumbnailLruCache } from '../../timeline/playback-store'
import { isSafeCanvasPreviewUrl } from './timeline-dock-types'

type Paint = (image: HTMLCanvasElement) => void

// One decoder per workspace, shared by the shot pool and tracks. No bytes leave
// the media element and the display canvas. Never convert thumbnails to URLs.
export function createTimelineFrames(lowEnd: boolean) {
  const cache = createThumbnailLruCache<HTMLCanvasElement>({ maxEntries: lowEnd ? 8 : 40 })
  const requests = new Map<string, { url: string; video: boolean; time: number; listeners: Set<Paint> }>()
  let decoding: { key: string; stop: () => void } | null = null

  function next() {
    if (decoding || !requests.size) return
    const [key, request] = requests.entries().next().value!
    const source = request.video ? document.createElement('video') : new Image()
    const timeout = window.setTimeout(() => finish(false), 5000)
    function stop() {
      window.clearTimeout(timeout)
      source.onerror = null
      source.onload = null
      if (source instanceof HTMLVideoElement) {
        source.onloadedmetadata = source.onloadeddata = source.onseeked = null
        source.removeAttribute('src')
        source.load()
      } else source.removeAttribute('src')
      decoding = null
    }
    function finish(ready: boolean) {
      if (decoding?.key !== key || requests.get(key) !== request) return
      if (ready) {
        const image = document.createElement('canvas')
        image.width = 144
        image.height = 81
        try {
          const context = image.getContext('2d')
          if (context) {
            const w = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth
            const h = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight
            const scale = Math.max(image.width / w, image.height / h)
            context.drawImage(source, (image.width - w * scale) / 2, (image.height - h * scale) / 2, w * scale, h * scale)
            cache.set(key, image)
            request.listeners.forEach((paint) => paint(image))
          }
        } catch { /* Keep the labelled placeholder when a local frame cannot be decoded. */ }
      }
      requests.delete(key)
      stop()
      next()
    }
    decoding = { key, stop }
    source.onerror = () => finish(false)
    if (source instanceof HTMLVideoElement) {
      source.muted = true
      source.preload = 'auto'
      source.onloadedmetadata = () => {
        if (request.time > 0 && request.time < source.duration) {
          try { source.currentTime = request.time } catch { finish(false) }
        }
      }
      source.onloadeddata = () => { if (!source.seeking) finish(true) }
      source.onseeked = () => finish(true)
    } else source.onload = () => finish(true)
    source.src = request.url
  }

  return (url: string, video: boolean, time: number, paint: Paint) => {
    if (!isSafeCanvasPreviewUrl(url)) return
    const key = JSON.stringify([url, video, time])
    const cached = cache.get(key)
    if (cached) { paint(cached); return }
    const job = requests.get(key) ?? { url, video, time, listeners: new Set<Paint>() }
    job.listeners.add(paint)
    requests.set(key, job)
    next()
    return () => {
      job.listeners.delete(paint)
      if (job.listeners.size || requests.get(key) !== job) return
      requests.delete(key)
      if (decoding?.key === key) {
        decoding.stop()
        // Unmounts can release many items at once. Do not start another obsolete decoder.
        queueMicrotask(next)
      }
    }
  }
}

export function TimelineThumbnail({ frames, url, video, time = 0 }: {
  frames: ReturnType<typeof createTimelineFrames>
  url?: string
  video: boolean
  time?: number
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.width = el.width
    delete el.dataset.ready
    if (!url || !isSafeCanvasPreviewUrl(url) || typeof IntersectionObserver === 'undefined') return
    let active = true
    let detach: (() => void) | undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (!active) return
      detach?.()
      if (!entry.isIntersecting) return
      detach = frames(url, video, time, (image) => {
        if (!active) return
        const context = el.getContext('2d')
        if (!context) return
        context.drawImage(image, 0, 0)
        el.dataset.ready = 'true'
        observer.disconnect()
      })
    })
    observer.observe(el)
    return () => { active = false; observer.disconnect(); detach?.() }
  }, [url, video, time, frames])
  return <canvas ref={ref} className="tl-thumbnail" width={144} height={81} aria-hidden="true" />
}
