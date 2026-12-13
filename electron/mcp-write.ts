// The renderer list is for explaining a conflict, never authority to overwrite a file.
// Hold a per-tool lock through confirmation and reconciliation. Only the final write
// joins the config queue, so a native prompt cannot hold up an unrelated account save.
import { isUtf8 } from 'node:buffer'
import fs from 'node:fs'
import path from 'node:path'
import * as TOML from '@iarna/toml'
import { BoundedOperationQueue } from './bounded-operation-queue'
import { readBoundedFileSync } from './bounded-file'
import type { ProviderId } from './catalog'
import { appendTomlText, removeTomlTableText, renderTomlEdit } from './codex-config-toml'
import { assertSafeConfigPath, executeFilePlans } from './config-files-context'
import { isRecord } from './input-guards'
import { describeBrokenConfig } from './broken-config-advice'
import { tomlErrorLocation } from './toml-error-location'

export interface McpWriteOptions {
  readMcpIdentity?: () => string
  confirmMcpReplacement?: (provider: ProviderId, name: string) => Promise<boolean>
  serializeConfigWrite?: <T>(operation: () => Promise<T>) => Promise<T>
}

const queues = new Map<ProviderId, BoundedOperationQueue>()

export async function serializeMcpChange<T>(provider: ProviderId, work: () => Promise<T>): Promise<T> {
  let queue = queues.get(provider)
  if (!queue) {
    queue = new BoundedOperationQueue({ maxActive: 1, maxQueued: 12 })
    queues.set(provider, queue)
  }
  return queue.enqueue(work).promise
}

function changed(): never {
  throw new Error('账号、工作目录或连接配置已变化，请重新加载后再操作。')
}

function readSource(file: string, json: boolean): string {
  assertSafeConfigPath(file, path.dirname(file), 'file')
  try {
    if (fs.lstatSync(file).nlink !== 1) throw new Error('连接配置文件不是单链接普通文件。')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
  const bytes = readBoundedFileSync(file, (json ? 16 : 2) * 1024 * 1024, '连接配置')
  if (!isUtf8(bytes)) throw new Error('无法安全读取连接配置，请先核对文件编码。')
  return bytes.toString('utf8')
}

function parseSource(source: string, provider: ProviderId) {
  const json = provider === 'claude'
  let parsed: unknown
  try {
    parsed = json ? JSON.parse(source.replace(/^\uFEFF/, '') || '{}') : TOML.parse(source)
  } catch (error) {
    if (provider === 'codex') throw new Error(describeBrokenConfig('Codex', tomlErrorLocation(error)))
    throw new Error('连接配置无法读取，已停止添加。')
  }
  if (!isRecord(parsed)) throw new Error('连接配置格式有误。')
  const servers = parsed[json ? 'mcpServers' : 'mcp_servers']
  if (servers !== undefined && !isRecord(servers)) throw new Error('连接列表格式有误。')
  return { parsed, servers }
}

export interface McpWriteTarget {
  provider: ProviderId
  file: string
  name: string
  replace?: boolean
  current: () => boolean
  // Check the CLI-visible layers too. Project and plugin entries cannot be replaced.
  visible?: () => Promise<'absent' | 'user' | 'other'>
}

export async function writeMcpConnection<T>(
  options: McpWriteOptions,
  target: McpWriteTarget,
  create: () => Promise<T>,
  replacement: () => Record<string, unknown>,
): Promise<T | undefined> {
  const { provider, file, name, replace, current } = target
  const json = provider === 'claude'
  const read = () => readSource(file, json)
  if (!current()) changed()
  const source = read()
  const { parsed, servers } = parseSource(source, provider)
  const present = Boolean(servers && Object.hasOwn(servers, name))
  if (!current()) changed()
  if (replace) {
    if (!present || !servers || !isRecord(servers[name]) || !/^[A-Za-z0-9_-]{1,40}$/.test(name)) changed()
    if (!await options.confirmMcpReplacement?.(provider, name)) throw new Error('已取消替换，原连接未改动。')
  }
  const write = async () => {
    if (!current()) changed()
    const visible = await target.visible?.()
    if (!current() || source !== read()) changed()
    if (!replace) {
      if (present || (visible && visible !== 'absent')) throw new Error('已有同名连接，未覆盖。请重新加载后核对。')
      return create()
    }
    if (!servers || (visible && visible !== 'user')) changed()
    const entry = replacement()
    const expected = { ...servers, [name]: entry }
    let content: string
    if (json) {
      content = JSON.stringify({ ...parsed, mcpServers: expected }, null, 2) + '\n'
    } else {
      const base = removeTomlTableText(source, ['mcp_servers', name])
      const candidate = base === null ? null : appendTomlText(base, { mcp_servers: { [name]: entry } })
      content = renderTomlEdit(source, { ...parsed, mcp_servers: expected }, candidate).content
    }
    if (Buffer.byteLength(content) > (json ? 16 : 2) * 1024 * 1024) throw new Error('连接配置过大，未替换。')
    executeFilePlans([{ path: file, content }], {
      beforeReplace: () => { if (!current() || read() !== source) changed() },
      verifyCommitted: () => {
        if (!current()) changed()
        if (read() !== content) throw new Error('替换后未能核对连接配置。')
      },
      shouldRollback: () => read() === content,
    }, path.dirname(file))
  }
  return options.serializeConfigWrite ? options.serializeConfigWrite(write) : write()
}
