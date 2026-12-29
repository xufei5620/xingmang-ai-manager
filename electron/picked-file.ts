import path from 'node:path'
import { readBoundedFilePrefix } from './bounded-file'
import { redactSecretPatterns } from './redaction-patterns'

// 客户自己选来的文件用不了时怎么说，首页、群聊、画布是同一套。空文件、太大、读不了各说各的：
// 合成一句的话，客户不知道是换一张、缩小，还是去关掉正开着它的软件。

export type PickedFileProblem = 'empty' | 'too-large' | 'unreadable'

const megabyte = 1024 * 1024

/** The name is shown and also given to the model, so it holds no folder and nothing that breaks a line. */
export function attachmentName(filePath: string): string {
  const name = redactSecretPatterns(path.basename(filePath)).replace(/[\p{Cc}\p{Cf}\u2028\u2029\\/:]+/gu, ' ').trim()
  const extension = path.extname(name).slice(0, 16)
  return name.length <= 120 ? name || '附件' : name.slice(0, 119 - extension.length) + '…' + extension
}

/** `name` 是 null 时不点名：有的地方这句话会一起进运行日志。 */
export function describePickedPicture(problem: PickedFileProblem, name: string | null, maximumBytes: number): string {
  const subject = name === null ? '有图片' : `“${name}”`
  switch (problem) {
    case 'empty': return `${subject}是空文件，没有内容。`
    case 'too-large': return `${subject}超过 ${maximumBytes / megabyte} MB，请更换较小的图片。`
    case 'unreadable': return `${subject}无法读取，可能已被移走、正被其他程序使用，或没有权限。`
  }
}

/**
 * Which of the three it was, asked only after reading has already failed. A
 * file that can be read is never looked at here, so this refuses nothing new.
 */
export async function inspectPickedFile(filePath: string, maximumBytes: number): Promise<PickedFileProblem> {
  const size = await readBoundedFilePrefix(filePath, 1, '附件').then((prefix) => prefix.size, () => null)
  if (size === 0) return 'empty'
  return size !== null && size > maximumBytes ? 'too-large' : 'unreadable'
}

/** 只说“这张图片”的话换成点名的。一次选了好几张，不点名客户不知道是哪一张。开头不是在说图片的原样还回去。 */
export function namePicture(message: string, name: string): string {
  return message.replace(/^(?:这张|该)?(?:图片|文件)/, () => `“${name}”`)
}

/** 一起选来的几个里，没加上的一个。`reason` 已经点了名，直接给客户看。 */
export interface RefusedFile {
  readonly name: string
  readonly reason: string
}

/** 好的已经加上了，再说哪几个没加上：一个说清原因，多了只说几张。提示一次只看得见一条，全念出来放不下。 */
export function describeRefusedFiles(refused: readonly RefusedFile[], unit = '张'): string | undefined {
  if (refused.length === 0) return undefined
  const [{ name, reason }] = refused
  return refused.length === 1 ? reason : `“${name}”等 ${refused.length} ${unit}打不开。`
}

/** `message` 会进运行日志，不带文件名；`customerMessage` 只给界面看，点名是哪一张。 */
export class PickedPictureError extends Error {
  // The log writes down every own field of an error, so the sentence with the name must not be one.
  readonly #customerMessage: string

  /** 读得出来、但不是能用的图，给的是检查时那句没点名的话。 */
  constructor(problem: PickedFileProblem | Error, filePath: string, maximumBytes: number) {
    const name = attachmentName(filePath)
    super(problem instanceof Error ? problem.message : describePickedPicture(problem, null, maximumBytes))
    this.#customerMessage = problem instanceof Error ? namePicture(problem.message, name) : describePickedPicture(problem, name, maximumBytes)
  }

  get customerMessage(): string {
    return this.#customerMessage
  }
}
