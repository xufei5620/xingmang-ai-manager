const reducedMotionSelector = '[data-reduce-motion="1"], [data-reduce-motion="true"], [data-reduced-motion="true"], [data-system-reduced-motion="true"]'
export const reducedMotionAttributes = ['data-reduce-motion', 'data-reduced-motion', 'data-system-reduced-motion']

/** 脚本驱动的动画不会被样式表停下，同样要同时看系统和应用内的选择。 */
export function readReducedMotion(stage?: HTMLElement | null): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true
  }
  if (stage?.closest?.(reducedMotionSelector)) return true
  if (typeof document !== 'undefined') {
    if (document.documentElement?.matches?.(reducedMotionSelector)) return true
    if (document.body?.matches?.(reducedMotionSelector)) return true
  }
  return false
}
