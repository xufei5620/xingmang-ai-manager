import type { IconName } from '../../ui/Icon'

/** 不到一秒的不写，写了也只是闪一下。 */
export function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined || !Number.isFinite(milliseconds) || milliseconds < 1000) return ''
  const seconds = Math.floor(milliseconds / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return seconds % 60 ? `${minutes} 分 ${seconds % 60} 秒` : `${minutes} 分`
  return minutes % 60 ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : `${Math.floor(minutes / 60)} 小时`
}

export function formatFileSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  const megabytes = bytes / 1024 / 1024
  return megabytes < 1024 ? `${Number(megabytes.toFixed(1))} MB` : `${Number((megabytes / 1024).toFixed(1))} GB`
}

export function formatClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

const iconsByExtension: Readonly<Record<string, IconName>> = {
  xls: 'sheet', xlsx: 'sheet', ods: 'sheet',
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', bmp: 'image', svg: 'image', heic: 'image', avif: 'image',
  ppt: 'presentation', pptx: 'presentation', odp: 'presentation',
  js: 'file-code', jsx: 'file-code', ts: 'file-code', tsx: 'file-code', py: 'file-code', html: 'file-code', css: 'file-code', json: 'file-code', java: 'file-code', go: 'file-code', rs: 'file-code', c: 'file-code', cpp: 'file-code', sh: 'file-code', ps1: 'file-code', sql: 'file-code', vue: 'file-code',
  mp4: 'film', mov: 'film', webm: 'film', mkv: 'film', avi: 'film',
  mp3: 'music', wav: 'music', m4a: 'music', flac: 'music', ogg: 'music',
  zip: 'package', rar: 'package', '7z': 'package', gz: 'package', tar: 'package',
}

/** 客户那句话上面的一格：这句话带了哪个技能。 */
export function toSkillBubble(skillId: string): { key: string; name: string; icon: IconName } {
  return { key: `skill:${skillId}`, name: skillId, icon: 'wand-sparkles' }
}

export function iconForFile(name: string): IconName {
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return Object.hasOwn(iconsByExtension, extension) ? iconsByExtension[extension] ?? 'file-text' : 'file-text'
}

// Bidi overrides, zero-width characters and C0/C1 controls can make a command or a file name look
// different from what will really run, so the approval card prints them as visible escapes.
const deceptiveCharacters = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g

export function revealHidden(text: string): string {
  return text.replaceAll('\r\n', '\n').replace(deceptiveCharacters, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** AI 自己写的一句说明：只当一行普通文字，换行变空格，看不见的字符去掉。 */
export function flattenStatement(text: string): string {
  return text.replace(deceptiveCharacters, '').replace(/\s+/g, ' ').trim()
}
