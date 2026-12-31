import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { botsDomain } from './bots'

type MethodName = keyof typeof botsDomain.methods

function read(name: MethodName, value: unknown): unknown {
  const { input } = botsDomain.methods[name] as { readonly input: 'none' | ((value: unknown) => unknown) }
  if (input === 'none') throw new Error(`${name} takes nothing`)
  return input(value)
}

const examples: Readonly<Partial<Record<MethodName, Record<string, unknown>>>> = {
  getCompanion: { companionId: 'a' },
  saveRequestDraft: { text: '  每天  对账 📊  ' },
  addPreset: { kind: 'tidy' },
  describeDraft: { clientRequestId: 'r', request: '汇总销售表' },
  updateDraft: { draftId: 'd', revision: 2, name: '对账', avatar: 'owl', description: '核对', schedule: { frequency: 'weekly', weekday: 1, time: '09:00' }, ai: 'gpt', folderAllowed: true, webAllowed: false, addSite: 'example.com', selectedFileIds: ['f'] },
  chooseDraftFolder: { draftId: 'd', revision: 2 },
  tryDraft: { draftId: 'd', revision: 2, clientRequestId: 'r', feedback: '按商品分组' },
  enableDraft: { draftId: 'd', revision: 2 },
  openDraftOutput: { draftId: 'd', fileId: 'f' },
  printDraft: { draftId: 'd' },
  stopDraft: { draftId: 'd' },
  discardDraft: { draftId: 'd' },
  updateSettings: { companionId: 'a', schedule: { frequency: 'monthly', day: 31, time: '08:30' }, scheduleEnabled: false, removeSiteId: 's' },
  updateNewsSettings: { companionId: 'a', topics: ['陶艺'], recommendedSourcesEnabled: false, addSite: 'example.com' },
  chooseTidyFolder: { companionId: 'a', clientRequestId: 'r', place: 'other' },
  runNow: { companionId: 'a', clientRequestId: 'r' },
  continueRun: { companionId: 'a', clientRequestId: 'r' },
  stopRun: { companionId: 'a' },
  pause: { companionId: 'a' },
  resume: { companionId: 'a' },
  remove: { companionId: 'a' },
  undoRemove: { undoToken: 'u' },
  answerQuestion: { companionId: 'a', clientRequestId: 'r', requestId: 'q', answers: { question: ['计入'] }, freeTextAnswers: { question: '都算' }, unanswered: false, remember: '都计入' },
  decideNewFiles: { companionId: 'a', fileIds: ['f'], decision: 'allow' },
  saveMemory: { companionId: 'a', memoryId: 'm', text: '标题简短' },
  removeMemory: { companionId: 'a', memoryId: 'm' },
  setNewsItemReduced: { companionId: 'a', itemId: 'i', reduced: true },
  openNewsSource: { companionId: 'a', itemId: 'i' },
  updateTidyPlan: { companionId: 'a', planId: 'p', revision: 1, moveFile: { fileId: 'f', targetFolderId: null } },
  confirmTidyPlan: { companionId: 'a', planId: 'p', revision: 1 },
  continueTidyPlan: { companionId: 'a', planId: 'p' },
  restoreTidyPlan: { companionId: 'a', planId: 'p' },
  openOutput: { companionId: 'a', fileId: 'f' },
  openTidyFolder: { companionId: 'a', folderId: 'g' },
  printResult: { companionId: 'a', runId: 'r' },
}

