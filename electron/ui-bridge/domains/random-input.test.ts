import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { createDomainFixture } from '../../bootstrap/ui-domains/domain-fixture.test-support'
import { isRecord } from '../../input-guards'
import { UiBridgeValidationError } from '../validators'
import type { AnyUiDomainDefinition, UiDomainMethodDefinition } from './define'
import { exampleDomain } from './example.test-support'
import * as registry from './registry'

vi.mock('electron', () => ({ ipcMain: {}, shell: {} }))
// 只走真实登记、校验和错误转换，不加载各领域的业务实现。
vi.mock('../../bootstrap/ui-domains/registry', () => ({}))

const domains: readonly AnyUiDomainDefinition[] = Object.values(registry)
const chinese = /\p{Script=Han}/u
const edgeCases = [
  undefined, null, false, 0, NaN, Infinity, 1n, '', '文字'.repeat(32_769), [], [null], new Uint8Array(8),
  new Date(0), new Map(),
]

// 纯随机对象很少带对必填字段。按常见形状补一批，能过的再逐个换字段、加字段。
// 这里只提供数据，跑哪些方法始终从登记表取。
const id = '00000000-0000-4000-8000-000000000001'
const text = '示例'
const providerId = 'codex'
const revision = 1
const span = { from: '2026-01-01', to: '2026-01-02' }
const bounds = { x: 0, y: 0, width: 100, height: 200 }
const workId = 'page-' + 'a'.repeat(24)
const itemId = 'skill:' + 'a'.repeat(24)
const installIds = ['b'.repeat(24)]
const draft = {
  templateId: null, title: text, content: text, schedule: { frequency: 'daily', time: '08:00' },
  providerId, folderId: null, notifyOnCompletion: true,
}
const mail = { reportId: id, mailId: id }
const groupId = '012345abcdef'
const member = { groupId, providerId }
const message = { clientRequestId: id, text, providerIds: [providerId] }
const image = { clientRequestId: id, modelId: 'gpt-image-2' }
const email = 'sample@example.test'
const shapes: readonly Record<string, unknown>[] = [
  {}, { title: '  示例  ' }, { titles: [text] }, { text }, { enabled: true },
  ...[
    'id', 'taskId', 'runId', 'requestId', 'clientRequestId', 'draftId', 'companionId', 'pendingSendId',
    'teamworkId', 'conversationId', 'projectId', 'assetId', 'templateId', 'promptId', 'folderId', 'turnId',
    'itemId', 'issueId', 'exportId', 'mailboxId', 'reportId', 'tradeNo', 'scanId', 'placeId', 'foundId',
    'undoToken', 'classicId',
  ].map((key) => ({ [key]: id })),

  { entryId: '1' }, { entryId: '1', sessionRevision: 1, remainingAmount: 1, unlimited: false },
  { name: text, scopeId: id, validDays: 30 }, { kind: 'openai' }, { kind: 'initial' }, { entries: [] }, { savedAccountIds: [] },
  { toolId: 'codex' }, { toolIds: ['codex'] }, { providerId }, { toolId: 'codex', source: 'official' },
  { toolId: 'codex', modelId: 'model' }, { toolId: 'codex', ownApiKey: 'fixture' },
  { appId: 'chat' }, { appIds: ['chat'] }, { appId: 'chat', visible: true }, { overlay: 'none' }, { appId: 'chat', alertId: id },
  { channel: 'weixin' }, { viewOnly: true }, { scanId: id, code: '12' }, { channel: 'weixin', enabled: true },
  { appId: 'sample', appSecret: 'fixture' }, { theme: 'light' }, { from: 'folder' }, { boardCount: 0 },
  { requestId: id, choice: 'cancel', remember: false }, { id, choice: 'today' }, { backupId: id, acceptOtherOwner: false },
  { pendingSendId: id, text }, { conversationId: id, fileRefId: id, action: 'open-file' },
  { topic: 'problem', text, reportId: null, screenshotId: null }, { entryIds: [id] }, { link: 'support' },
  { itemId }, { itemId, installIds }, { itemId, installIds, enabled: true }, { name: 'sample', url: 'https://example.test/' },

  { draft }, { taskId: id, revision, draft }, { taskId: null, clientRequestId: id, draft }, { taskId: id, enabled: false },
  { runId: id, clientRequestId: id }, { runId: id, requestId: id }, { runId: id, text },
  { expectedRevision: 1 }, { providerId: 'gmail', address: email, credential: 'fixture' }, { providerId: 'gmail', page: 'inbox' },
  { senderId: id, blocked: true }, { clientRequestId: id, aiFamily: 'gpt' }, { reportId: id, aiFamily: 'gpt', clientRequestId: id },
  mail, { ...mail, change: { kind: 'done', done: true } }, { ...mail, source: { instruction: text } },

  { teamworkId: id, revision }, { teamworkId: id, clientRequestId: id, text }, { teamworkId: id, location: null },
  { teamworkId: id, approvalId: id, choice: 'deny' }, { teamworkId: id, questionId: id, skipped: true },
  { teamworkId: id, revision, taskId: id, action: { kind: 'skip' } },
  { clientRequestId: id, conversationId: id, projectId: null, coordinatorProviderId: providerId, permissionMode: 'ask', text },
  { groupId }, { groupId, round: 1 }, { attached: 0 }, { ...message, folder: { kind: 'none' } }, { ...message, groupId },
  member, { ...member, clientRequestId: id }, { ...member, version: 1 }, { ...member, version: 1, device: 'desktop' },
  { ...member, response: { kind: 'permission', conversationId: id, requestId: id, decision: 'deny' } }, { previewId: groupId },

  { kind: 'tidy' }, { clientRequestId: id, request: text }, { draftId: id, revision },
  { draftId: id, revision, clientRequestId: id }, { draftId: id, fileId: id }, { companionId: id, clientRequestId: id },
  { companionId: id, clientRequestId: id, place: 'other' }, { companionId: id, fileIds: [id], decision: 'allow' },
  { companionId: id, clientRequestId: id, requestId: id, answers: { q: [text] } },
  { companionId: id, memoryId: id, text }, { companionId: id, memoryId: id }, { companionId: id, runId: id },
  { companionId: id, itemId: id, reduced: true }, { companionId: id, itemId: id }, { companionId: id, planId: id },
  { companionId: id, planId: id, revision }, { companionId: id, planId: id, revision, moveFile: { fileId: id, targetFolderId: null } },

  { taskId: id, scope: 'whole-task' }, { taskId: id, scope: 'whole-task', previewId: id },
  { taskId: id, rollbackRecordId: id }, { taskId: id, candidateId: id }, { taskId: id, reviewId: id },
  { projectId: id, layout: { windowIds: [] } }, { projectId: id, providerId }, { projectId: id, conversationId: id },
  { projectId: id, changeId: id, viewed: true }, { projectId: id, title: text }, { taskId: id, done: false }, { taskId: id, providerId },

  { span }, { span, page: 1, pageSize: 10 }, { profileId: id, expectedRevision: 1 },
  { clientRequestId: id, kind: 'personal', title: text, email }, { clientRequestId: id, requestId: id, expectedRevision: 1 },
  { purpose: { kind: 'new' }, clientRequestId: id, profileId: id, expectedProfileRevision: 1, email, type: 'ordinary', orderRefs: [id], expectedAmountMinor: 10 },
  { kind: 'all' }, { png: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) },

  { bounds, visible: true }, { workId }, { workId, inSidebar: true }, { workId, bounds, visible: false },
  { projectId: id, name: text }, { projectId: id, baseRevision: 1, document: { nodes: [], edges: [] } },
  { limit: 10 }, { assetId: id, size: 'thumbnail' }, { source: 'files', multiple: true },
  { name: '示例.png', bytes: new Uint8Array([1]) }, { assetIds: [id] }, { place: 'board', projectId: id },
  { ...image, prompt: text, count: 1, referenceAssetIds: [] },
  { ...image, assetId: id, count: 1, recipe: { tool: 'extend', prompt: '', sides: ['left'] } },
  { ...image, productAssetId: id, items: ['main'] }, { turnId: id, outputId: id },
  { assetId: id, box: bounds }, { assetId: id, factor: 4 }, { title: text, text, category: '海报' },
  { promptId: 'poster-summer-orange', favorite: true }, { clientRequestId: id, question: text, referenceAssetIds: [] },
]

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

