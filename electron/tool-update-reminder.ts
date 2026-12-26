import path from 'node:path'
import { activeProviderIds, type ActiveProviderId } from './catalog'
import type { ExternalClientStatus, ExternalToolId } from './ipc-contract'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from './safe-local-data'
import type { CliStatus, SystemSnapshot } from './system-service'

/**
 * 「工具有新版本」那条系统通知。原先由界面在开机检测完以后判断，记在界面的本机存储里；1.0 的界面
 * 缩到托盘会关掉，所以判断和记录都搬到主进程。同一个工具同一个目标版本只说一次。
 */
export interface ToolUpdateEntry {
  readonly id: ActiveProviderId | 'codexDesktop' | ExternalToolId
  readonly version: string
}

const fileLabel = '工具更新提醒记录'
const maximumBytes = 8 * 1024
const maximumKeyLength = 160
const unknownVersion = 'unknown'

/**
 * 只算星芒自己更新得了的：通知叫客户回来逐个更新，别的方式装的那份没有「更新」按钮。
 * 官方安装器装的 Claude Code 能换成星芒装的，照常算（同经典界面的 updatesOutsideApp）。
 */
function updatesInApp(id: ActiveProviderId, status: CliStatus): boolean {
  if (status.installSource == null || status.installSource === 'npm') return true
  return id === 'claude' && status.installSource === 'native' && status.uninstall.available === true
}

export function resolveToolUpdates(
  snapshot: Pick<SystemSnapshot, 'clis' | 'desktopApps'>,
  clients: readonly ExternalClientStatus[],
): ToolUpdateEntry[] {
  const entries: ToolUpdateEntry[] = []
  for (const id of activeProviderIds) {
    const status = snapshot.clis[id]
    if (status?.installed && status.updateAvailable && updatesInApp(id, status)) {
      entries.push({ id, version: status.latestVersion ?? unknownVersion })
    }
  }
  // 桌面端按星芒存储桶里有没有新包算：官方清单领先时点「更新」什么也装不上。
  const codex = snapshot.desktopApps.codex
  if (codex.installed && codex.updateState === 'available' && codex.mirrorUpdateAvailable === true) {
    entries.push({ id: 'codexDesktop', version: codex.mirrorVersion ?? codex.latestVersion ?? unknownVersion })
  }
  for (const client of clients) {
    if (client.installed && client.updateAvailable === true && client.latestVersion) {
      entries.push({ id: client.tool, version: client.latestVersion.replace(/^v/, '') })
    }
  }
  return entries
}

/** 通知编号只收 [A-Za-z0-9:._-]，预发布版本号里的别的字符换成 `-`；只用来去重，不用还原。 */
export function buildToolUpdateEventKey(entries: readonly ToolUpdateEntry[]): string {
  const body = [...entries]
    .sort((left, right) => (left.id < right.id ? -1 : 1))
    .map(({ id, version }) => `${id}.${version}`.replace(/[^A-Za-z0-9._-]/g, '-'))
    .join('_')
  return `cli-update:${body}`.slice(0, maximumKeyLength)
}

export interface ToolUpdateReminderStore {
  /** 从没记过给 null；文件坏了抛错。 */
  read(): Promise<Readonly<Record<string, string>> | null>
  write(announced: Readonly<Record<string, string>>): Promise<void>
}

export interface ToolUpdateReminder {
  /** 一次真检测的结果。返回这次有没有提醒。 */
  observe(entries: readonly ToolUpdateEntry[]): Promise<boolean>
}

export function createToolUpdateReminder(options: {
  readonly store: ToolUpdateReminderStore
  readonly notify: (eventKey: string) => unknown
}): ToolUpdateReminder {
  let queue: Promise<unknown> = Promise.resolve()

  async function observe(entries: readonly ToolUpdateEntry[]): Promise<boolean> {
    const announced = await options.store.read()
    const fresh = entries.filter(({ id, version }) => announced?.[id] !== version)
    const next = Object.fromEntries(entries.map(({ id, version }) => [id, version]))
    // 先记再提醒：记不下来就不提醒，免得每次打开都弹同一条。
    if (!announced || fresh.length > 0 || Object.keys(announced).length !== entries.length) await options.store.write(next)
    // 第一次用 1.0：眼前这几个旧版界面多半已经提醒过，只记下，不再说一遍。
    if (!announced || fresh.length === 0) return false
    options.notify(buildToolUpdateEventKey(fresh))
    return true
  }

  return {
    observe(entries) {
      const result = queue.then(() => observe(entries))
      queue = result.catch(() => undefined)
      return result
    },
  }
}

export function createToolUpdateReminderStore(directory: string): ToolUpdateReminderStore {
  const filePath = path.join(directory, 'tool-update-reminders.json')
  return {
    async read() {
      const content = await readSafeUtf8File(filePath, fileLabel, maximumBytes)
      if (content === null) return null
      const value: unknown = JSON.parse(content)
      const announced = typeof value === 'object' && value !== null && 'announced' in value ? value.announced : null
      if (typeof announced !== 'object' || announced === null || Array.isArray(announced)
        || Object.values(announced).some((version) => typeof version !== 'string')) throw new Error(`${fileLabel}格式不正确`)
      return Object.fromEntries(Object.entries(announced).map(([id, version]) => [id, String(version)]))
    },
    async write(announced) {
      ensureSafeDataDirectory(directory, fileLabel)
      await writeAtomicSafeUtf8File(filePath, `${JSON.stringify({ version: 1, announced })}\n`, fileLabel)
    },
  }
}
