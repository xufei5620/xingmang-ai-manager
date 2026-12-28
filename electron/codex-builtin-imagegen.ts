import path from 'node:path'
import * as TOML from '@iarna/toml'
import { editTomlArrayTableText, mutateCodexConfigToml } from './codex-config-toml'
import type { AccountSwitchWrite } from './config-files'
import { isRecord } from './input-guards'
import { relayProviderBaseUrlMatches, relaySites } from './relay-sites'
import { ensureSafeDataDirectory, readSafeUtf8File, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from './safe-local-data'

// Codex 自带的画图技能 imagegen（装在 CODEX_HOME/skills/.system 下）。它的默认做法是调 Codex 的内置画图，
// 那个工具只给 ChatGPT 账号登录（codex-rs/core/src/tools/spec_plan.rs 的 image_generation_available 要求
// 官方登录），用当前账号时永远没有；没有时它的规矩是先问齐参数、再让客户去配 OPENAI_API_KEY。它的说明
// 和我们的 images 技能差不多，AI 常常先选它（2026-11-29 yoyo 真机：说「帮我生成一个电商产品图」，Codex
// 反问四项后要客户配密钥，客户点名 images 才改用我们的）。所以用当前账号时在 config.toml 里只关它这一个：
//   [[skills.config]]
//   path = "<CODEX_HOME>/skills/.system/imagegen/SKILL.md"
//   enabled = false
// 只按路径写，不按名字写：0.110 及以前的 Codex 里这一项只认 path、而且必填，写 name 会让整份配置读不了，
// Codex 打不开；按路径写的老版本照样认。路径在 Codex 里两边都会规范化后再比（AbsolutePathBuf 的
// canonicalize），盘符大小写、搬过家的联接都对得上。
//
// 只改星芒的配置：config.toml 当前用的不是星芒的中转（客户自己接的别家服务、星芒从没写过的配置）就一个字
// 都不动，打包冒烟里那份客户自定义配置首次打开以后必须原样。
//
// 切回 ChatGPT 账号时它能用了，要打开：config-files.ts 从当前账号的配置做出 ChatGPT 配置的那两处
// （stripCodexRelayFromConfig）按记录拿掉星芒写的这一条，客户自己写的不动。存着的 ChatGPT 配置是离开
// ChatGPT 那一刻原样存的，里面不会有星芒的这一条。

export const CODEX_IMAGEGEN_SKILL_NAME = 'imagegen'
/** 放在 Codex config.toml 旁边，记当前账号配置里 imagegen 的「关」是不是星芒写的。 */
export const CODEX_IMAGEGEN_STATE_FILE = 'xingmang-codex-imagegen-state.json'

const MAX_CODEX_CONFIG_BYTES = 2 * 1024 * 1024
const RECORD_LABEL = 'Codex 自带画图技能开关记录'

export function codexImagegenSkillPath(codexHome: string): string {
  return path.join(path.resolve(codexHome), 'skills', '.system', CODEX_IMAGEGEN_SKILL_NAME, 'SKILL.md')
}

function pathKey(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

// 认法和 config-files.ts 的 classifyCodexConfigProfile 一样：model_provider 指向的那条 base_url 是星芒
// 某个站点的某条线路。拿站点的主地址去比，同一站点的别的线路也认得出（relayProviderBaseUrlMatches）。
// 不 import config-files.ts：它反过来 import 本文件。
function usesXingmangRelay(config: Record<string, unknown>): boolean {
  const providerName = typeof config.model_provider === 'string' ? config.model_provider.trim() : ''
  const providers = config.model_providers
  const entry = providerName && isRecord(providers) ? providers[providerName] : null
  const baseUrl = isRecord(entry) && typeof entry.base_url === 'string' ? entry.base_url : ''
  return baseUrl !== '' && relaySites.some((site) => relayProviderBaseUrlMatches('codex', baseUrl, site.providerBaseUrls.codex))
}

/** [[skills.config]] 的那几条；没有这一节是空数组，写得不对（不是表、不是数组）是 null，不替它改。 */
function skillConfigEntries(config: Record<string, unknown>): unknown[] | null {
  if (config.skills === undefined) return []
  if (!isRecord(config.skills)) return null
  if (config.skills.config === undefined) return []
  return Array.isArray(config.skills.config) ? config.skills.config : null
}

// 按名字的那条也算客户定过的：Codex 按先后叠加规则，按名字关了或开了，再加一条按路径的就会盖掉它。
function isImagegenEntry(entry: unknown, key: string): boolean {
  if (!isRecord(entry)) return false
  if (typeof entry.name === 'string' && entry.name.trim() === CODEX_IMAGEGEN_SKILL_NAME) return true
  return typeof entry.path === 'string' && pathKey(entry.path) === key
}

// 星芒只写这一种样子：按路径、关着、没有别的键。
function isPathOffEntry(entry: unknown, key: string): boolean {
  return isRecord(entry)
    && typeof entry.path === 'string'
    && pathKey(entry.path) === key
    && entry.enabled === false
    && Object.keys(entry).every((name) => name === 'path' || name === 'enabled')
}

/**
 * 配置里还没有任何关于 imagegen 的条目时，加一条按路径关掉它的。已经有的（开着、关着、按名字写的）
 * 都算定过了，不动：客户在星芒的技能页或配置里明写了要开，就照开。返回是否改动。
 */
export function applyCodexImagegenOff(config: Record<string, unknown>, codexHome: string): boolean {
  const entries = skillConfigEntries(config)
  if (entries === null) return false
  const skillPath = codexImagegenSkillPath(codexHome)
  const key = pathKey(skillPath)
  if (entries.some((entry) => isImagegenEntry(entry, key))) return false
  const skills = isRecord(config.skills) ? config.skills : {}
  skills.config = [...entries, { path: skillPath, enabled: false }]
  config.skills = skills
  return true
}

/**
 * 拿掉按路径关 imagegen 的那条（只认星芒写的那种样子）。拿完 [[skills.config]] 空了就整节拿掉，
 * skills 也空了一并拿掉：星芒写之前多半就没有这一节。是不是星芒写的由调用方按记录先判断。返回是否改动。
 */
export function removeCodexImagegenOff(config: Record<string, unknown>, codexHome: string): boolean {
  const entries = skillConfigEntries(config)
  if (!entries || entries.length === 0 || !isRecord(config.skills)) return false
  const key = pathKey(codexImagegenSkillPath(codexHome))
  const kept = entries.filter((entry) => !isPathOffEntry(entry, key))
  if (kept.length === entries.length) return false
  const skills = config.skills
  if (kept.length > 0) {
    skills.config = kept
  } else {
    delete skills.config
    if (Object.keys(skills).length === 0) delete config.skills
  }
  return true
}

function recordPath(codexHome: string): string {
  return path.join(path.resolve(codexHome), CODEX_IMAGEGEN_STATE_FILE)
}

function parseRecord(raw: string | null): boolean {
  if (!raw) return false
  try {
    const parsed = JSON.parse(raw) as unknown
    return isRecord(parsed) && parsed.version === 1 && parsed.offByXingmang === true
  } catch {
    return false
  }
}

/**
 * 当前账号配置里 imagegen 的「关」是不是星芒写的。读不了、读不懂、没有都算不是：宁可切到 ChatGPT 账号时
 * 少打开一次，也不拿掉客户自己的关。config-files.ts 的切换是同步的，所以有同步的这一份。
 */
export function readCodexImagegenOffRecordSync(codexHome: string): boolean {
  try {
    return parseRecord(readSafeUtf8FileSync(recordPath(codexHome), RECORD_LABEL, 1024))
  } catch {
    return false
  }
}

async function readRecord(codexHome: string): Promise<boolean> {
  try {
    return parseRecord(await readSafeUtf8File(recordPath(codexHome), RECORD_LABEL, 1024))
  } catch {
    return false
  }
}

async function writeRecord(codexHome: string, offByXingmang: boolean): Promise<void> {
  ensureSafeDataDirectory(path.resolve(codexHome), 'Codex 配置目录')
  await writeAtomicSafeUtf8File(recordPath(codexHome), `${JSON.stringify({ version: 1, offByXingmang })}\n`, RECORD_LABEL)
}

export interface CodexImagegenSyncResult {
  /** 这次往 config.toml 里写了关掉 imagegen 的那条。 */
  changed: boolean
}

/**
 * 登录同步、开机恢复登录、切换账号以后各跑一次。用当前账号、config.toml 用的是星芒的中转时：里面还没有
 * 关于 imagegen 的条目就加一条关掉它，并记下是星芒写的；已经有的不动（不是星芒写的，记录跟着改成「不是」）。用 ChatGPT 账号
 * 时什么都不做：切换那一步已经按记录拿掉了星芒的那条，这里再动就可能拿掉客户切过去以后自己关的。
 *
 * 星芒写的那条被拿掉了（Codex 的技能页里点「打开」就是删掉这一条，备份页恢复出老配置、重置配置也会没有），
 * 下次同步会再加上：用当前账号时 imagegen 只会让客户去配密钥，打开它没有用处。真想留着它的，在星芒技能页
 * 里打开（写成 enabled = true），这里就不再动。
 *
 * 尽力而为：config.toml 不在、读不懂、不是星芒的中转、skills 写得不对都不改也不报错，写不进去由调用方吞掉，不该拦住登录。
 */
export async function syncCodexImagegenForAccount(options: {
  codexHome: string
  officialCodex: boolean
  switchWrite?: AccountSwitchWrite
}): Promise<CodexImagegenSyncResult> {
  if (options.officialCodex) return { changed: false }
  const codexHome = path.resolve(options.codexHome)
  const configPath = path.join(codexHome, 'config.toml')
  const text = await readSafeUtf8File(configPath, 'Codex config.toml', MAX_CODEX_CONFIG_BYTES)
  if (!text?.trim()) return { changed: false }
  let parsed: Record<string, unknown>
  try {
    parsed = TOML.parse(text.replace(/^﻿/, ''))
  } catch {
    return { changed: false }
  }
  const entries = skillConfigEntries(parsed)
  if (entries === null) return { changed: false }
  const key = pathKey(codexImagegenSkillPath(codexHome))
  const offByXingmang = await readRecord(codexHome)
  if (entries.some((entry) => isImagegenEntry(entry, key))) {
    // 记着是星芒写的，现在那条却不是星芒写的样子（改成了开、换成按名字写）：是客户改的，以后归客户。
    const stillOurs = entries.some((entry) => isPathOffEntry(entry, key))
    if (offByXingmang && !stillOurs) await writeRecord(codexHome, false)
    return { changed: false }
  }
  if (!usesXingmangRelay(parsed)) return { changed: false }
  // 先记再写：写进了配置、记录却没写成，切到 ChatGPT 账号时就认不出这条是星芒的，imagegen 会一直关着。
  if (!offByXingmang) await writeRecord(codexHome, true)
  const result = mutateCodexConfigToml(configPath, {
    switchWrite: options.switchWrite,
    label: 'Codex config.toml',
    unreadable: 'skip',
    mutate: (config) => usesXingmangRelay(config) && applyCodexImagegenOff(config, codexHome),
    editText: (source, before, after) => editTomlArrayTableText(source, ['skills', 'config'], before, after),
  })
  return { changed: result.changed }
}