// null 表示拒绝。无参方法不会转交参数，可省略输入的方法仍会转交校验器返回的 undefined。
function validatedArgs(input: UiDomainMethodDefinition['input'], value: unknown): unknown[] | null {
  if (input === 'none') return value === undefined ? [] : null
  let parsed: unknown
  try {
    parsed = input(value)
  } catch (error) {
    // 通道会把普通异常也换成中文，不能让它掩盖校验器本身的 JS 异常。
    if (error instanceof Error && (error instanceof UiBridgeValidationError || error.constructor === Error)
      && chinese.test(error.message)) return null
    throw error
  }
  if (value !== undefined || parsed !== undefined) {
    expect(plainObject(value)).toBe(true)
    expect(plainObject(parsed)).toBe(true)
    expect(parsed).not.toBe(value)
  }
  return [parsed]
}

function createProbe(definition: AnyUiDomainDefinition, name: string) {
  const receive = vi.fn(async (..._args: unknown[]) => ({ ok: true, data: null }))
  const fixture = createDomainFixture({ definition, create: () => ({ service: { [name]: receive } }) })

  async function reject(...args: unknown[]) {
    receive.mockClear()
    expect(await fixture.call(name, ...args)).toMatchObject({
      ok: false, error: { code: 'INVALID_INPUT', customerMessage: expect.stringMatching(chinese) },
    })
    expect(receive).not.toHaveBeenCalled()
  }

  async function check(value: unknown, expected: unknown[] | null) {
    receive.mockClear()
    const result = value === undefined ? await fixture.call(name) : await fixture.call(name, value)
    if (expected === null) {
      expect(result).toMatchObject({ ok: false, error: { customerMessage: expect.stringMatching(chinese) } })
      expect(receive).not.toHaveBeenCalled()
    } else {
      expect(result).toEqual({ ok: true, data: null })
      expect(receive.mock.calls).toStrictEqual([expected])
    }
  }
  return { check, reject, dispose: () => fixture.host.dispose() }
}

