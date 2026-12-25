import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  isRecoveryOwner,
  isRecoveryUuid,
  parseRecoveryRecord,
  parseRecoveryState,
  parseStrictJson,
  type RecoveryOwner,
} from './recovery-inbox-v1'

const owner: RecoveryOwner = { siteId: 'solov', userId: '42' }
const otherSite: RecoveryOwner = { siteId: 'solov-api', userId: '42' }
const deliveryId = 'cdccf084-dd81-4c60-8389-4821b3c922d5'
const rootId = '51a02fa8-3d84-4a71-a4b5-abf64aa4565f'
const attemptId = 'e4612b95-5d85-4ba6-be62-9b257591910f'
const sha256 = 'ad'.repeat(32)
const envelope = { ...owner, version: 1, revision: 1, updatedAt: '2024-02-29T23:59:59.123Z' }
const state = { ...envelope, phase: 'scanning' }
const pending = {
  ...envelope, deliveryId, source: 'canvas-video',
  taskId: 'T.056_:-', requestId: '请求 1', projectId: rootId, imageSha256: null,
  phase: 'pending', reason: null, attempt: null, asset: null,
}
const attempt = { attemptId, rootId, generation: 1 }
const basePath = `recovered/v1/${deliveryId}/asset`
const media = { origin: 'media', rootId, relativePath: `${basePath}.mp4`, bytes: 512 * 1024 * 1024, sha256 }
const legacy = { origin: 'legacy', assetId: 'A_-'.repeat(14) + 'a', bytes: 1, sha256 }
const prepared = { ...pending, phase: 'prepared', attempt, asset: media }
const delivered = { ...pending, phase: 'delivered', asset: media }
const image = { ...pending, source: 'stashed-image', taskId: null, requestId: null, projectId: null, imageSha256: sha256 }
const png = { ...media, relativePath: `${basePath}.png`, bytes: 64 * 1024 * 1024 }
const maxBytes = 64 * 1024

function json(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value))
}

function record(value: unknown) {
  return parseRecoveryRecord(json(value), owner, deliveryId)
}

describe('strict recovery JSON', () => {
  it('checks the original byte count and UTF-8 before decoding either file', () => {
    for (const [value, parse] of [
      [state, (raw: Buffer) => parseRecoveryState(raw, owner)],
      [pending, (raw: Buffer) => parseRecoveryRecord(raw, owner, deliveryId)],
    ] as const) {
      const raw = json(value)
      const full = Buffer.concat([raw, Buffer.alloc(maxBytes - raw.length, 32)])
      expect(parse(full)).toEqual(value)
      expect(() => parse(Buffer.concat([full, Buffer.from(' ')]))).toThrow()
    }
    const corrupt = Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xc0, 0xaf]), Buffer.from('"}')])
    expect(() => parseStrictJson(corrupt, maxBytes)).toThrow()
    expect(() => parseStrictJson(json(state), Number.NaN)).toThrow()
  })

  it('keeps scopes separate and rejects duplicate decoded names even in arrays', () => {
    const nested = { a: [{ a: '":{}' }, { a: 'a' }], b: { a: null } }
    expect(parseStrictJson(json(nested), maxBytes)).toEqual(nested)
    for (const input of [
      '{"a":1,"a":1}', '{"a":[{"b":false,"\\u0062":true}]}', '{"\\"":1,"\\u0022":2}',
      '{"__proto__":null,"__proto__":[]}', '{"x":1,}', '{"x":/*comment*/1}', '{} {}', '\ufeff{}',
    ]) {
      expect(() => parseStrictJson(Buffer.from(input), maxBytes)).toThrow()
    }
    const dup = JSON.stringify(prepared).replace('"generation":1', '"generation":0,"\\u0067eneration":1')
    expect(() => parseRecoveryRecord(Buffer.from(dup), owner, deliveryId)).toThrow()
  })

  it('never reflects malformed source text in errors', () => {
    const bad = Buffer.from('{"private-text":private-text}')
    expect(() => parseStrictJson(bad, maxBytes)).toThrow()
    expect(() => parseStrictJson(bad, maxBytes)).not.toThrow(/private-text/)
  })

  it('rejects duplicate arbitrary JSON property names at any object boundary', () => {
    fc.assert(fc.property(fc.string(), (name) => {
      const key = JSON.stringify(name)
      const raw = Buffer.from(`{"x":[{${key}:null,${key}:42}]}`)
      expect(() => parseStrictJson(raw, maxBytes)).toThrow()
    }))
  })
})

