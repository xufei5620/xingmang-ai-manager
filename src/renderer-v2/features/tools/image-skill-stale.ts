/**
 * 首页「画图技能为旧版本」那句提示（「星芒画图 skill 优化需求」A3）。画图技能里有客户改过的文件时，自动更新不动它们，
 * 主进程给一串字（每一版、每一种改法各不相同），首页据此出一句带「更新」的提示。客户是有意改的、不想更新，点「×」
 * 就不再出现；下一版技能文件又有更新、或者他又改了别的文件，那串字变了，才再提示一次。
 *
 * 已读状态照 first-run-dismissal.ts 的写法放在 localStorage：只是一句提示看没看过，不值得为它再开一条主进程通道。
 * 读回来的内容当坏数据校验，storage 由调用方传入，纯函数部分不要 DOM 就能测。
 */
export interface ImageSkillStaleStorage { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void }

export const imageSkillStaleDismissalKey = 'xingmang-ui-v2:image-skill-stale-dismissed'

export const imageSkillStaleText = '画图技能为旧版本，其中有修改过的文件，未自动更新。点击「更新」将替换为最新版本，修改过的文件另存为备份。'
export const imageSkillUpdatedText = '画图技能已更新至最新版本，修改过的文件已另存为备份。'

/** 主进程给的那串字是 32 位十六进制；别的样子一律当没有，免得一段乱写的内容进了 localStorage。 */
const markPattern = /^[0-9a-f]{32}$/

export function parseImageSkillStaleMark(value: unknown): string | null {
  return typeof value === 'string' && markPattern.test(value) ? value : null
}

export function getImageSkillStaleStorage(): ImageSkillStaleStorage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null }
}

export function readImageSkillStaleDismissal(storage: ImageSkillStaleStorage | null): string | null {
  if (!storage) return null
  try { return parseImageSkillStaleMark(storage.getItem(imageSkillStaleDismissalKey)) } catch { return null }
}

/** 返回记下的那串字；写不进去时也返回它，本次会话内关掉的提示不会又弹回来。 */
export function dismissImageSkillStale(storage: ImageSkillStaleStorage | null, mark: string): string {
  if (!storage) return mark
  try { storage.setItem(imageSkillStaleDismissalKey, mark) } catch { /* 一句提示的已读状态丢了就丢了，不值得打断用户。 */ }
  return mark
}

/** 这一轮同步给的那串字要不要出提示：点过「不再显示」的、这一次已经更新好的不出。 */
export function imageSkillStaleNoticeMark(mark: string | undefined, dismissed: string | null, updated: string | null): string | null {
  const parsed = parseImageSkillStaleMark(mark)
  return parsed && parsed !== dismissed && parsed !== updated ? parsed : null
}

/**
 * 没更新成的那句。主进程只说「是不是文件被占着」，原话带着本机路径、只进运行日志；这里按它挑固定的一句。
 */
export function imageSkillUpdateFailedText(busy: boolean | undefined): string {
  return busy
    ? '画图技能未能更新：文件正被其他程序占用。请关闭正在使用的 AI 工具后重试。'
    : '画图技能未能更新：部分文件未能替换。请稍后重试。'
}