async function checkMethod(domain: AnyUiDomainDefinition, name: string, input: UiDomainMethodDefinition['input']) {
  const method = createProbe(domain, name)
  try {
    await method.reject(undefined, undefined)
    await method.reject({ unexpected: true })
    for (const value of edgeCases) await method.check(value, validatedArgs(input, value))

    const accepted = input === 'none' ? [] : shapes.filter((shape) => validatedArgs(input, shape) !== null)
    if (input !== 'none') expect(accepted, '需要一份能通过校验的对象样本').not.toHaveLength(0)
    for (const shape of accepted) {
      const expected = validatedArgs(input, shape)
      await method.check(shape, expected)
      await method.reject({ ...shape, unexpected: true })
      for (const [key, field] of Object.entries(shape)) {
        if (!plainObject(field)) continue
        // 嵌套对象有的会按契约重建。允许拒绝或丢掉多的字段，不能把它交给业务层。
        const nested = { ...shape, [key]: { ...field, unexpected: true } }
        const checked = validatedArgs(input, nested)
        if (checked !== null) expect(checked).toStrictEqual(expected)
        await method.check(nested, checked)
      }
    }

    await fc.assert(fc.asyncProperty(fc.anything({ maxDepth: 3 }), fc.nat(), async (value, index) => {
      await method.check(value, validatedArgs(input, value))
      if (input === 'none') return
      const shape = accepted[index % accepted.length]
      const keys = Object.keys(shape)
      await method.reject({ ...shape, [`unexpected${index}`]: value })
      if (!keys.length) return
      const key = keys[Math.floor(index / accepted.length) % keys.length]
      const changed = { ...shape, [key]: value }
      await method.check(changed, validatedArgs(input, changed))
    }), { numRuns: 32 })
  } finally {
    method.dispose()
  }
}

describe('1.0 domain inputs', () => {
  it('exercises valid calls and extra fields on the example domain', async () => {
    const reader = exampleDomain.methods.addItem.input
    const example = shapes.find((shape) => validatedArgs(reader, shape) !== null)
    expect(example).toBeDefined()
    const method = createProbe(exampleDomain, 'addItem')
    try {
      await method.check(example, [{ title: '示例' }])
      await method.reject({ ...example, unexpected: true })
    } finally {
      method.dispose()
    }
  })

  for (const domain of domains) {
    describe(domain.id, () => {
      it.each(Object.entries(domain.methods))('%s only forwards checked arguments or refuses in Chinese', async (name, { input }) => {
        await checkMethod(domain, name, input)
      }, 5_000)
    })
  }
})
