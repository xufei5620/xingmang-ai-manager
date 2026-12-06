// 临时探测：星芒 main 上真用的函数，原样打包给探测脚本用。核完就删。
export * from '../../electron/codex-desktop-cdp'
export { inspectCodexDesktopLocale, shouldDefaultToCodexDesktopChineseRuntimePatch, shouldAutoConfigureCodexDesktopChineseLocale } from '../../electron/codex-desktop-locale'
export { buildCodexStartupHostResolverRules, formatCodexStartupWindowsArgument, formatCodexStartupMacArgument } from '../../electron/codex-desktop-startup-route'
export { normalizeCodexDesktopGlobalStateText } from '../../electron/codex-desktop-state'
