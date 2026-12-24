import { isActiveProviderId, isRetiredProviderId, type ActiveProviderId } from '../catalog'
import type { WorkbenchToolInstallation } from '../workbench-tool-state'
import type { OrcaToolHostStatus } from './orca-tool-catalog'
import {
  captureLocalOrcaInspection, inspectLocalOrcaTools, orcaTerminalInstallation, type LocalOrcaInspection,
} from './orca-tool-inspection'

interface OrcaDetectionOptions<Id extends string> {
  readonly disabledTuiAgents: readonly Id[]
  readonly agentCmdOverrides: Partial<Record<Id, string>>
}

interface OrcaChatObservation {
  readonly agent: string
  readonly state: 'available' | 'refused' | 'unknown'
  readonly reason?: string
  readonly chatProgram?: 'available' | 'installable' | 'missing' | 'unknown'
}

// The workbench bundle supplies these exports and its own runtime's bound methods.
// Importing its preflight module here would pull the whole vendor tree into the main build.
export interface LocalOrcaInventoryHost<Id extends string = string> {
  readonly TUI_AGENT_AUTO_PICK_ORDER: readonly Id[]
  readonly TUI_AGENT_DISPLAY_NAMES: Readonly<Record<Id, string>>
  readonly KNOWN_TUI_AGENT_DETECTION_COMMANDS: readonly {
    readonly id: Id
    readonly unsupportedRuntimes?: readonly (NodeJS.Platform | 'wsl')[]
  }[]
  readonly STRUCTURED_AGENT_RUNTIME_METADATA: readonly { readonly definition: { readonly agent: string } }[]
  getSettings(): OrcaDetectionOptions<Id>
  refreshAgentsOnHost(
    host: LocalHost,
    options: OrcaDetectionOptions<Id> & { readonly onlyTuiAgent?: Id },
    userInitiated: boolean,
    background?: { previousAgents: readonly string[] },
  ): Promise<{ readonly agents: readonly string[], readonly shellHydrationOk: boolean }>
  /** Fresh read-only observations for exactly these IDs. The shared subscription replays
   * stale health and runs version probes for every registration, even disabled tools. */
  readLocalChatAvailability?(
    host: LocalHost,
    selection: { readonly ids: readonly Id[], readonly agentCmdOverrides: Readonly<Partial<Record<Id, string>>> },
  ): Promise<readonly OrcaChatObservation[]>
}

type LocalHost = { readonly kind: 'local' }
type LocalFacts = Required<Pick<LocalOrcaInspection, 'localAvailability' | 'terminalDetectionFailed'>>
type LocalProbes = Omit<LocalOrcaInspection, 'catalog' | keyof LocalFacts>
type Scan = 'background' | 'refresh' | 'install'

// A local host with a project context can still target WSL. Never accept routing from a caller.
const nativeHost: LocalHost = Object.freeze({ kind: 'local' })

function readOptions<Id extends string>(host: LocalOrcaInventoryHost<Id>, ids: readonly Id[], onlyTuiAgent?: Id) {
  try {
    const settings = host.getSettings()
    if (!Array.isArray(settings.disabledTuiAgents)) return null
    const disabled = new Set(settings.disabledTuiAgents)
    const agentCmdOverrides: Partial<Record<Id, string>> = {}
    const disabledTuiAgents: Id[] = []
    for (const id of ids) {
      if (disabled.has(id) || isRetiredProviderId(id)) {
        disabledTuiAgents.push(id)
        continue
      }
      if (onlyTuiAgent && id !== onlyTuiAgent) continue
      const command = settings.agentCmdOverrides[id]
      if (command?.trim()) agentCmdOverrides[id] = command
    }
    return { disabledTuiAgents, agentCmdOverrides }
  } catch {
    // Without launch settings an empty PATH search cannot rule out a configured command.
    return null
  }
}

async function boundedProbe<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 10_000) }),
    ])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function chatStatus(row: OrcaChatObservation): OrcaToolHostStatus['chat'] {
  if (row.state === 'refused') {
    if (row.reason === 'too-old') return 'too-old'
    return row.reason === 'windows' || row.reason === 'agent' ? 'unsupported' : 'unknown'
  }
  if (row.chatProgram === 'missing' || row.chatProgram === 'installable') return 'not-installed'
  return row.state === 'available' && row.chatProgram === 'available' ? 'available' : 'unknown'
}

function selectedOverrides<Id extends string>(ids: readonly Id[], options: OrcaDetectionOptions<Id>) {
  const selected: Partial<Record<Id, string>> = {}
  for (const id of ids) {
    const command = options.agentCmdOverrides[id]
    if (command) selected[id] = command
  }
  return selected
}

async function inspectChats<Id extends string>(
  host: LocalOrcaInventoryHost<Id>, ids: readonly Id[], options: OrcaDetectionOptions<Id>,
) {
  const read = host.readLocalChatAvailability?.bind(host)
  if (!read || !ids.length) return null
  const rows = await boundedProbe(() => read(nativeHost, { ids, agentCmdOverrides: selectedOverrides(ids, options) }))
  if (!Array.isArray(rows) || !rows.every(row => typeof row?.agent === 'string')) return null
  return new Map(rows.map(row => [row.agent, chatStatus(row)]))
}

