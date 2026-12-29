import { describe, expect, it } from 'vitest'
import { automationsDomain } from './automations'

const id = '00000000-0000-4000-8000-000000000001'
const draft = {
  templateId: null, title: '', content: '做日报', schedule: { frequency: 'daily', time: '09:00' },
  providerId: 'codex', folderId: null, notifyOnCompletion: true,
}

const valid: Record<string, Record<string, unknown>> = {
  createTask: { draft },
  updateTask: { taskId: id, revision: 1, draft },
  setEnabled: { taskId: id, enabled: false },
  removeTask: { taskId: id },
  restoreTask: { taskId: id },
  tryTask: { clientRequestId: id, taskId: null, draft },
  continueRun: { clientRequestId: id, runId: id },
  stopRun: { runId: id },
  declineRequest: { runId: id, requestId: 'request-1' },
  rememberAnswer: { runId: id, text: '按最近一周' },
  forgetAnswer: { runId: id, text: '按最近一周' },
  setLaunchAtLogin: { enabled: true },
}

function parse(name: string, value: unknown): unknown {
  const { input } = automationsDomain.methods[name as keyof typeof automationsDomain.methods]
  if (input === 'none') throw new Error(`${name} takes no input`)
  return input(value)
}

describe('automations domain input', () => {
  it('accepts a specific pause only for an explicit schedule resume', () => {
    const resume = { taskId: id, enabled: true, resumePauseId: id }
    expect(parse('setEnabled', resume)).toEqual(resume)
    expect(() => parse('setEnabled', { ...resume, enabled: false })).toThrow()
    for (const resumePauseId of [null, '', '../bad', 123, true]) {
      expect(() => parse('setEnabled', { ...resume, resumePauseId })).toThrow()
    }
  })

  it('covers every method that takes an input', () => {
    const names = Object.entries(automationsDomain.methods).filter(([, { input }]) => input !== 'none').map(([name]) => name)
    expect(Object.keys(valid).sort()).toEqual(names.sort())
  })

  it.each(Object.keys(valid))('%s rejects a missing and an extra field', (name) => {
    const input = valid[name]
    expect(parse(name, input)).toEqual(input)
    expect(() => parse(name, { ...input, path: '/etc' })).toThrow()
    for (const key of Object.keys(input)) {
      const { [key]: _removed, ...rest } = input
      expect(() => parse(name, rest), key).toThrow()
    }
    expect(() => parse(name, null)).toThrow()
  })

  it.each([
    { ...draft, path: '/etc' }, { ...draft, folderId: '../../etc' }, { ...draft, content: 'x'.repeat(20_000) }, { ...draft, content: 'a\0b' },
    { ...draft, schedule: { frequency: 'daily', time: '25:00' } }, { ...draft, schedule: { ...draft.schedule, cron: '* * * * *' } },
  ])('rejects a malformed draft %#', (bad) => {
    expect(() => parse('createTask', { draft: bad })).toThrow()
  })

  it('leaves the wording for an empty task to the service', () => {
    expect(parse('createTask', { draft: { ...draft, content: '' } })).toEqual({ draft: { ...draft, content: '' } })
  })
})