describe('bots domain input', () => {
  it('keeps a save-only tidy request distinct from moving more files', () => {
    const input = { companionId: 'a', planId: 'p', saveRevision: 0 }
    expect(read('continueTidyPlan', input)).toEqual(input)
    for (const saveRevision of [-1, 1.5, '1', null, false]) {
      expect(() => read('continueTidyPlan', { ...input, saveRevision })).toThrow()
    }
    expect(() => read('restoreTidyPlan', input)).toThrow()
  })

  const names = Object.keys(botsDomain.methods) as MethodName[]

  it('has an example for every method that takes input', () => {
    expect(names.filter((name) => botsDomain.methods[name].input !== 'none').sort()).toEqual(Object.keys(examples).sort())
  })

  it('passes known fields through and refuses any other', () => {
    for (const [name, example] of Object.entries(examples)) {
      expect(read(name as MethodName, example), name).toEqual(example)
      expect(() => read(name as MethodName, { ...example, path: '/etc/passwd' }), name).toThrow()
    }
  })

  it('distinguishes a local save from a paid continuation and never accepts an answer from the page', () => {
    const save = { companionId: 'bot', saveAnswerId: 'save-1' }
    expect(read('continueRun', save)).toEqual(save)
    expect(() => read('runNow', save)).toThrow()
    for (const other of [{ clientRequestId: 'r' }, { answer: 'text' }, { saveAnswerId: '' }, { saveAnswerId: null }]) {
      expect(() => read('continueRun', { ...save, ...other })).toThrow()
    }
  })

  it('keeps the original memory ID for undo without allowing a simultaneous edit', () => {
    const undo = { companionId: 'sales', restoreId: 'memory-1', text: '备注' }
    expect(read('saveMemory', undo)).toEqual(undo)
    expect(() => read('saveMemory', { ...undo, memoryId: 'other' })).toThrow()
    for (const restoreId of ['', '../invalid', null, 7, 'a'.repeat(81)]) {
      expect(() => read('saveMemory', { ...undo, restoreId })).toThrow()
    }
  })

  it('requires a boolean for explicit schedule consent and rejects it in drafts', () => {
    expect(read('updateSettings', { companionId: 'a', scheduleEnabled: true })).toEqual({ companionId: 'a', scheduleEnabled: true })
    for (const value of [1, 'false', null, {}]) expect(() => read('updateSettings', { companionId: 'a', scheduleEnabled: value })).toThrow()
    expect(() => read('updateDraft', { draftId: 'd', revision: 1, scheduleEnabled: true })).toThrow()
  })

  it('keeps folder selection native and ties the new file list to one folder', () => {
    const choose = { companionId: 'a', chooseFolder: true }
    const select = { companionId: 'a', folderId: 'folder-1', selectedFileIds: ['first'] }
    expect(read('updateSettings', choose)).toEqual(choose)
    expect(read('updateSettings', select)).toEqual(select)
    for (const input of [
      { ...choose, path: '/home' }, { ...choose, chooseFolder: false }, { ...choose, ai: 'gpt' },
      { ...choose, ...select }, { ...select, folderId: undefined }, { ...select, selectedFileIds: [] },
      { ...select, selectedFileIds: ['../'] }, { ...select, selectedFileIds: Array(21).fill('f') },
    ]) expect(() => read('updateSettings', input)).toThrow()
    fc.assert(fc.property(fc.string(), (path) => {
      expect(() => read('updateSettings', { ...select, path })).toThrow()
    }))
  })

  it('does not log what the customer wrote', () => {
    expect(botsDomain.methods.getRequestDraft.log).toBe('secret')
    expect(botsDomain.methods.saveRequestDraft.log).toBe('secret')
    for (const name of ['describeDraft', 'updateDraft', 'tryDraft', 'updateSettings', 'updateNewsSettings', 'answerQuestion', 'saveMemory', 'updateTidyPlan'] as const) expect(botsDomain.methods[name].log, name).toBe('secret')
  })

  it('accepts a clear but never lets the page choose the account or exceed the request limit', () => {
    expect(read('saveRequestDraft', { text: '' })).toEqual({ text: '' })
    for (const input of [{ text: 'x', userId: 1 }, { text: 'x', siteId: 'xm' }, { text: 'x'.repeat(121) }, { text: null }, {}]) {
      expect(() => read('saveRequestDraft', input)).toThrow()
    }
  })

  it('lets the customer pick another AI when describing again, and only a known one', () => {
    const request = { clientRequestId: 'r', request: '汇总销售表' }
    expect(read('describeDraft', { ...request, ai: 'claude' })).toEqual({ ...request, ai: 'claude' })
    expect(read('describeDraft', request)).toEqual(request)
    for (const ai of ['someone', '', null, 1, ['gpt']]) expect(() => read('describeDraft', { ...request, ai })).toThrow()
  })

  it('refuses times, avatars and revisions that do not exist', () => {
    for (const schedule of [{ frequency: 'weekly', weekday: 8, time: '09:00' }, { frequency: 'monthly', day: 0, time: '09:00' }, { frequency: 'hourly', time: '09:00' }]) {
      expect(() => read('updateSettings', { companionId: 'a', schedule })).toThrow()
    }
    expect(() => read('updateDraft', { draftId: 'd', revision: 1, avatar: 'dragon' })).toThrow()
    expect(() => read('confirmTidyPlan', { companionId: 'a', planId: 'p', revision: -1 })).toThrow()
  })

  it('never lets anything but the listed fields out, with random inputs', () => {
    fc.assert(fc.property(fc.constantFrom(...Object.keys(examples) as MethodName[]), fc.anything(), (name, value) => {
      let result: unknown
      try { result = read(name, value) } catch { return }
      if (name === 'continueRun' && result && typeof result === 'object' && 'saveAnswerId' in result) {
        expect(Object.keys(result).sort()).toEqual(['companionId', 'saveAnswerId'])
        return
      }
      expect(Object.keys(result as object).every((key) => key in examples[name]! || (name === 'saveMemory' && key === 'restoreId'))).toBe(true)
    }))
  })
})
