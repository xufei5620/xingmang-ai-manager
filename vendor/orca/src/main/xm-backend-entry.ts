import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type SyncDatabase from './sqlite/sync-database'
import {
  setAppEnvironment,
  type AppEnvironment,
  type AppPathName
} from '../shared/app-lifecycle/app-environment'
import { initOrcaProfilePaths, getOrcaProfileStateDatabaseFile } from './orca-profiles/profile-storage-paths'
import { initDataPath } from './persistence/loading-store/user-data-path'
import { openWritableProfileStateDatabase } from './persistence/profile-state/database/profile-state-database'
import {
  installXmDecloudNetworkGuard,
  type XmDecloudNetworkGuardHandle
} from './xm-decloud-guard'

export interface ParentPortMessageEvent {
  readonly data?: unknown
}

export interface ParentPortLike {
  on(event: 'message', listener: (event: ParentPortMessageEvent) => void): unknown
  postMessage(message: unknown): void
  start?: () => void
}

export interface BackendLeaseEnv {
  readonly siteId: 'xm' | 'api'
  readonly userId: number
  readonly sessionRevision: number
  readonly userDataPath: string
  readonly appVersion: string
  readonly packaged: boolean
}

const DEFAULT_PROFILE_ID = 'default'
const TENANT_DB_RELATIVE_PATH = 'profiles/default/profile-state.db'

export function parseBackendEnv(env: NodeJS.ProcessEnv = process.env): BackendLeaseEnv {
  const siteId = env.XM_ORCA_SITE_ID
  if (siteId !== 'xm' && siteId !== 'api') {
    throw new Error(`非法的 XM_ORCA_SITE_ID: ${String(siteId)}`)
  }
  const userId = Number(env.XM_ORCA_USER_ID)
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error(`非法的 XM_ORCA_USER_ID: ${String(env.XM_ORCA_USER_ID)}`)
  }
  const sessionRevision = Number(env.XM_ORCA_SESSION_REVISION)
  if (!Number.isInteger(sessionRevision) || sessionRevision < 0) {
    throw new Error(`非法的 XM_ORCA_SESSION_REVISION: ${String(env.XM_ORCA_SESSION_REVISION)}`)
  }
  const userDataPath = env.XM_ORCA_USER_DATA_PATH?.trim() ?? ''
  if (!userDataPath || !path.isAbsolute(userDataPath)) {
    throw new Error('XM_ORCA_USER_DATA_PATH 必须为绝对路径')
  }
  const appVersion = env.XM_ORCA_APP_VERSION?.trim() || '1.0.0-dev'
  const packaged = env.XM_ORCA_PACKAGED === '1'
  return {
    siteId,
    userId,
    sessionRevision,
    userDataPath: path.resolve(userDataPath),
    appVersion,
    packaged
  }
}

function createIsolatedBackendEnvironment(
  config: BackendLeaseEnv,
  willQuitHandlers: Array<() => void>,
  onExit: (code: number) => void
): AppEnvironment {
  return {
    getPath(name: AppPathName): string {
      switch (name) {
        case 'userData':
        case 'home':
        case 'appData':
          return config.userDataPath
        case 'logs':
          return path.join(config.userDataPath, 'logs')
        case 'downloads':
          return path.join(config.userDataPath, 'downloads')
        case 'temp':
          return os.tmpdir()
        case 'exe':
          return process.execPath
      }
    },
    getAppPath: () => __dirname,
    getVersion: () => config.appVersion,
    isPackaged: () => config.packaged,
    onWillQuit: (handler: () => void) => {
      willQuitHandlers.push(handler)
    },
    exit: (code = 0) => {
      onExit(code)
    },
    getAppMetrics: () => []
  }
}

function readParentPort(): ParentPortLike | null {
  const raw: unknown = Reflect.get(process, 'parentPort')
  if (
    raw &&
    typeof raw === 'object' &&
    typeof Reflect.get(raw, 'postMessage') === 'function' &&
    typeof Reflect.get(raw, 'on') === 'function'
  ) {
    return raw as ParentPortLike
  }
  return null
}

