import { isWorkPage } from './features'
import { pageSearchEntries, sidebarApps } from './navigation'

/** 现在在哪一页，和一路走过来的那几页。 */
export interface PageTrail {
  current: string
  behind: ReadonlyArray<string>
}

/** 左侧栏和搜索：直接换过去，不留来路。 */
export function switchPage(id: string): PageTrail {
  return { current: id, behind: [] }
}

/** 页面里的链接：进入下一页，返回按钮写着回到哪里。走回来过的地方不重复记，免得来回点返回。 */
export function enterPage(trail: PageTrail, id: string): PageTrail {
  if (id === trail.current) return trail
  const seen = trail.behind.indexOf(id)
  if (seen >= 0) return { current: id, behind: trail.behind.slice(0, seen) }
  return { current: id, behind: [...trail.behind, trail.current] }
}

/** 左侧栏和搜索里没有、只能从别的页面进去的几页，各自的上一级。 */
const parentPages: Readonly<Record<string, string>> = {
  conversation: 'history',
  teamwork: 'history',
  diagnosis: 'help',
  logs: 'help',
  'help-article': 'help',
}

/** 从通知、快捷键直接打开时没有来路，就回它的上一级。 */
function parentPageOf(id: string): string {
  if (sidebarApps.some((app) => app.id === id) || isWorkPage(id)) return 'apps'
  return parentPages[id] ?? 'home'
}

export function pageBehind(trail: PageTrail): string {
  return trail.behind.at(-1) ?? parentPageOf(trail.current)
}

export function leavePage(trail: PageTrail): PageTrail {
  return { current: pageBehind(trail), behind: trail.behind.slice(0, -1) }
}

const innerPageLabels: Readonly<Record<string, string>> = { home: '首页', diagnosis: '检测修复', logs: '运行日志', 'help-article': '解决步骤' }

export function describePage(id: string): string {
  return innerPageLabels[id] ?? pageSearchEntries.find((entry) => entry.id === id)?.label ?? '上一页'
}
