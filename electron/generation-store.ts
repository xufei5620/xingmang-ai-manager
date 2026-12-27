import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readDirectoryEntries } from './bounded-directory'
import { accountScope } from './media-root-setup'
import { isRealmRecord } from './realm-account'
import { requireEvidence, type RecoverySession } from './recovery-account'
import { ensureRecoveryDirectory, readRecoveryFile, recoveryDirectoryExists, resumeAccountJson, writeRecoveryJson } from './recovery-files'
import { isRecoveryUuid, parseStrictJson, type RecoveryOwner } from './recovery-inbox-v1'
import type { RecoveryRoot } from './recovery-media-root'
import {
  generationRecordLimit, parseGenerationLedgerEntry, parseGenerationRequest, parseGenerationRun,
  type GenerationKey, type GenerationLedgerEntry, type GenerationRequest, type GenerationRun,
} from './generation-records'

const MAXIMUM_RECORDS = 200_000

interface Revised {
  revision: number
  updatedAt: string
}

/** Both sides of one request. All writes are made while the caller holds the account's locks. */
export interface GenerationStore {
  readonly owner: RecoveryOwner
  readRequest(key: GenerationKey): Promise<GenerationRequest | null>
  writeRequest(before: GenerationRequest | null, next: GenerationRequest): Promise<GenerationRequest>
  projectRequests(projectId: string): Promise<{ requests: GenerationRequest[]; damaged: number }>
  readEntry(key: GenerationKey): Promise<GenerationLedgerEntry | null>
  writeEntry(before: GenerationLedgerEntry | null, next: GenerationLedgerEntry): Promise<GenerationLedgerEntry>
  entries(): Promise<GenerationLedgerEntry[]>
  /** The project id for works made outside any canvas project. One per account, moves with the works. */
  standaloneProject(): Promise<string>
  readRun(runId: string): Promise<GenerationRun | null>
  writeRun(before: GenerationRun | null, next: GenerationRun): Promise<GenerationRun>
}

function assertKey(key: GenerationKey): void {
  requireEvidence(isRecoveryUuid(key.projectId) && isRecoveryUuid(key.requestId))
}

