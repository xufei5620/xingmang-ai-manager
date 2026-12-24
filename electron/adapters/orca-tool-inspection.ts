import { activeProviderIds, type ActiveProviderId } from '../catalog'
import type { StoredManagedCliKey } from '../managed-cli-key-store'
import type { WorkbenchDesktopInspection, LocalWorkbenchDesktopOptions } from '../workbench-desktop-inspection'
import { createLocalWorkbenchDesktopProbes, inspectWorkbenchDesktops } from '../workbench-desktop-inspection'
import {
  workbenchCliConfiguration, type WorkbenchCliConfiguration, type WorkbenchToolInstallation, type WorkbenchToolState,
} from '../workbench-tool-state'
import type { OrcaAdapterLease } from './orca'
import {
  buildOrcaToolCatalog, type OrcaToolCatalogEntry, type OrcaBindableToolId, type OrcaToolHostStatus, type OrcaToolSource,
} from './orca-tool-catalog'

type HostConfig = Readonly<Record<ActiveProviderId, WorkbenchCliConfiguration>>
interface SharedCodexEvidence {
  readonly owner: string
  readCodexConfiguration(): WorkbenchCliConfiguration
  inspectCodexOfficialCredentials(): boolean | null
}

/** Main-process dependencies for one local host. Remote availability is never local installation evidence. */
export interface LocalOrcaInspection {
  currentLease(): OrcaAdapterLease | null
  readonly catalog: readonly OrcaToolSource[]
  readonly localAvailability: ReadonlyMap<string, OrcaToolHostStatus>
  /** A failed PATH probe is never evidence that a missing command should be installed. */
  readonly terminalDetectionFailed?: boolean
  /** Orca merges default binaries, managed installs and overrides. A hit does not prove the override can launch. */
  readonly detectedTerminals?: ReadonlySet<string>
  readCachedKeys(): Promise<readonly StoredManagedCliKey[]>
  inspectLocalCli?(id: ActiveProviderId): Promise<boolean>
  getConfig(preview: false, keys: readonly StoredManagedCliKey[]): { providers: HostConfig }
  inspectOfficialLogin?(provider: ActiveProviderId): boolean | null
  inspectDesktops(evidence: SharedCodexEvidence): Promise<WorkbenchDesktopInspection>
  inspectAntigravity(): Promise<{ cli: WorkbenchToolState; desktop: WorkbenchToolState }>
  inspectHarness(): Promise<WorkbenchToolState>
}

export interface LocalOrcaTools {
  readonly catalog: readonly OrcaToolCatalogEntry[]
  readonly cli: Readonly<Record<OrcaBindableToolId, WorkbenchToolState>>
  readonly desktops: WorkbenchDesktopInspection & { readonly antigravity: WorkbenchToolState }
}

export function localDesktopInspection(options: Omit<LocalWorkbenchDesktopOptions, keyof SharedCodexEvidence>) {
  return (evidence: SharedCodexEvidence) =>
    inspectWorkbenchDesktops(createLocalWorkbenchDesktopProbes({ ...options, ...evidence }))
}

function unavailable(): WorkbenchToolState {
  return { installation: 'failed', configuration: 'unknown', officialCredentials: 'unknown' }
}

function project(state: WorkbenchToolState): WorkbenchToolState {
  const { installation, configuration, officialCredentials } = state
  return { installation, configuration, officialCredentials }
}

function invalidSession(): never {
  throw new Error('登录状态已变化，请重新检测工具。')
}

export function captureLocalOrcaInspection(deps: Pick<LocalOrcaInspection, 'currentLease'>) {
  const lease = deps.currentLease()
  if (!lease) invalidSession()
  const { siteId, userId, sessionRevision } = lease
  if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0
    || !Number.isSafeInteger(sessionRevision) || sessionRevision < 0) invalidSession()
  const assertCurrent = () => {
    const now = deps.currentLease()
    if (now?.siteId !== siteId || now.userId !== userId || now.sessionRevision !== sessionRevision) invalidSession()
  }
  return { siteId, userId, sessionRevision, assertCurrent }
}

export function orcaTerminalInstallation(
  status: OrcaToolHostStatus['terminal'] | undefined,
  detected: boolean,
  detectionFailed: boolean,
): WorkbenchToolInstallation {
  if (status === 'unsupported') return 'unsupported'
  if (!status || status === 'disabled') return 'unknown'
  if (status === 'available' || detected) return 'installed'
  if (detectionFailed) return 'failed'
  return status === 'not-installed' ? 'not-detected' : 'unknown'
}

