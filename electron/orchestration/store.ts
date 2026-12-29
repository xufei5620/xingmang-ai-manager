import path from 'node:path'
import { readDirectoryEntries } from '../bounded-directory'
import { assertNoReparseComponents, ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import { maximumResultLength } from './answer-block'
import type { StoredTeamwork, TeamworkOwner } from './state'

const label = '分工记录'
const maximumFileBytes = 8 * 1024 * 1024
const maximumRecords = 2_000
const identifierPattern = /^[A-Za-z0-9_-]{1,100}$/

const teamStatuses = ['planning', 'plan-failed', 'awaiting-start', 'running', 'stopped', 'summarizing', 'completed']
const taskStatuses = ['waiting', 'running', 'awaiting-approval', 'awaiting-answer', 'checking', 'reworking', 'interrupted', 'needs-decision', 'stopped', 'skipped', 'completed']
const permissionModes = ['ask', 'accept-edits', 'auto', 'full-access']
const roundStates = ['prepared', 'sending', 'accepted', 'completed', 'failed', 'stopped', 'unconfirmed']

export interface TeamworkStore {
  load(owner: TeamworkOwner): Promise<ReadonlyArray<StoredTeamwork>>
  save(team: StoredTeamwork): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasTexts(value: Record<string, unknown>, names: ReadonlyArray<string>): boolean {
  return names.every((name) => typeof value[name] === 'string')
}

function hasLists(value: Record<string, unknown>, names: ReadonlyArray<string>): boolean {
  return names.every((name) => Array.isArray(value[name]))
}

function isTextList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isPlannedTask(value: unknown): boolean {
  return isRecord(value) && hasTexts(value, ['taskId', 'title', 'goal']) && ['requirements', 'steps', 'reads', 'after'].every((name) => isTextList(value[name]))
    && Array.isArray(value.writes) && value.writes.every((file) => isRecord(file) && hasTexts(file, ['relative', 'key']) && typeof file.exists === 'boolean') && typeof value.writesAnywhere === 'boolean'
}

function isStoredTask(value: unknown): boolean {
  return isRecord(value) && isPlannedTask(value.plan) && hasTexts(value, ['providerId', 'suggestedProviderId', 'lastText'])
    && (value.resultText === undefined || (typeof value.resultText === 'string' && value.resultText.length <= maximumResultLength))
    && (value.earlierSeen === undefined || typeof value.earlierSeen === 'string')
    && (value.partialText === undefined || (typeof value.partialText === 'string' && value.partialText.length <= maximumResultLength))
    && taskStatuses.includes(String(value.status)) && ['work', 'review'].includes(String(value.phase)) && ['work', 'continue', 'rework', 'note'].includes(String(value.next))
    && ['blockedBy', 'consented', 'notes', 'changed'].every((name) => isTextList(value[name])) && Array.isArray(value.reviews) && value.reviews.every(isRecord)
    && (value.execution === undefined || (isRecord(value.execution) && isTextList(value.execution.changed)
      && (value.execution.deleted === undefined || isTextList(value.execution.deleted))
      && (value.execution.previous === undefined || typeof value.execution.previous === 'boolean')
      && (value.execution.reviewDenied === undefined || isTextList(value.execution.reviewDenied))
      && isTextList(value.execution.denied) && typeof value.execution.uncertain === 'boolean'))
    && (value.notesDone === undefined || Number.isSafeInteger(value.notesDone))
    && (value.ignoredNotes === undefined || (Array.isArray(value.ignoredNotes) && value.ignoredNotes.every((index) => Number.isSafeInteger(index))))
    && ['stage', 'automaticReworks', 'stepsDone'].every((name) => Number.isSafeInteger(value[name]))
    && ['removed', 'noteWaiting', 'contextOmitted', 'unchecked'].every((name) => typeof value[name] === 'boolean')
    && (value.interruption === null || isRecord(value.interruption)) && (value.decision === null || isRecord(value.decision))
}

function isStoredTeamwork(value: unknown): value is StoredTeamwork {
  return isRecord(value) && value.schemaVersion === 1 && hasTexts(value, ['teamworkId', 'conversationId', 'projectId', 'folderName', 'coordinatorProviderId', 'request', 'title', 'updatedAt'])
    && isRecord(value.owner) && isRecord(value.folder) && hasTexts(value.folder, ['requested', 'real'])
    && permissionModes.includes(String(value.permissionMode)) && teamStatuses.includes(String(value.status))
    && (value.initialCoordinator === undefined || (isRecord(value.initialCoordinator)
      && typeof value.initialCoordinator.coordinatorProviderId === 'string'
      && (value.initialCoordinator.modelId === undefined || typeof value.initialCoordinator.modelId === 'string')
      && (value.initialCoordinator.reasoningEffort === undefined || typeof value.initialCoordinator.reasoningEffort === 'string')))
    && Number.isSafeInteger(value.revision) && Number.isSafeInteger(value.allowance) && typeof value.reviewEnabled === 'boolean'
    && hasLists(value, ['providers', 'tasks', 'rounds', 'requestIds', 'entries', 'summary'])
    && (value.tasks as unknown[]).every(isStoredTask) && (value.entries as unknown[]).every(isRecord) && isTextList(value.summary) && isTextList(value.requestIds)
    && (value.providers as unknown[]).every((item) => isRecord(item) && hasTexts(item, ['providerId', 'displayName', 'billingSource']))
    && (value.rounds as unknown[]).every((item) => isRecord(item) && hasTexts(item, ['roundId', 'purpose', 'providerId']) && roundStates.includes(String(item.state))
      && (item.requestSent === undefined || typeof item.requestSent === 'boolean')
      && (item.coordinatorRejected === undefined || typeof item.coordinatorRejected === 'boolean'))
}

/** 每组分工一个文件，按站点和账号分开放。 */
export function createTeamworkStore(rootDirectory: string): TeamworkStore {
  function directoryOf(owner: TeamworkOwner): string {
    return path.join(rootDirectory, `${owner.siteId}-${owner.userId}`)
  }

  return {
    async load(owner) {
      const directory = directoryOf(owner)
      let names: string[]
      try {
        assertNoReparseComponents(directory, label)
        names = (await readDirectoryEntries(directory, maximumRecords, label)).filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map(({ name }) => name)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
      const teams: StoredTeamwork[] = []
      for (const name of names) {
        try {
          const text = await readSafeUtf8File(path.join(directory, name), label, maximumFileBytes)
          const value: unknown = text === null ? null : JSON.parse(text)
          if (isStoredTeamwork(value) && `${value.teamworkId}.json` === name && value.owner.siteId === owner.siteId && value.owner.userId === owner.userId) teams.push(value)
        } catch {
          // 一份坏了不能连累别的；文件留着，方便以后找回。
        }
      }
      return teams
    },

    async save(team) {
      if (!identifierPattern.test(team.teamworkId)) throw new Error('分工编号无效')
      const text = JSON.stringify(team)
      if (Buffer.byteLength(text) > maximumFileBytes) throw new Error('分工记录过大')
      ensureSafeDataDirectory(directoryOf(team.owner), label)
      await writeAtomicSafeUtf8File(path.join(directoryOf(team.owner), `${team.teamworkId}.json`), text, label)
    },
  }
}
