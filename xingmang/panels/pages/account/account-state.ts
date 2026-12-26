import { isPasswordLengthValid, measurePasswordLength, resolvePasswordLengthBounds } from '../login/login-state'

export const maximumNameLength = 20

export function countCharacters(text: string): number {
  return [...text].length
}

/** 能用时回 undefined。 */
export function findNameProblem(name: string): string | undefined {
  const wanted = name.trim()
  if (!wanted) return '请输入昵称'
  return countCharacters(wanted) > maximumNameLength ? `最多 ${maximumNameLength} 个字符` : undefined
}

export type ResetLinkReading =
  | { status: 'empty' }
  | { status: 'none' }
  /** 粘进来的内容里有不止一条不同的链接，不替客户猜是哪一条。 */
  | { status: 'several' }
  /** `link` 是认出来的那一条原样，是不是本站的由主进程核对。 */
  | { status: 'found'; link: string }

/** 从整封邮件里找重置链接。同一条出现几遍（按钮一遍、正文一遍）算一条。 */
export function readResetLink(raw: string): ResetLinkReading {
  const text = raw.replace(/[\u200b-\u200d\ufeff]/g, '').replace(/&amp;/g, '&').trim()
  if (!text) return { status: 'empty' }
  const found = new Map<string, string>()
  for (const [link] of text.matchAll(/https?:\/\/[^\s<>"'，。；、）】]+/gi)) {
    const token = link.match(/[?&]token=([\w-]{8,})/)?.[1]
    if (token) found.set(token, link)
  }
  // 有的邮箱复制出来会把网址拆断，退一步只认那一串。
  if (found.size === 0) {
    for (const [, token] of text.matchAll(/[?&]token=([\w-]{8,})/g)) found.set(token, token)
    if (found.size === 0) for (const [, token] of text.matchAll(/(?<![\w-])([0-9a-f]{32})(?![\w-])/gi)) found.set(token, token)
  }
  if (found.size === 0) return { status: 'none' }
  if (found.size > 1) return { status: 'several' }
  return { status: 'found', link: [...found.values()][0] ?? '' }
}

export function describeResetLinkProblem(reading: ResetLinkReading): string | undefined {
  switch (reading.status) {
    case 'empty': return '请粘贴邮件中的重置链接'
    case 'none': return '未识别到重置链接，请粘贴邮件全文'
    case 'several': return '识别到多个重置链接，请只粘贴最新一封邮件'
    case 'found': return undefined
  }
}

export interface PasswordDraft {
  /** 用重置链接改时没有这一格。 */
  current?: string
  next: string
  minLength?: number
  maxLength?: number
}

export interface PasswordProblem {
  field: 'current' | 'next'
  message: string
}

export function findPasswordProblem({ current, next, minLength, maxLength }: PasswordDraft): PasswordProblem | undefined {
  if (current === '') return { field: 'current', message: '请输入当前密码' }
  if (!next) return { field: 'next', message: '请输入新密码' }
  const bounds = resolvePasswordLengthBounds(minLength, maxLength)
  if (!isPasswordLengthValid(next, minLength, maxLength)) {
    return { field: 'next', message: measurePasswordLength(next) < bounds.minLength ? `至少 ${bounds.minLength} 个字符` : `最多 ${bounds.maxLength} 个字符` }
  }
  return current === next ? { field: 'next', message: '新密码不能与当前密码相同' } : undefined
}

/**
 * 改完密码以后哪些设备要重新登录。不知道有哪些设备时回 undefined：不写，不猜。
 * 历史账号改完，本机也要重新登录。
 */
export function describeReloginAfterChange(accountKind: 'xingmang' | 'legacy', otherDeviceNames: ReadonlyArray<string> | undefined): string | undefined {
  if (accountKind === 'legacy') return '保存后需要重新登录'
  if (!otherDeviceNames?.length) return undefined
  return `保存后，${otherDeviceNames.join('、')} 需要重新登录`
}