export async function inspectLocalOrcaTools(deps: LocalOrcaInspection): Promise<LocalOrcaTools> {
  const { siteId, userId, assertCurrent } = captureLocalOrcaInspection(deps)
  async function probe<T>(read: () => Promise<T>, fallback: T): Promise<T> {
    assertCurrent()
    try { return await read() } catch { return fallback } finally { assertCurrent() }
  }
  // Snapshot only the catalog fields that can be shown. No arbitrary launch arguments or environment.
  const catalog = buildOrcaToolCatalog(deps.catalog, deps.localAvailability)
  // The display catalog hides fully unsupported tools. Retain their platform verdict,
  // but never trust a detection for an ID outside this host's catalog.
  const terminals = new Map(deps.catalog.map(({ id }) => [id, deps.localAvailability.get(id)?.terminal]))
  function installation(id: OrcaBindableToolId, fallback?: WorkbenchToolInstallation): WorkbenchToolInstallation {
    const status = terminals.get(id)
    const native = orcaTerminalInstallation(status, deps.detectedTerminals?.has(id) === true, !!deps.terminalDetectionFailed)
    if (!fallback || status === 'disabled' || native === 'unsupported' || native === 'installed') return native
    // A local installer can see files not yet on the shell PATH. Neither an incomplete search nor
    // a broken override can turn its negative answer into permission to reinstall.
    if (fallback === 'not-detected' && native !== 'not-detected') return native
    return fallback
  }
  const cached = await probe(() => deps.readCachedKeys(), [])
  assertCurrent()
  let configs: HostConfig | undefined
  try { configs = deps.getConfig(false, cached).providers } catch { /* installation does not depend on config */ }
  const cli = {} as Record<ActiveProviderId, WorkbenchToolState>
  for (const id of activeProviderIds) {
    assertCurrent()
    const config = configs?.[id]
    let present: boolean | null = null
    if (id !== 'codex' || !config?.codexAuthBroken) {
      try { present = deps.inspectOfficialLogin?.(id) ?? null } catch { /* unreadable is not signed out */ }
    }
    cli[id] = {
      installation: installation(id),
      configuration: config ? workbenchCliConfiguration(id, config) : 'unknown',
      officialCredentials: present === true ? 'present' : present === false ? 'absent' : 'unknown',
    }
  }
  const [desktops, agy, harness] = await Promise.all([
    probe(() => deps.inspectDesktops({
      owner: JSON.stringify([siteId === 'xm' ? 'solov' : 'solov-api', userId]),
      readCodexConfiguration() {
        assertCurrent()
        if (!configs) throw new Error('未能读取 Codex 配置。')
        return configs.codex
      },
      inspectCodexOfficialCredentials() {
        assertCurrent()
        const status = cli.codex.officialCredentials
        return status === 'unknown' ? null : status === 'present'
      },
    }), { claudeDesktop: unavailable(), codexDesktop: unavailable(), workbuddy: unavailable() }),
    probe(() => deps.inspectAntigravity(), { cli: unavailable(), desktop: unavailable() }),
    probe(() => deps.inspectHarness(), unavailable()),
    // A shell restart can be required after installation. Use the same local file probe
    // as the installer, without falsely claiming an unresolved command is launchable.
    ...activeProviderIds.map(async id => {
      const status = terminals.get(id)
      const local = deps.inspectLocalCli
      if (!local || !status || status === 'disabled' || status === 'unsupported'
        || cli[id].installation === 'installed') return
      const found = await probe<boolean | null>(() => local(id), null)
      const fallback = found === true ? 'installed' : found === false ? 'not-detected' : 'failed'
      cli[id] = { ...cli[id], installation: installation(id, fallback) }
    }),
  ])
  assertCurrent()
  const antigravity = project(agy.cli)
  return {
    catalog,
    cli: {
      ...cli,
      antigravity: { ...antigravity, installation: installation('antigravity', antigravity.installation) },
      dsh: project(harness),
    },
    desktops: {
      claudeDesktop: project(desktops.claudeDesktop), codexDesktop: project(desktops.codexDesktop),
      workbuddy: project(desktops.workbuddy), antigravity: project(agy.desktop),
    },
  }
}