export function createGenerationStore(session: RecoverySession, root: RecoveryRoot, now: () => number): GenerationStore {
  const { owner, assertCurrent } = session
  const ledger = path.join(session.userData, 'budget', 'v1', accountScope(session))

  function requestPath(key: GenerationKey): string {
    assertKey(key)
    return path.join(root.directory, 'requests', 'v1', key.projectId, key.requestId.slice(0, 2), key.requestId + '.json')
  }
  function entryPath(key: GenerationKey): string {
    assertKey(key)
    return path.join(ledger, 'entries', key.projectId, key.requestId.slice(0, 2), key.requestId + '.json')
  }
  function runPath(runId: string): string {
    requireEvidence(isRecoveryUuid(runId))
    return path.join(ledger, 'runs', runId + '.json')
  }

  async function read<T>(file: string, parse: (raw: Buffer) => T): Promise<{ raw: Buffer; value: T } | null> {
    resumeAccountJson(file, assertCurrent, parse)
    const raw = await readRecoveryFile(file, generationRecordLimit)
    assertCurrent()
    return raw && { raw, value: parse(raw) }
  }

  // Compare-and-set on the revision, then read back. A late result can never
  // replace a newer state, and a record nobody could read back is not relied on.
  async function write<T extends Revised>(
    file: string, before: T | null, next: T, parse: (raw: Buffer) => T,
  ): Promise<T> {
    const saved = await read(file, parse)
    requireEvidence(before ? saved && JSON.stringify(saved.value) === JSON.stringify(before) : !saved)
    const value = parse(Buffer.from(JSON.stringify({
      ...next, revision: (before?.revision ?? 0) + 1, updatedAt: new Date(now()).toISOString(),
    })))
    ensureRecoveryDirectory(path.dirname(file))
    await writeRecoveryJson(file, saved?.raw ?? null, value, assertCurrent, (current, backup) => {
      requireEvidence(parse(backup).revision + 1 === parse(current).revision)
    })
    const stored = await read(file, parse)
    requireEvidence(stored && JSON.stringify(stored.value) === JSON.stringify(value))
    return value
  }

  async function* files(directory: string): AsyncGenerator<{ shard: string; id: string; file: string }> {
    if (!recoveryDirectoryExists(directory)) return
    for (const shard of await readDirectoryEntries(directory, 256 + 16, '请求记录')) {
      if (!shard.isDirectory() || !/^[a-f0-9]{2}$/.test(shard.name)) continue
      const folder = path.join(directory, shard.name)
      const names = await readDirectoryEntries(folder, MAXIMUM_RECORDS, '请求记录')
      for (const [index, entry] of names.entries()) {
        const id = /^([a-f0-9-]{36})\.json$/.exec(entry.name)?.[1]
        if (!id || !isRecoveryUuid(id) || !id.startsWith(shard.name)) continue
        if (index % 64 === 63) await new Promise<void>((resolve) => setImmediate(resolve))
        assertCurrent()
        yield { shard: shard.name, id, file: path.join(folder, entry.name) }
      }
    }
  }

  return {
    owner,
    readRequest: async (key) => (await read(requestPath(key), (raw) => parseGenerationRequest(raw, owner, key)))?.value ?? null,
    writeRequest: (before, next) => write(requestPath(next), before, next, (raw) => parseGenerationRequest(raw, owner, next)),
    async projectRequests(projectId) {
      requireEvidence(isRecoveryUuid(projectId))
      const requests: GenerationRequest[] = []
      let damaged = 0
      for await (const { id, file } of files(path.join(root.directory, 'requests', 'v1', projectId))) {
        try {
          const found = await read(file, (raw) => parseGenerationRequest(raw, owner, { projectId, requestId: id }))
          requireEvidence(found)
          requests.push(found.value)
        } catch {
          // Kept as it is. It may be an order that was charged, so it counts as open.
          assertCurrent()
          damaged++
        }
      }
      return { requests, damaged }
    },
    readEntry: async (key) => (await read(entryPath(key), (raw) => parseGenerationLedgerEntry(raw, owner, key)))?.value ?? null,
    writeEntry: (before, next) => write(entryPath(next), before, next, (raw) => parseGenerationLedgerEntry(raw, owner, next)),
    async entries() {
      const result: GenerationLedgerEntry[] = []
      const directory = path.join(ledger, 'entries')
      if (!recoveryDirectoryExists(directory)) return result
      for (const project of await readDirectoryEntries(directory, MAXIMUM_RECORDS, '请求记录')) {
        if (!project.isDirectory() || !isRecoveryUuid(project.name)) continue
        for await (const { id, file } of files(path.join(directory, project.name))) {
          try {
            const found = await read(file, (raw) => parseGenerationLedgerEntry(raw, owner, { projectId: project.name, requestId: id }))
            if (found) result.push(found.value)
          } catch { assertCurrent() }
        }
      }
      return result
    },
    async standaloneProject() {
      const file = path.join(root.directory, 'requests', 'standalone.json')
      const raw = await readRecoveryFile(file, generationRecordLimit)
      assertCurrent()
      if (raw) {
        const value = parseStrictJson(raw, generationRecordLimit)
        requireEvidence(isRealmRecord(value) && isRecoveryUuid(value.projectId)
          && isDeepStrictEqual(value, { version: 1, ...owner, projectId: value.projectId }))
        return value.projectId
      }
      const projectId = randomUUID()
      ensureRecoveryDirectory(path.dirname(file))
      await writeRecoveryJson(file, null, { version: 1, ...owner, projectId }, assertCurrent)
      return projectId
    },
    readRun: async (runId) => (await read(runPath(runId), (raw) => parseGenerationRun(raw, owner, runId)))?.value ?? null,
    writeRun: (before, next) => write(runPath(next.runId), before, next, (raw) => parseGenerationRun(raw, owner, next.runId)),
  }
}
