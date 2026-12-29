import fs from 'node:fs'
import path from 'node:path'
import { resolveRelocatedPath } from '../relocated-folders'
import { assertNoReparseComponents, ensureSafeDataDirectory } from '../safe-local-data'
import type { StoredBot } from './bot-schema'
import type { CompanionResultBlock } from './contract'
import { buildWorkbook } from './office-files'

/** 文件名里各个系统不能用的字换成空格。英文逗号也换掉：资源管理器打开带逗号的文件会认错。 */
export function toFileName(value: string): string {
  const name = value.normalize('NFC').replace(/\.(?:xlsx?|csv|txt|docx?)$/i, '').replace(/[<>:"/\\|?*,\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '').slice(0, 60).trim()
  return name === '' || /^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(name) ? '结果' : name
}

/** 像 ¥1,234.50 这样的写成数字，在表格软件里还能接着算。电话、编号这类长串数字仍是文字。 */
function toCell(text: string): string | number {
  const plain = text.replace(/^(-?)¥/, '$1').replace(/,(?=\d{3}(?:\D|$))/g, '')
  return /^-?(?:0|[1-9]\d{0,9})(?:\.\d{1,6})?$/.test(plain) ? Number(plain) : text
}

export function buildResultRows(blocks: readonly CompanionResultBlock[]): readonly (readonly (string | number)[])[] {
  return blocks.flatMap((block, index): (string | number)[][] => {
    const gap: (string | number)[][] = index === 0 ? [] : [[]]
    switch (block.type) {
      case 'title': return [...gap, block.value === null ? [block.title] : [block.title, toCell(block.value)]]
      case 'headline': return [...gap, [block.label, toCell(block.value)], ...block.parts.map(({ label, value }) => [label, toCell(value)])]
      case 'bars': return [...gap, ...block.items.map(({ label, text }) => [label, toCell(text)])]
      case 'table': return [...gap, [...block.columns], ...block.rows.map((row) => row.map(toCell))]
      case 'exercises': return [...gap, ...block.items.map((item) => [item])]
      case 'text': return [...gap, [block.text]]
    }
  })
}

export const missingOutputReason = '没有找到“文档”文件夹'
export const missingOutputDetail = `文件未保存：${missingOutputReason}`

class OutputNamesExhaustedError extends Error {}

/** “文档”找不到，客户也没有另选能用的位置。 */
export class OutputRootMissingError extends Error {
  constructor() {
    super(`${missingOutputReason}，请检查所在的硬盘是否接好`)
    this.name = 'OutputRootMissingError'
  }
}

/** 文件系统的报错里可能带有完整路径，历史、通知和选目录窗口只用本地提示。 */
export function describeOutputFailure(error: unknown): string {
  if (error instanceof OutputRootMissingError) return missingOutputReason
  if (error instanceof OutputNamesExhaustedError) return '同名文件太多'
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case 'ENOSPC':
    case 'EDQUOT': return '磁盘空间不足'
    case 'EACCES':
    case 'EPERM':
    case 'EROFS': return '没有写入此文件夹的权限'
    case 'EEXIST':
    case 'ENOTDIR': return '输出文件夹的位置已被文件占用'
    case 'ENAMETOOLONG': return '保存路径太长'
    case 'EBUSY': return '文件正在使用中'
    default: return '无法写入输出文件夹'
  }
}

/** 启用草稿时试运行也可能留下未写的表格，但会清空请求记录。旧版缺少“文档”
 * 时没有 stopDetail，靠正式运行的请求记录或定时时间识别，不能依赖 AI 写的摘要。 */
export function hasUnsavedOutput(bot: StoredBot): boolean {
  return !bot.draft && bot.result?.kind === 'custom' && bot.last !== null
    && (bot.last.outcome === 'completed' || bot.last.outcome === 'completed-late')
    && (bot.stopDetail !== null || bot.requests.length > 0 || bot.last.scheduledFor !== null)
    && bot.result.outputs.some(({ path }) => path === null)
}

/** 现在能不能走到这个文件夹。搬过盘的会跟着联接看过去，盘没接上就是不在。 */
export function isFolderThere(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') throw error
    return false
  }
}

export function ensureOutputFolder(documents: string, botName: string): string {
  const directory = path.join(resolveRelocatedPath(documents), '星芒 Bot', toFileName(botName))
  ensureSafeDataDirectory(directory, 'Bot 输出文件夹')
  return directory
}

/** 写到「文档 › 星芒 Bot › 名字」，客户找得到。同名的不盖掉，后面加编号。 */
export async function saveOutput(documents: string, botName: string, fileName: string, blocks: readonly CompanionResultBlock[]): Promise<string> {
  const directory = ensureOutputFolder(documents, botName)
  const base = fileName.slice(0, -path.extname(fileName).length)
  const data = buildWorkbook(base, buildResultRows(blocks))
  for (let count = 1; count <= 1_000; count += 1) {
    const target = path.join(directory, count === 1 ? fileName : `${base} (${count}).xlsx`)
    try {
      await fs.promises.writeFile(target, data, { flag: 'wx' })
      return target
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new OutputNamesExhaustedError('同名文件太多')
}

/** 存过的路径再用之前核对一遍：还在 Bot 自己的输出文件夹里，还是一个普通文件。 */
export function isSavedOutput(documents: string, target: string): boolean {
  const root = path.join(resolveRelocatedPath(documents), '星芒 Bot')
  const inside = path.relative(root, target)
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside) || path.extname(target) !== '.xlsx') return false
  try {
    assertNoReparseComponents(target, 'Bot 输出文件')
    const stats = fs.lstatSync(target)
    return stats.isFile() && stats.nlink === 1
  } catch {
    return false
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 打印用的一页。全部转义，没有脚本，不引外面的东西。 */
export function buildPrintPage(title: string, blocks: readonly CompanionResultBlock[]): string {
  const body = blocks.map((block) => {
    switch (block.type) {
      case 'title': return `<h1>${escapeHtml(block.title)}${block.value === null ? '' : `<span>${escapeHtml(block.value)}</span>`}</h1>`
      case 'headline': return `<h1>${escapeHtml(block.label)}<span>${escapeHtml(block.value)}</span></h1><p>${block.parts.map(({ label, value }) => `${escapeHtml(label)} ${escapeHtml(value)}`).join('，')}</p>`
      case 'bars': return `<table>${block.items.map(({ label, text }) => `<tr><td>${escapeHtml(label)}</td><td>${escapeHtml(text)}</td></tr>`).join('')}</table>`
      case 'table': return `<table><tr>${block.columns.map((column) => `<th>${escapeHtml(column)}</th>`).join('')}</tr>${block.rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</table>`
      case 'exercises': return `<ol>${block.items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ol>`
      case 'text': return `<p>${escapeHtml(block.text)}</p>`
    }
  }).join('\n')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(title)}</title><style>body{font:15px/1.7 "Microsoft YaHei","PingFang SC",sans-serif;margin:32px;color:#111}h1{display:flex;justify-content:space-between;font-size:20px}table{width:100%;border-collapse:collapse}th,td{padding:6px 8px;border-bottom:1px solid #ccc;text-align:left}ol{columns:2;column-gap:48px;padding-left:28px;font-size:20px;line-height:2.6}li{break-inside:avoid}</style></head><body>${body}</body></html>`
}