describe('recovery inbox v1 identity and takeover state', () => {
  it('requires a canonical owner and a lowercase RFC 4122 v4 id', () => {
    expect(isRecoveryOwner({ ...otherSite, userId: String(Number.MAX_SAFE_INTEGER) })).toBe(true)
    for (const userId of ['0', '-1', '01', ' 1', '1.0', '1e1', '9007199254740992']) {
      expect(isRecoveryOwner({ ...owner, userId })).toBe(false)
    }
    expect(isRecoveryUuid(deliveryId)).toBe(true)
    for (const id of [null, deliveryId.toUpperCase(), deliveryId.replace('-4c60', '-7c60'), deliveryId.replace('-8389', '-c389')]) {
      expect(isRecoveryUuid(id)).toBe(false)
    }
    expect(() => parseRecoveryRecord(json(pending), owner, rootId)).toThrow()
    expect(() => parseRecoveryRecord(json(pending), otherSite, deliveryId)).toThrow()
    expect(() => parseRecoveryState(json(state), { ...owner, userId: '43' })).toThrow()
  })

  it('accepts both takeover phases, rejecting missing, extra or coerced fields and non-canonical dates', () => {
    expect(parseRecoveryState(json(state), owner)).toEqual(state)
    const active = { ...state, ...otherSite, phase: 'active', revision: Number.MAX_SAFE_INTEGER }
    expect(parseRecoveryState(json(active), otherSite)).toEqual(active)
    for (const edit of [
      { version: 2 }, { version: '1' }, { revision: 0 }, { revision: 1.2 }, { revision: 2 ** 53 },
      { updatedAt: '2025-02-29T23:59:59.123Z' }, { updatedAt: '2024-02-29T23:59:59Z' },
      { updatedAt: '2024-02-29T23:59:59.123+00:00' }, { updatedAt: null }, { userId: 42 },
      { siteId: 'xm' }, { phase: 'pending' }, { phase: undefined }, { sessionRevision: 1 },
    ]) {
      expect(() => parseRecoveryState(json({ ...state, ...edit }), owner)).toThrow()
    }
  })

  it('does not round a fractional revision into an existing integer revision', () => {
    const raw = (number: string) => Buffer.from(JSON.stringify(state).replace('"revision":1', '"revision":' + number))
    expect(parseRecoveryState(raw('10.0e-1'), owner)).toEqual(state)
    expect(() => parseRecoveryState(raw('1.0000000000000001'), owner)).toThrow()
    expect(() => parseRecoveryState(raw('90071992547409911e-1'), owner)).toThrow()
  })
})

describe('recovery inbox v1 deliveries', () => {
  it('retains each proven phase, source and locator without normalizing the evidence', () => {
    for (const entry of [
      pending, { ...pending, attempt }, { ...pending, taskId: null, reason: 'unconfirmed' },
      { ...pending, requestId: 'canvas-run:run-001:node-002' },
      { ...pending, taskId: 'a'.repeat(256), requestId: 'a'.repeat(160), projectId: null },
      { ...pending, source: 'chat-video', requestId: null, reason: 'conflict' },
      prepared, { ...prepared, reason: 'invalid' }, delivered, { ...delivered, asset: legacy, reason: 'unavailable' },
      image, { ...image, phase: 'prepared', attempt, asset: png },
      ...['png', 'jpg', 'webp'].map((ext) => ({ ...image, phase: 'delivered', asset: { ...png, relativePath: `${basePath}.${ext}` } })),
    ]) {
      expect(record(entry)).toEqual(entry)
    }
  })

  it('requires every field, including explicit nulls, and refuses foreign fields at any level', () => {
    for (const key of Object.keys(pending)) expect(() => record({ ...pending, [key]: undefined })).toThrow()
    for (const entry of [
      { ...pending, prompt: 'private-text' }, { ...prepared, attempt: { ...attempt, path: 'private-text' } },
      { ...prepared, asset: { ...media, assetId: legacy.assetId } }, { ...delivered, asset: { ...legacy, rootId } },
    ]) {
      expect(() => record(entry)).toThrow()
    }
  })

  it('checks identifiers and keeps requests without task ids out of every delivery attempt', () => {
    for (const edit of [
      { taskId: '-x' }, { taskId: 'a'.repeat(257) }, { taskId: 1 }, { requestId: '' }, { requestId: 'a'.repeat(161) },
      { requestId: 'one\ntwo' }, { requestId: 'a\u007f' }, { requestId: 'https://invalid.test/file' },
      { requestId: 'C:\\temp\\file' }, { requestId: '/tmp/x' }, { projectId: 'a'.repeat(35) },
      { imageSha256: sha256 }, { source: 'video' }, { phase: 'done' }, { reason: 'ok' },
      { taskId: null }, { taskId: null, requestId: null, reason: 'unconfirmed' },
      { taskId: null, reason: 'unconfirmed', attempt }, { taskId: null, reason: 'conflict', phase: 'delivered', asset: legacy },
    ]) {
      expect(() => record({ ...pending, ...edit })).toThrow()
    }
  })

  it('checks attempt identity, root generation and the permitted phase/asset combinations', () => {
    for (const bad of [
      { ...pending, asset: media }, { ...prepared, attempt: null }, { ...prepared, asset: null },
      { ...prepared, asset: legacy }, { ...prepared, attempt: { ...attempt, rootId: deliveryId } },
      { ...prepared, attempt: { ...attempt, attemptId: attemptId.toUpperCase() } },
      { ...prepared, attempt: { ...attempt, generation: 0 } }, { ...prepared, attempt: { ...attempt, generation: '1' } },
      { ...delivered, attempt }, { ...delivered, asset: null }, { ...delivered, asset: { ...legacy, assetId: 'a'.repeat(42) } },
    ]) {
      expect(() => record(bad)).toThrow()
    }
  })

  it('binds media to the exact source, path, digest and size limit', () => {
    for (const edit of [
      { taskId: 'a' }, { requestId: 'a' }, { projectId: rootId }, { imageSha256: null },
      { imageSha256: sha256.toUpperCase() }, { asset: legacy }, { asset: media },
      { asset: { ...png, bytes: png.bytes + 1 } }, { asset: { ...png, sha256: '0'.repeat(64) } },
    ]) {
      expect(() => record({ ...image, phase: 'delivered', asset: png, ...edit })).toThrow()
    }
    for (const edit of [
      { bytes: media.bytes + 1 }, { bytes: '1' }, { bytes: 0 }, { sha256: sha256.toUpperCase() },
      { rootId: 'x' }, { origin: 'file' }, { relativePath: png.relativePath }, { relativePath: `/${media.relativePath}` },
      { relativePath: media.relativePath.replace(deliveryId, rootId) }, { relativePath: `${basePath}.mp4/../asset.mp4` },
    ]) {
      expect(() => record({ ...delivered, asset: { ...media, ...edit } })).toThrow()
    }
  })
})
