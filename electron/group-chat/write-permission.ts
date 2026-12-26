import fs from 'node:fs'
import path from 'node:path'
import { assertNoReparseComponents } from '../safe-local-data'
import { isSafeRelativePath } from './file-rules'

/**
 * 工具请求批准时，由对话服务从工具的原始请求里认出来的「这次只写这几个文件」。
 * 有一点认不准就不给这一项：命令、删除、改名、内容被截断、位置不全，都不算。
 */
export interface GroupChatWriteTargets {
  /** 本机的完整位置。 */
  readonly paths: readonly string[]
}

export type WriteVerdict = 'allow' | 'ask' | 'deny'

const maximumTargets = 200

/** 同一个位置在磁盘上真正的写法。还没有的往上找到最近一级已有的。 */
function readActualPath(target: string): string {
  const rest: string[] = []
  for (let current = target; ; current = path.dirname(current)) {
    if (fs.lstatSync(current, { throwIfNoEntry: false }) !== undefined) return path.join(fs.realpathSync.native(current), ...rest)
    rest.unshift(path.basename(current))
    if (path.dirname(current) === current) return target
  }
}

function needsCustomer(relativeName: string, platform: NodeJS.Platform): boolean {
  // 点开头的多半是工具自己的设置，写进去能让它以后不问就运行命令。
  return relativeName.split('/').some((segment) => segment.startsWith('.') || (platform === 'win32' && /~\d/.test(segment)))
}

function judgeTarget(workRoot: string, target: string, platform: NodeJS.Platform): WriteVerdict {
  if (target.includes('\0') || !path.isAbsolute(target)) return 'ask'
  const relative = path.relative(workRoot, path.resolve(target))
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return 'deny'
  const name = relative.split(path.sep).join('/')
  // 写法里带 .. 的，中间经过链接时真实位置跟算出来的不是一回事。
  if (!isSafeRelativePath(name) || target.split(/[\\/]/).includes('..')) return 'ask'
  if (needsCustomer(name, platform)) return 'ask'
  try {
    assertNoReparseComponents(path.join(workRoot, ...name.split('/')), '群聊文件')
    // 同一个文件可能有不止一种写法，再按磁盘上真正的名字看一遍。
    const actual = path.relative(fs.realpathSync.native(workRoot), readActualPath(path.resolve(target)))
    if (actual === '' || path.isAbsolute(actual) || needsCustomer(actual.split(path.sep).join('/'), platform)) return 'ask'
    const stats = fs.lstatSync(target, { throwIfNoEntry: false })
    // 硬链接的另一头可能在副本外面。
    return stats === undefined || (stats.isFile() && stats.nlink === 1) ? 'allow' : 'ask'
  } catch {
    return 'ask'
  }
}

/**
 * Alex 2026-12-26 定的：各家在自己的副本里写文件不用逐个问，删除和运行命令照旧每次问。
 * 副本以外的直接拒绝，别家的副本也算以外；拿不准的交给客户。
 */
export function judgeWriteTargets(workRoot: string, targets: GroupChatWriteTargets | null, platform: NodeJS.Platform = process.platform): WriteVerdict {
  if (targets === null || targets.paths.length === 0 || targets.paths.length > maximumTargets) return 'ask'
  let root = workRoot
  try {
    // 数据文件夹可能搬过家，工具报的是搬过去以后的真实位置，不能当成在外面。
    const spellings = [fs.realpathSync(workRoot), fs.realpathSync.native(workRoot)]
    root = spellings.find((spelling) => targets.paths.every((target) => !path.relative(spelling, target).startsWith('..'))) ?? workRoot
  } catch {
    return 'ask'
  }
  const verdicts = targets.paths.map((target) => judgeTarget(root, target, platform))
  if (verdicts.includes('deny')) return 'deny'
  return verdicts.every((verdict) => verdict === 'allow') ? 'allow' : 'ask'
}
