import type { AntigravityStatus, CliStatus, SystemSnapshot } from '../../electron/ipc-contract'

// Only a small display hint crosses the panel boundary. A machine login does
// not establish ownership of the separate workbench profile or a paid plan.
export type LocalLogin = 'official' | 'api' | 'custom' | 'unknown' | 'none'

export interface LocalCli {
  found: boolean
  login: LocalLogin
  version?: string
  canConfigure?: boolean
}

export type PanelCliStatus = CliStatus & { localCli?: LocalCli }
export type PanelSystemSnapshot = SystemSnapshot & {
  clis: Record<keyof SystemSnapshot['clis'], PanelCliStatus>
}
export type PanelAntigravityStatus = AntigravityStatus & { localCli?: LocalCli }