export function createLocalOrcaToolInventory<Id extends string>(host: LocalOrcaInventoryHost<Id>, probes: LocalProbes) {
  const ids = [...new Set(host.TUI_AGENT_AUTO_PICK_ORDER)]
  const catalog = ids.map(id => ({ id, label: host.TUI_AGENT_DISPLAY_NAMES[id] }))
  const supported = new Set(host.KNOWN_TUI_AGENT_DETECTION_COMMANDS
    .filter(command => !command.unsupportedRuntimes?.includes(process.platform)).map(command => command.id))
  const unlisted = [...new Set(host.KNOWN_TUI_AGENT_DETECTION_COMMANDS.map(command => command.id))]
    .filter(id => !ids.includes(id))
  const registered = new Set(host.STRUCTURED_AGENT_RUNTIME_METADATA.map(row => row.definition.agent))
  let previous: { owner: string, agents: readonly Id[] } | undefined
  let latest: symbol | undefined

  async function scan<T>(mode: Scan, project: (facts: LocalFacts) => T | Promise<T>, onlyTuiAgent?: Id): Promise<T> {
    const { siteId, userId, sessionRevision, assertCurrent } = captureLocalOrcaInspection(probes)
    const owner = JSON.stringify([siteId, userId, sessionRevision])
    const ticket = Symbol()
    if (!onlyTuiAgent) latest = ticket
    const options = readOptions(host, ids, onlyTuiAgent)
    const disabled = new Set(options?.disabledTuiAgents)
    const enabled = ids.filter(id => !disabled.has(id) && (!onlyTuiAgent || id === onlyTuiAgent))
    const terminals = enabled.filter(id => supported.has(id))
    // These are only a comparison hint for Orca's background change notification.
    // Never merge a prior list into detection, even when the current PATH is incomplete.
    const previousAgents = previous?.owner === owner ? previous.agents.filter(id => terminals.includes(id)) : []
    const [detection, chats] = await Promise.all([
      options && terminals.length ? boundedProbe(async () => {
        const selection = {
          disabledTuiAgents: [...options.disabledTuiAgents, ...unlisted],
          agentCmdOverrides: selectedOverrides(terminals, options),
          ...(onlyTuiAgent ? { onlyTuiAgent } : {}),
        }
        const result = mode === 'background'
          ? await host.refreshAgentsOnHost(nativeHost, selection, false, { previousAgents })
          : await host.refreshAgentsOnHost(nativeHost, selection, true)
        if (!Array.isArray(result.agents) || !result.agents.every(id => typeof id === 'string')) return null
        if (onlyTuiAgent && result.agents.some(id => id !== onlyTuiAgent)) return null
        const agents = terminals.filter(id => result.agents.includes(id))
        return { agents, complete: result.shellHydrationOk === true }
      }) : null,
      mode !== 'install' && options ? inspectChats(host, enabled.filter(id => registered.has(id)), options) : null,
    ])
    function assertSnapshot() {
      assertCurrent()
      if (!options) return
      const current = readOptions(host, ids, onlyTuiAgent)
      if (!current || current.disabledTuiAgents.length !== disabled.size
        || current.disabledTuiAgents.some(id => !disabled.has(id))
        || ids.some(id => options.agentCmdOverrides[id] !== current.agentCmdOverrides[id])) {
        throw new Error('工具设置已变化，请重新检测。')
      }
    }
    assertSnapshot()
    // This list describes what Orca can launch. It includes desktop fallbacks and
    // managed copies, so never forward it as independent installation evidence.
    const detectedTerminals = new Set(detection?.agents)
    const localAvailability = new Map<string, OrcaToolHostStatus>()
    for (const id of onlyTuiAgent ? [onlyTuiAgent] : ids) {
      // A stock/managed hit cannot say whether the custom launch command works.
      const terminal = !supported.has(id) ? 'unsupported' : disabled.has(id) ? 'disabled'
        : options?.agentCmdOverrides[id] ? 'unknown'
          : detectedTerminals.has(id) ? 'available' : detection?.complete ? 'not-installed' : 'unknown'
      const chat = !registered.has(id) ? 'unsupported' : disabled.has(id) ? 'disabled' : chats?.get(id) ?? 'unknown'
      localAvailability.set(id, { terminal, chat })
    }
    const result = await project({ localAvailability, terminalDetectionFailed: !detection?.complete })
    assertSnapshot()
    if (latest === ticket && detection?.complete) previous = { owner, agents: detection.agents }
    return result
  }

  function inspect(mode: Scan) {
    return scan(mode, facts => inspectLocalOrcaTools({ ...probes, catalog, ...facts }))
  }

  return {
    inspect: () => inspect('background'),
    refresh: () => inspect('refresh'),
    async inspectForInstall() {
      const { cli, desktops } = await inspect('install')
      return { cli, desktops }
    },
    async inspectTerminalForInstall(id: ActiveProviderId | 'antigravity'): Promise<WorkbenchToolInstallation> {
      const target = ids.find(candidate => candidate === id)
      if (!target || (!isActiveProviderId(id) && id !== 'antigravity')) return 'unsupported'
      return scan('install', async facts => {
        const status = facts.localAvailability.get(id)?.terminal
        const local = probes.inspectLocalCli
        if (id === 'antigravity' || status !== 'available' || !local) {
          return orcaTerminalInstallation(id, status, facts.terminalDetectionFailed)
        }
        // A newly discovered launcher may still be Orca's copy. Only an independent
        // hit may short-circuit the installer's own final file check.
        const found = await boundedProbe(() => local(id))
        return orcaTerminalInstallation(id, status, facts.terminalDetectionFailed,
          found === true ? 'installed' : found === false ? 'not-detected' : 'failed')
      }, target)
    },
  }
}
