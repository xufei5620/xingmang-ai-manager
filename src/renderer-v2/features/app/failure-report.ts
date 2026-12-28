import type { RendererErrorPayload } from '../../../../electron/ipc-contract'
import { redactReportText } from '../../business-common'

// parseRendererError (electron/ipc/parsers/system.ts) refuses the whole report
// once a field runs past its cap or carries a NUL. Sending React's component
// stack as context overran the 256-character cap on every real tree, so a
// full-page failure reached neither the runtime log nor Sentry: all that was
// left was one "错误上下文格式错误" line. The caps stay in the main process (I5);
// the report is fitted under them here instead.
export const rendererErrorLimits = { context: 256, message: 2000, stack: 6000 } as const
const contextLabel = 'renderer-v2 error-boundary'

export function describeRendererError(error: unknown, fallback: string): { message: string; stack?: string } {
  const message = error instanceof Error ? error.message : error
  const stack = error instanceof Error ? error.stack : undefined
  const safeMessage = typeof message === 'string' ? redactReportText(message).trim() : ''
  const safeStack = typeof stack === 'string' ? redactReportText(stack).slice(0, rendererErrorLimits.stack) : undefined
  return {
    message: (safeMessage || fallback).slice(0, rendererErrorLimits.message),
    stack: safeStack?.trim() ? safeStack : undefined,
  }
}

// React lists the component that threw first, so whole frames are kept from the
// top down: the cut drops the outer providers, never the failing component.
function compactComponentStack(componentStack: string, budget: number): string {
  let kept = ''
  for (const line of componentStack.split('\n')) {
    const frame = line.trim()
    if (!frame) continue
    const next = kept ? `${kept}\n${frame}` : frame
    if (next.length > budget) return kept || frame.slice(0, budget)
    kept = next
  }
  return kept
}

export function buildFailureBoundaryReport(error: unknown, componentStack?: string | null): RendererErrorPayload {
  const frames = compactComponentStack(redactReportText(componentStack ?? ''), rendererErrorLimits.context - contextLabel.length - 1)
  return {
    ...describeRendererError(error, '界面渲染发生异常'),
    context: frames ? `${contextLabel}\n${frames}` : contextLabel,
  }
}
