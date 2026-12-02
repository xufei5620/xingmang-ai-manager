import { tools } from '../../registry/tools'

/**
 * 首页「画图工具已安装至…」那句提示（「星芒画图 skill 优化需求」A4）。画图工具是登记进各家工具的配置里的，登记上以后
 * 要重新打开那个工具才看得到，客户以前不知道。主进程在同步结果里报「这一次才登记上的那几家」，首页据此说一句。
 *
 * 这一句只在登记上的那一次出现，客户点「×」或者关掉星芒就没有了，所以记在 sessionStorage：
 * - 同步每隔一阵会再跑一轮（装完另一个工具、换线路、断网恢复），后一轮的结果里没有前一轮登记上的那几家，
 *   不记下来的话这句话几秒钟就被下一轮顶掉；
 * - 首页切走再切回来会重新挂载，手上还是同一轮的结果，点过「×」的不能又冒出来，所以连「看到第几轮」一起记
 *   （seen = 那一轮结果落下来的时刻）。
 *
 * 读回来的内容当坏数据校验，storage 由调用方传入，纯函数部分不要 DOM 就能测（写法同 first-run-dismissal.ts）。
 */
export interface ImageToolInstalledStorage { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void }

export const imageToolInstalledKey = 'xingmang-ui-v2:image-tool-installed'

export interface ImageToolInstalledNote {
  /** 登记上、还没被关掉的那几家，按首页工具的先后排。 */
  tools: string[]
  /** 已经算进来（或已经被关掉）的最后一轮同步结果落下来的时刻；0 = 还没有。 */
  seen: number
}

export const emptyImageToolInstalledNote: ImageToolInstalledNote = { tools: [], seen: 0 }

// 画图工具只登记进命令行工具的配置；Codex 桌面端和 Codex CLI 读的是同一份，不单列。
const hostIds: readonly string[] = tools.filter((tool) => tool.kind === 'cli').map((tool) => tool.id)

/** 只留认得的工具，去重，按首页工具的先后排。 */
export function parseImageToolHosts(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return hostIds.filter((id) => value.includes(id))
}

export function getImageToolInstalledStorage(): ImageToolInstalledStorage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage } catch { return null }
}

export function readImageToolInstalledNote(storage: ImageToolInstalledStorage | null): ImageToolInstalledNote {
  if (!storage) return emptyImageToolInstalledNote
  try {
    const raw = storage.getItem(imageToolInstalledKey)
    if (!raw || raw.length > 256) return emptyImageToolInstalledNote
    const value = JSON.parse(raw) as unknown
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return emptyImageToolInstalledNote
    const { tools: hosts, seen } = value as { tools?: unknown; seen?: unknown }
    if (typeof seen !== 'number' || !Number.isFinite(seen) || seen < 0) return emptyImageToolInstalledNote
    return { tools: parseImageToolHosts(hosts), seen }
  } catch { return emptyImageToolInstalledNote }
}

function writeNote(storage: ImageToolInstalledStorage | null, note: ImageToolInstalledNote): ImageToolInstalledNote {
  if (!storage) return note
  try { storage.setItem(imageToolInstalledKey, JSON.stringify(note)) } catch { /* 一句提示的状态丢了就丢了，不值得打断用户。 */ }
  return note
}

function isNewRound(note: ImageToolInstalledNote, finishedAt: number | undefined): finishedAt is number {
  return typeof finishedAt === 'number' && Number.isFinite(finishedAt) && finishedAt > note.seen
}

/** 现在该说哪几家：记下来的，加上手上这一轮（还没算进来的话）新登记上的。 */
export function imageToolInstalledShown(note: ImageToolInstalledNote, fresh: unknown, finishedAt: number | undefined): string[] {
  return isNewRound(note, finishedAt) ? parseImageToolHosts([...note.tools, ...parseImageToolHosts(fresh)]) : note.tools
}

/** 把手上这一轮新登记上的算进来并记下；这一轮已经算过、或者没有新登记的，原样返回。 */
export function noteImageToolInstalled(
  storage: ImageToolInstalledStorage | null,
  note: ImageToolInstalledNote,
  fresh: unknown,
  finishedAt: number | undefined,
): ImageToolInstalledNote {
  if (!isNewRound(note, finishedAt) || parseImageToolHosts(fresh).length === 0) return note
  return writeNote(storage, { tools: imageToolInstalledShown(note, fresh, finishedAt), seen: finishedAt })
}

/** 点了「×」：清掉名单，并记下手上这一轮已经看过，同一轮的结果不会再把它带回来。 */
export function dismissImageToolInstalled(
  storage: ImageToolInstalledStorage | null,
  note: ImageToolInstalledNote,
  finishedAt: number | undefined,
): ImageToolInstalledNote {
  return writeNote(storage, { tools: [], seen: isNewRound(note, finishedAt) ? finishedAt : note.seen })
}

/** 登记进的是工具的配置文件：Codex CLI 和 Codex 桌面端共用一份，所以只说「Codex」。 */
function hostName(id: string): string {
  if (id === 'codex') return 'Codex'
  return tools.find((tool) => tool.id === id)?.name ?? id
}

export function imageToolInstalledText(hosts: readonly string[]): string {
  const names = hosts.map(hostName)
  const reopen = names.length === 1 ? `重新打开 ${names[0]} 后` : '重新打开上述工具后'
  return `画图工具已安装至 ${names.join('、')}。${reopen}，输入「画一张图」即可使用。`
}
