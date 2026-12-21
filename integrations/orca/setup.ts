// The workbench places the inline setup rows. All operations stay on the isolated panel.
export const setupTools = [
  'claude', 'codex', 'grok', 'antigravity', 'claudeDesktop', 'codexDesktop', 'antigravityDesktop',
] as const
export type SetupTool = typeof setupTools[number]
export const setupStates = [
  'checking', 'missing', 'installed', 'connect', 'ready', 'preserved', 'blocked', 'busy', 'error', 'unsupported',
] as const
export type SetupState = typeof setupStates[number]
export type SetupSummary = Partial<Record<SetupTool, SetupState>>
// Each agent gets a distinct surface identity. A stale paint or resize from one
// agent must never make its controls appear in the next agent's settings row.
export const agentSections = [
  'agent-claude', 'agent-codex', 'agent-antigravity', 'agent-grok', 'agent-workbuddy',
] as const
export const settingsSections = ['account', 'recharge', ...agentSections] as const
export type SettingsSection = typeof settingsSections[number]
export interface SetupView {
  section?: SettingsSection
  offset?: number
  tool: SetupTool | null
  revision: number
  dark: boolean
}

export const guideChannels = {
  settings: 'xm-workbench:settings-view',
  scroll: 'xm-workbench:settings-scroll',
  recharge: 'xm-workbench:recharge',
  meter: 'xm-workbench:meter',
  usage: 'xm-workbench:usage',
  invalidate: 'xm-workbench:account-change',
  refreshed: 'xm-workbench:meter-updated',
  balance: 'xm-panel:balance',
  summary: 'xm-workbench:setup-summary',
  present: 'xm-workbench:setup-view',
  size: 'xm-workbench:setup-size',
  view: 'xm-panel:setup-view',
  rendered: 'xm-panel:setup-rendered',
  report: 'xm-panel:setup-report',
  measured: 'xm-panel:setup-measured',
} as const

export interface SetupBridge {
  scroll(revision: number, delta: number): void
  recharge(revision: number): void
  readBalance(refresh: boolean): Promise<number | null>
  onBalance(receive: (value: number | null) => void): () => void
  read(): Promise<SetupView>
  subscribe(listener: (value: SetupView) => void): () => void
  rendered(revision: number): void
  report(summary: SetupSummary): void
  measured(revision: number, height: number): void
}
