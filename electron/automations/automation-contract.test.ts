import { describe, expect, it } from 'vitest'
import * as core from '../../xingmang/core/automation-contract'
import * as main from './types'

type AssertEqual<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

const schedule: AssertEqual<main.AutomationSchedule, core.AutomationSchedule> = true
const errorCode: AssertEqual<main.AutomationErrorCode, core.AutomationErrorCode> = true
const draft: AssertEqual<main.AutomationTaskDraft, core.AutomationTaskDraft> = true
const task: AssertEqual<main.AutomationTaskView, core.AutomationTaskView> = true
const run: AssertEqual<main.AutomationRunView, core.AutomationRunView> = true
const overview: AssertEqual<main.AutomationOverview, core.AutomationOverview> = true
const service: AssertEqual<main.AutomationDomainService, core.AutomationDomainService> = true

describe('automation contract', () => {
  it('keeps the main process copy identical to the interface contract', () => {
    expect([schedule, errorCode, draft, task, run, overview, service]).not.toContain(false)
    expect(main.AUTOMATION_LIMITS).toEqual(core.AUTOMATION_LIMITS)
  })
})
