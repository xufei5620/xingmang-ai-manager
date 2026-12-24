import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { WorkbenchStateSnapshot, XingmangApi } from '../../../../electron/ipc-contract'
import { WorkbenchBlankHost, workbenchPhaseTitle } from './WorkbenchBlankHost'

function stubBridge(): XingmangApi {
  return {
    getWorkbenchState: vi.fn(),
    retryWorkbenchMount: vi.fn(),
    pingWorkbench: vi.fn(),
    onWorkbenchStateChanged: vi.fn(() => () => undefined),
  } as unknown as XingmangApi
}

describe('WorkbenchBlankHost', () => {
  it('renders unauthenticated, ready, disabled, missing-bundle, and failed states safely', () => {
    const native = stubBridge()
    const baseState: WorkbenchStateSnapshot = {
      contractVersion: 1,
      phase: 'unauthenticated',
      lease: null,
      tenantScopeLabel: null,
      helper: null,
      bundlePresent: true,
      reason: null,
      updatedAt: 1,
    }

    const guestMarkup = renderToStaticMarkup(
      createElement(WorkbenchBlankHost, { native, onBack: () => undefined, initialState: baseState }),
    )
    expect(guestMarkup).toContain('data-testid="workbench-blank-host"')
    expect(guestMarkup).toContain('data-testid="workbench-phase"')
    expect(guestMarkup).toContain('data-testid="workbench-ping"')
    expect(guestMarkup).toContain('data-testid="workbench-retry"')
    expect(guestMarkup).toContain('data-testid="workbench-back"')
    expect(guestMarkup).toContain(workbenchPhaseTitle('unauthenticated'))
    expect(guestMarkup).toContain('0 个进程')

    const readyMarkup = renderToStaticMarkup(
      createElement(WorkbenchBlankHost, {
        native,
        initialState: {
          ...baseState,
          phase: 'ready',
          lease: { siteId: 'xm', userId: 7, sessionRevision: 2 },
          tenantScopeLabel: 'orca/solov/user-7',
          helper: {
            id: 'orca-backend',
            runtime: 'utility-process',
            pid: 4242,
            alive: true,
            decloudActive: true,
            blockedCloudAttempts: 1,
            tenantStorageRelativePath: 'profiles/default/profile-state.db',
          },
        },
      }),
    )
    expect(readyMarkup).toContain(workbenchPhaseTitle('ready'))
    expect(readyMarkup).toContain('xm / user-7 / rev-2')
    expect(readyMarkup).toContain('orca/solov/user-7')
    expect(readyMarkup).toContain('PID 4242')
    expect(readyMarkup).toContain('已拦截 1 次')

    for (const phase of ['disabled', 'missing-bundle', 'failed'] as const) {
      const warningMarkup = renderToStaticMarkup(
        createElement(WorkbenchBlankHost, {
          native,
          initialState: {
            ...baseState,
            phase,
            bundlePresent: phase !== 'missing-bundle',
            reason: `提示信息-${phase}`,
          },
        }),
      )
      expect(warningMarkup).toContain(workbenchPhaseTitle(phase))
      expect(warningMarkup).toContain(`提示信息-${phase}`)
    }
  })
})
