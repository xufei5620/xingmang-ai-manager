import type { GuideRoute, GuideStep } from './StartGuide'

export interface GuideProgress { route: GuideRoute; step: GuideStep }
export interface GuideProgressStorage { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void; removeItem: (key: string) => void }
// 上次停在已下线的 Gemini CLI 那一条（存着 'gemini'）的不在这里，按读不出处理：引导从推荐的那一项重新开始。
// 「做图、做视频」只停得在第一步（选了、点「下一步」就走完），别的步骤上出现它按读不出处理。
const routes: readonly GuideRoute[] = ['claude', 'codex', 'codexDesktop', 'grok', 'chat', 'create']
const steps: readonly GuideStep[] = ['choose', 'prepare', 'connect', 'ready']

export function guideProgressKey(scope: string): string { return `xingmang-ui-v2:guide:${encodeURIComponent(scope)}` }
export function getGuideStorage(): GuideProgressStorage | null { try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null } }

export function readGuideProgress(storage: GuideProgressStorage | null, scope: string | undefined, platform: 'win' | 'mac' | 'linux'): GuideProgress | null {
  if (!storage || !scope?.trim()) return null
  try {
    const raw = storage.getItem(guideProgressKey(scope))
    if (!raw || raw.length > 2048) return null
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== 'object') return null
    const entry = value as Record<string, unknown>
    if (entry.version !== 1 || entry.owner !== scope || !routes.includes(entry.route as GuideRoute) || !steps.includes(entry.step as GuideStep) || (platform === 'linux' && entry.route === 'codexDesktop') || (entry.route === 'create' && entry.step !== 'choose')) return null
    return { route: entry.route as GuideRoute, step: entry.step as GuideStep }
  } catch { return null }
}

export function writeGuideProgress(storage: GuideProgressStorage | null, scope: string | undefined, progress: GuideProgress): boolean {
  if (!scope?.trim()) return true
  if (!storage) return false
  try { storage.setItem(guideProgressKey(scope), JSON.stringify({ version: 1, owner: scope, ...progress })); return true } catch { return false }
}

export function clearGuideProgress(storage: GuideProgressStorage | null, scope: string | undefined): void {
  if (!storage || !scope?.trim()) return
  try { storage.removeItem(guideProgressKey(scope)) } catch { /* A completed guide may be replayed if local storage is unavailable. */ }
}

// 「准备工具」这一步点「登录后安装」（yoyo 2026-12-13「装前登录字」）：登好以后引导按新账号重开，这个账号没走过引导的
// 接着回到这一步。没登录时还不知道是哪个账号，单记一份，十分钟内登好才算；登好的引导一打开就清掉。
// 后两步（确认连接、开始使用）上的「登录账号」「前往登录」同样记着停在哪个工具、哪一步（接手 #2375 的 F1）。
const loginHandoffKey = 'xingmang-ui-v2:guide-login-handoff'
const loginHandoffMaxAgeMs = 10 * 60_000
const handoffSteps: readonly GuideStep[] = ['prepare', 'connect', 'ready']

export function writeGuideLoginHandoff(storage: GuideProgressStorage | null, progress: GuideProgress, now: number = Date.now()): void {
  if (!storage) return
  try { storage.setItem(loginHandoffKey, JSON.stringify({ version: 1, at: now, ...progress })) } catch { /* 记不下只是登好以后从第一步开始。 */ }
}

export function readGuideLoginHandoff(storage: GuideProgressStorage | null, platform: 'win' | 'mac' | 'linux', now: number = Date.now()): GuideProgress | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(loginHandoffKey)
    if (!raw || raw.length > 2048) return null
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== 'object') return null
    const entry = value as Record<string, unknown>
    const at = entry.at
    if (entry.version !== 1 || typeof at !== 'number' || !Number.isFinite(at) || now - at < 0 || now - at > loginHandoffMaxAgeMs) return null
    if (!handoffSteps.includes(entry.step as GuideStep) || !routes.includes(entry.route as GuideRoute) || entry.route === 'chat' || entry.route === 'create' || (platform === 'linux' && entry.route === 'codexDesktop')) return null
    return { route: entry.route as GuideRoute, step: entry.step as GuideStep }
  } catch { return null }
}

export function clearGuideLoginHandoff(storage: GuideProgressStorage | null): void {
  if (!storage) return
  try { storage.removeItem(loginHandoffKey) } catch { /* 十分钟后自己作废。 */ }
}
