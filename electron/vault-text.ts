import { isRecord } from './input-guards'
import { redactSecretPatterns } from './redaction-patterns'
import { createVaultLibrary } from './vault-assets'
import type { VaultContext, VaultEntry } from './vault-context'
import { readVaultConversation, readVaultStudio } from './vault-conversations'

const maximumTextLength = 2 * 1024 * 1024
const truncatedNotice = '\n\n内容过长，仅显示部分内容。'
const hidden = '[已隐去]'

// Local paths may have spaces, including between directory components.
// Stop at a quote, bracket or sentence boundary. Distinguish /Users/...
// after Chinese prose from a fraction, an XML end tag and an HTTPS link.
const localPath = /(?:[a-z]:[\\/](?!\/)|\\\\|(?<![:/])\/\/(?=\S)|(?<![\p{L}\p{N}_.<\/-])\/(?=[^\s/>])|(?<=\p{Script=Han})\/(?=[^\s/，。！？；、]+\/)|\b(?:file|data|blob|javascript|xingmang-asset):)[^\r\n"'<>，。！？；、）)]*/giu

// The stored document can contain arbitrary extra fields. Only the prose
// explicitly selected below may reach the window. Redact before clipping so
// that a secret split by the display limit is still recognised in full.
function prose(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return ''
  return redactSecretPatterns(value)
    .replaceAll('[REDACTED]', hidden)
    .replace(/\bsk-[\w-]+|\b(?:bearer\s+|key\s*[:=：]\s*)(?:"[^"]*"|'[^']*'|[^\s，。；]+)/gi, hidden)
    .replace(localPath, hidden)
    .replace(/<script\b[^\r\n]*/gi, hidden)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
}

function* conversationText(source: Record<string, unknown>) {
  const chat = source.conversation
  if (!isRecord(chat) || !Array.isArray(chat.messages)) throw new Error('无法读取原对话')
  for (const message of chat.messages) {
    if (!isRecord(message) || (message.role !== 'user' && message.role !== 'assistant')) throw new Error('原对话消息无效')
    const text = prose(message.content)
    if (text) yield (message.role === 'user' ? '我\n' : 'AI\n') + text
  }
}

function* studioText(source: Record<string, unknown>) {
  const project = source.project
  if (!isRecord(project) || !isRecord(project.settings) || !Array.isArray(project.shots)) throw new Error('无法读取原剪辑')
  const idea = prose(project.settings.idea)
  if (idea) yield '创意\n' + idea
  for (const [index, shot] of project.shots.entries()) {
    if (!isRecord(shot)) throw new Error('原剪辑镜头无效')
    const prompt = prose(shot.prompt)
    const caption = prose(shot.caption)
    yield ['镜头 ' + (index + 1), prompt, caption && '字幕\n' + caption].filter(Boolean).join('\n')
  }
}

function* canvasText(workflow: Record<string, unknown>, archived: boolean) {
  if (!Array.isArray(workflow.nodes)) throw new Error('无法读取原画布')
  yield (archived ? '已归档 · ' : '') + workflow.nodes.length + ' 个节点'
  for (const [index, node] of workflow.nodes.entries()) {
    if (!isRecord(node) || !isRecord(node.data)) throw new Error('原画布节点无效')
    const settings = isRecord(node.data.settings) ? node.data.settings : undefined
    const title = prose(settings?.title)
    const note = node.kind === 'note' ? prose(settings?.text) : ''
    const style = node.kind === 'drama-bible' ? prose(settings?.stylePrompt) : ''
    const prompt = prose(node.data.prompt)
    const output = prose(node.data.outputText)
    const lines = [title, note, style, prompt && '提示词\n' + prompt, output && '生成文字\n' + output].filter(Boolean)
    if (lines.length) yield ['节点 ' + (index + 1), ...lines].join('\n')
  }
  if (!Array.isArray(workflow.sequences)) return
  for (const sequence of workflow.sequences) {
    if (!isRecord(sequence) || !Array.isArray(sequence.clips)) throw new Error('原画布时间轴无效')
    yield [prose(sequence.name), sequence.clips.length + ' 个片段'].filter(Boolean).join(' · ')
    if (!Array.isArray(sequence.subtitles)) continue
    for (const subtitle of sequence.subtitles) {
      if (!isRecord(subtitle)) throw new Error('原画布字幕无效')
      const text = prose(subtitle.text)
      if (text) yield '字幕\n' + text
    }
  }
}

function boundedText(sections: Iterable<string>): string {
  const parts: string[] = []
  let length = 0
  for (const section of sections) {
    length += parts.length ? 2 : 0
    if (length + section.length > maximumTextLength) {
      parts.push(section.slice(0, Math.max(0, maximumTextLength - length)))
      const prefix = parts.join('\n\n').slice(0, maximumTextLength - truncatedNotice.length)
      return prefix.replace(/[\uD800-\uDBFF]$/, '') + truncatedNotice
    }
    parts.push(section)
    length += section.length
  }
  return parts.join('\n\n')
}

export async function readVaultText(context: VaultContext, entry: VaultEntry): Promise<string> {
  context.assertCurrent()
  const { kind, id, state } = entry
  if (state !== 'ready') throw new Error('原记录不可用')
  if (kind === 'canvas') {
    // Listing checked the media headers. Revalidate the selected document
    // and its owner, without reading every asset as an export would.
    const { workflow, archived } = await createVaultLibrary(context).project(id)
    context.assertCurrent()
    return boundedText(canvasText(workflow, archived))
  }
  if (kind !== 'conversation' && kind !== 'studio') throw new Error('这条记录不支持文字查看')
  const original = kind === 'conversation' ? await readVaultConversation(context, id) : await readVaultStudio(context, id)
  context.assertCurrent()
  if (!original) throw new Error('无法读取原记录')
  const source: unknown = JSON.parse(original.content)
  if (!isRecord(source)) throw new Error('原记录格式无效')
  return boundedText(kind === 'conversation' ? conversationText(source) : studioText(source))
}
