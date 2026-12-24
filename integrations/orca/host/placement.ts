interface Size { width: number; height: number }
export interface Bounds extends Size { x: number; y: number }

// The workbench reports CSS pixels. Electron's view bounds are integer device-independent pixels.
export function resolvePlacement(value: unknown, area: Size, zoom: number): Bounds | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Number.isFinite(zoom) || zoom <= 0 || zoom > 10) return null
  const { x, y, width, height } = value as Partial<Bounds>
  if (Object.keys(value).length !== 4 || !finite(x) || !finite(y) || !finite(width) || !finite(height)
      || x < 0 || y < 0 || width <= 0 || height <= 0 || !finite(area.width) || !finite(area.height)) return null
  const left = Math.round(x * zoom)
  const top = Math.round(y * zoom)
  const right = Math.min(area.width, Math.round((x + width) * zoom))
  const bottom = Math.min(area.height, Math.round((y + height) * zoom))
  if (right <= left || bottom <= top) return null
  return { x: left, y: top, width: right - left, height: bottom - top }
}

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1_000_000
}
