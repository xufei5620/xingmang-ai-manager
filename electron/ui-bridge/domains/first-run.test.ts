import { describe, expect, it } from 'vitest'
import { firstRunDomain } from './first-run'

const draft = {
  text: '你好', attachmentIds: [], skillIds: ['skill-1', '周报整理', 'PDF 处理'], folderId: null, modelId: 'model-1', reasoningEffort: 'high',
  permissionMode: 'ask', interactionMode: null, fastMode: false,
}
const pendingSendId = 'pending-1'

const accepted: Readonly<Record<string, readonly unknown[]>> = {
  retryDefaultToolInstall: [undefined, {}, { providerId: 'codex', elevationConfirmed: true }],
  enqueuePendingSend: [{ text: '你好' }, { ...draft, providerId: 'dsh', billingSourceKind: 'xingmang-account' }],
  beginEditPendingSend: [{ pendingSendId }],
  commitEditPendingSend: [{ pendingSendId, text: '' }, { pendingSendId, ...draft }],
  retryDispatchPendingSend: [undefined, {}, { pendingSendId }],
  withdrawPendingSend: [{ pendingSendId }],
  dismissUpgradeNotice: [undefined, { reason: 'opened-link', linkId: 'tool-settings' }],
  openArtifact: [{ conversationId: 'chat-1', fileRefId: 'file-1', action: 'open-file' }],
}

const refused: Readonly<Record<string, readonly unknown[]>> = {
  retryDefaultToolInstall: [null, { providerId: '../x' }, { elevationConfirmed: 1 }],
  enqueuePendingSend: [
    undefined, {}, { text: 3 }, { text: 'a\0' }, { text: 'x', attachmentIds: ['../../secret'] }, { text: 'x', skillIds: ['../secret'] }, { text: 'x', skillIds: ['a\nb'] }, { text: 'x', attachmentIds: new Array(101).fill('a') },
    { text: 'x', folderId: 'C:\\Users' }, { text: 'x', permissionMode: 'root' }, { text: 'x', billingSourceKind: 'free' }, { text: 'x', fastMode: 'yes' },
  ],
  beginEditPendingSend: [undefined, {}, { pendingSendId: 1 }],
  commitEditPendingSend: [{ pendingSendId }, { text: 'x' }],
  retryDispatchPendingSend: [{ pendingSendId: '' }],
  withdrawPendingSend: [undefined, {}],
  dismissUpgradeNotice: [{ reason: 'later' }, { linkId: '/etc' }],
  openArtifact: [{ fileRefId: 'file-1', action: 'open-file' }, { conversationId: 'chat-1', action: 'open-file' }, { conversationId: 'chat-1', fileRefId: 'file-1' }, { conversationId: 'chat-1', fileRefId: 'file-1', action: 'run' }],
}

function inputOf(name: string): (value: unknown) => unknown {
  const { input } = firstRunDomain.methods[name as keyof typeof firstRunDomain.methods]
  if (typeof input !== 'function') throw new Error(name)
  return input
}

describe('first run domain inputs', () => {
  it('covers every method that takes an input', () => {
    const names = Object.entries(firstRunDomain.methods).filter(([, { input }]) => input !== 'none').map(([name]) => name)
    expect(Object.keys(accepted).sort()).toEqual(names.sort())
    expect(Object.keys(refused).sort()).toEqual(names)
  })

  it.each(Object.keys(accepted))('%s keeps valid fields and refuses missing, extra or malformed ones', (name) => {
    const parse = inputOf(name)
    for (const value of accepted[name]) expect(parse(value)).toEqual(value)
    const complete = accepted[name].at(-1) as Record<string, unknown>
    expect(() => parse({ ...complete, extra: true })).toThrow()
    for (const value of refused[name]) expect(() => parse(value), JSON.stringify(value)).toThrow()
  })

  it('never logs what the customer wrote', () => {
    expect(firstRunDomain.methods.enqueuePendingSend.log).toBe('secret')
    expect(firstRunDomain.methods.commitEditPendingSend.log).toBe('secret')
  })
})