function sendControlMessage(parentPort: ParentPortLike | null, payload: unknown): void {
  if (parentPort) {
    parentPort.postMessage(payload)
    return
  }
  if (typeof process.send === 'function') {
    process.send(payload)
  }
}

export function startXmBackendProcess(): void {
  const guard: XmDecloudNetworkGuardHandle = installXmDecloudNetworkGuard()
  const config = parseBackendEnv(process.env)
  const startedAt = Date.now()
  const willQuitHandlers: Array<() => void> = []

  fs.mkdirSync(config.userDataPath, { recursive: true })

  let openedDb: SyncDatabase | null = null
  let schemaVersion = 0
  let shuttingDown = false
  const parentPort = readParentPort()

  const closeResources = (): void => {
    while (willQuitHandlers.length > 0) {
      const handler = willQuitHandlers.pop()
      try {
        handler?.()
      } catch {
        // Ignore teardown handler failures during exit
      }
    }
    if (openedDb) {
      try {
        openedDb.close()
      } catch {
        // Best-effort SQLite close during process exit
      }
      openedDb = null
    }
  }

  const exitCleanly = (code = 0): void => {
    if (shuttingDown) return
    shuttingDown = true
    closeResources()
    process.exit(code)
  }

  setAppEnvironment(createIsolatedBackendEnvironment(config, willQuitHandlers, exitCleanly))
  initDataPath()
  initOrcaProfilePaths()

  const databaseFile = getOrcaProfileStateDatabaseFile(DEFAULT_PROFILE_ID, config.userDataPath)
  const opened = openWritableProfileStateDatabase(databaseFile, DEFAULT_PROFILE_ID)
  const activeDb = opened.db
  openedDb = activeDb
  const versionRow = activeDb.prepare('PRAGMA user_version').get()
  schemaVersion =
    versionRow && typeof versionRow === 'object' && 'user_version' in versionRow
      ? Number(Reflect.get(versionRow, 'user_version'))
      : 0

  const handleMessage = (rawMessage: unknown): void => {
    if (!rawMessage || typeof rawMessage !== 'object') return
    const type = Reflect.get(rawMessage, 'type')
    const requestId = Reflect.get(rawMessage, 'requestId')

    if (type === 'ping') {
      sendControlMessage(parentPort, {
        type: 'pong',
        requestId: typeof requestId === 'string' ? requestId : '',
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        blockedCloudAttempts: guard.getBlockedAttempts().length,
        dbOpen: openedDb !== null,
        decloudActive: guard.isActive(),
        tenantStorageRelativePath: TENANT_DB_RELATIVE_PATH
      })
      return
    }

    if (type === 'shutdown') {
      closeResources()
      sendControlMessage(parentPort, {
        type: 'shutdown-ack',
        requestId: typeof requestId === 'string' ? requestId : ''
      })
      exitCleanly(0)
    }
  }

  if (parentPort) {
    parentPort.on('message', (event) => handleMessage(event?.data))
    parentPort.start?.()
  } else {
    process.on('message', handleMessage)
    process.on('disconnect', () => exitCleanly(0))
  }

  process.on('SIGTERM', () => exitCleanly(0))
  process.on('SIGINT', () => exitCleanly(0))

  sendControlMessage(parentPort, {
    type: 'ready',
    helperId: 'orca-backend',
    pid: process.pid,
    lease: {
      siteId: config.siteId,
      userId: config.userId,
      sessionRevision: config.sessionRevision
    },
    schemaVersion,
    decloudActive: guard.isActive(),
    tenantStorageRelativePath: TENANT_DB_RELATIVE_PATH
  })
}

const runningInUtilityPort = Boolean(readParentPort())
const isMainModule = typeof require !== 'undefined' && require.main === module

if (runningInUtilityPort || isMainModule) {
  try {
    startXmBackendProcess()
  } catch (error) {
    const parentPort = readParentPort()
    const message = error instanceof Error ? error.message : String(error)
    sendControlMessage(parentPort, { type: 'startup-error', message })
    process.exit(1)
  }
}
