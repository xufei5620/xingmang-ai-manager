import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ElementType, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, Bell, ChevronRight, ExternalLink, Gift, RefreshCw, X } from 'lucide-react'
import { Button } from '../../ui'
import { userFacingErrorMessage } from '../../business-common'
import { useLatestRequest } from '../../latest-request'
import { BlockedLinkHint, openExternalOrCopy, type BlockedLinkNotice } from '../../external-link-fallback'
import { MarkdownView, preloadMarkdown } from '../../markdown-view'
import { writeLocalPreference } from '../app/preferences'
import { useOnlineStatus } from './useOnlineStatus'
import type { RelayNotice, RelayNoticeReadMode } from '../../../../electron/relay-backend'
import { AnnouncementCollectionError, formatTimelineDate, formatTimelineListDate, readTimelineMigrated, rememberTimelineMigrated, timelineEntries, timelineMigrationReadIds, timelineTypeLabels, withMarkdownLineBreaks, type LocalAnnouncementEntry, type TimelineMeta, announcementAttentionKeys, announcementNotificationKey, legacyAnnouncementReadId, markLocalAnnouncementRead, parseAnnouncementCollectionBesideTimeline, readLegacyAnnouncementId, readLocalAnnouncementIds, readNotifiedAnnouncementKeys, readSeenAnnouncementKeys, rememberLocalAnnouncementIds, rememberNotifiedAnnouncementKeys, rememberSeenAnnouncementKeys, sameAnnouncementSnapshot } from './newapi-announcements'
import { activePromos, buildPromoTiers, formatPromoDeadline, formatPromoShortDeadline, localDayKey, nextPromoReminder, promoPreviewLines, promoShortName, readAcknowledgedPromos, readPromoBarHiddenDay, readRemindedPromos, readSnoozedPromos, rememberAcknowledgedPromo, rememberPromoBarHiddenDay, rememberRemindedPromo, rememberSnoozedPromo, stripSiteAddresses, visiblePromo, type PromoAnnouncement, type PromoTier } from './promo-announcements'

interface AnnouncementEntry { id: string; title: string; text: string; read: boolean; publishedAt?: string; timeline?: TimelineMeta }
type Announcement = Omit<RelayNotice, 'entries'> & { localEntries?: boolean; entries?: AnnouncementEntry[] }
interface Props {
  scope: string
  read(mode?: RelayNoticeReadMode): Promise<Announcement | null>
  /**
   * Changes after each balance refresh. That refresh is the app's only timed
   * request and it brings the new-api timeline along, so the periodic
   * announcement check follows it instead of running a timer of its own.
   */
  refreshTick?: number | null
  markRemoteRead?(id: string, entryId: string): Promise<void>
  syncLocalReads?(scope: string, ids: string[]): Promise<string[]>
  /** 铃铛下面那块小框开着没有；点其中一条才打开带详情的大框，大框由这里自己管。 */
  open: boolean
  onClose(): void
  onOpen(): void
  onUnread(value: boolean): void
  openExternal(url: string): Promise<unknown>
  /**
   * 公告里官网自己的图由主进程下好、换成 data: 地址交回（决定单 D89 a）：页面的安全设置不放网上图片，
   * 直接写 https 地址只会是破图标。缺省 = 这类图照旧显示「[图片：说明]」。
   */
  readImage?: ReadAnnouncementImage
  /** Official relay home used when the rich announcement exceeds the client cap. */
  noticeUrl?: string
  /** Asks the host for one system notification; the host owns the wording. */
  notify?(eventKey: string): void
  /** 充值活动卡片只挂在首页；别的页面仍是原来那条细横条。 */
  promoVisible?: boolean
  /**
   * 当前账号能在软件里充值时才给：卡片和活动条上的「前往充值」进「个人中心 › 充值与订阅」。
   * 带金额时充值页直接选好这一档。
   */
  onTopUp?(amount?: number): void
  /** 读当前账号的充值优惠设置（和充值页同一份），卡片按它列档位；缺省 = 不列档位，显示正文前三行。 */
  readTopupOffers?(): Promise<TopupOffers>
  /**
   * 首页提示区那一格（v4）：公告条、活动条和活动卡片画进去，跟首页自己的提示一起排。null = 不在首页，
   * 这几条都不挂（铃铛的红点照旧）；省略 = 照旧挂在顶栏下面（旧行为）。
   */
  noticeSlot?: HTMLElement | null
  /** 首页提示区还剩几条的位置（一页最多两条）；省略 = 两条。 */
  noticeRoom?: number
}

export interface TopupOffers { amountOptions: number[]; discounts: Record<string, number> }

export type ReadAnnouncementImage = (url: string) => Promise<string>

/** 仍然需要提醒的活动：剔除已点「不再提醒此活动」和今日已点「今天不再提醒」的条目。 */
export function remindablePromos(
  promos: readonly PromoAnnouncement[],
  acknowledged: readonly string[],
  snoozed: Readonly<Record<string, string>>,
  today: string,
): PromoAnnouncement[] {
  return promos.filter((item) => !acknowledged.includes(item.id) && snoozed[item.id] !== today)
}

/**
 * 铃铛是否展示红点：只跟未看过的公告（unseen）走。
 * 点「不再提醒此活动」「今天不再提醒」、关闭活动条或打开铃铛查看后，对应条目均已记入已看，红点真正熄灭。
 */
export function announcementBellUnread(unseen: boolean): boolean {
  return unseen
}

function popoverExitMs(baseMs = 130): number {
  if (typeof document === 'undefined' || typeof window === 'undefined') return 0
  const root = document.documentElement
  if (root.dataset.reducedMotion === 'true' || root.dataset.systemReducedMotion === 'true' || root.dataset.reduceMotion === '1') return 0
  const style = getComputedStyle(root)
  const scale = Number.parseFloat(style.getPropertyValue('--motion-scale')) || 1
  const rawExit = Number.parseFloat(style.getPropertyValue('--motion-exit-base'))
  const exitBase = Number.isFinite(rawExit) && rawExit > 0 ? rawExit : baseMs
  return Math.max(0, Math.round(exitBase * scale) + 16)
}

// 充值优惠设置很少改，活动期间最多十分钟重读一次，不跟着每分钟的余额刷新走。
const topupOffersReuseMs = 10 * 60 * 1000

// 公告要及时到用户眼前，但不能自己再开一个定时器去拉：定时检查跟着余额刷新走
// （看着软件时每分钟、后台时每 10 分钟）。星芒账号的时间线就在余额那次请求里，
// 这里只取主进程已经拿到的；另一个站点的公告要单独请求，所以最多十分钟看一次。
export const announcementPollIntervalMs = 10 * 60 * 1000

interface AnnouncementError {
  message: string
  responseTooLarge: boolean
  /** 公告合集读不出来：那句叫客户「重新读取」或到官网看，两个按钮都要摆出来。 */
  collectionUnreadable?: boolean
}

const announcementBlockTags = new Set([
  'article', 'blockquote', 'dd', 'div', 'dl', 'dt', 'footer', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'header', 'li', 'ol', 'p', 'pre', 'section',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
])
const announcementBlockElements: Record<string, ElementType> = {
  article: 'article', blockquote: 'blockquote', dd: 'dd', div: 'div', dl: 'dl', dt: 'dt',
  footer: 'footer', h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', h5: 'h5', h6: 'h6', header: 'header',
  li: 'li', ol: 'ol', p: 'p', pre: 'pre', section: 'section', table: 'table', tbody: 'tbody',
  td: 'td', tfoot: 'tfoot', th: 'th', thead: 'thead', tr: 'tr', ul: 'ul',
}
const announcementSkipTags = new Set(['iframe', 'link', 'meta', 'noscript', 'object', 'script', 'style', 'svg', 'template', 'textarea'])
// Only switch to the DOMParser path for actual HTML elements. A broad
// `<[a-z]...>` check treats Markdown autolinks such as `<https://...>` as
// HTML, which makes the Markdown parser skip the whole announcement.
const announcementHtmlTagPattern = /<\s*\/?\s*(?:article|a|b|blockquote|body|br|code|dd|del|details|div|dl|dt|em|figcaption|figure|footer|h[1-6]|head|header|hr|html|i|iframe|img|input|kbd|li|link|main|meta|nav|noscript|object|ol|p|pre|section|small|span|strong|style|sub|summary|sup|svg|table|tbody|td|textarea|tfoot|th|thead|tr|u|ul)\b[^>]*>/i
const maximumAnnouncementNodes = 20_000
const maximumAnnouncementDepth = 32
const maximumNativeCssRules = 2_000
const maximumNativeCssDeclarations = 30_000
const maximumNativeCssTextLength = 4 * 1024 * 1024
const maximumNativeCssValueLength = 2 * 1024 * 1024
const maximumNativeSvgBytes = 256 * 1024
const nativeRootClassPattern = /^xm-(?:native|newapi)-[a-z0-9_-]{8,80}$/i
const nativeMarkerPattern = /^[a-z0-9._-]{1,80}$/i
const nativeHtmlTags = new Set([
  'a', 'article', 'aside', 'b', 'blockquote', 'br', 'code', 'dd', 'div', 'dl',
  'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'i', 'img', 'kbd', 'li', 'main', 'nav', 'ol', 'p',
  'pre', 'section', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody',
  'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul',
])
const nativeSvgTags = new Set([
  'circle', 'clippath', 'defs', 'ellipse', 'g', 'line', 'lineargradient', 'mask',
  'path', 'polygon', 'polyline', 'radialgradient', 'rect', 'stop', 'svg',
])
const nativeDropTags = new Set([
  'audio', 'base', 'button', 'embed', 'form', 'iframe', 'input', 'link', 'meta',
  'noscript', 'object', 'script', 'select', 'source', 'template', 'textarea',
  'video',
])
const nativeSvgAttributes = new Set([
  'aria-hidden', 'class', 'clip-path', 'clip-rule', 'cx', 'cy', 'd', 'fill', 'fill-opacity',
  'fill-rule', 'focusable', 'fx', 'fy', 'gradienttransform', 'gradientunits',
  'height', 'id', 'offset', 'opacity', 'points', 'preserveaspectratio', 'r', 'refx',
  'refy', 'role', 'rx', 'ry', 'spreadmethod', 'stop-color', 'stop-opacity',
  'stroke', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'stroke-width',
  'transform', 'viewbox', 'width', 'x', 'x1', 'x2', 'y', 'y1', 'y2',
])
const nativeHtmlAttributes = new Set([
  'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-hidden', 'class',
  'colspan', 'datetime', 'dir', 'height', 'id', 'lang', 'role', 'rowspan', 'scope',
  'title', 'width',
])
const nativeClassPattern = /^-?[_a-z][-_a-z0-9]{0,79}$/i
const nativeAttributeNamePattern = /^data-[-_a-z0-9]{1,72}$/i
const nativeAttributeValuePattern = /^[^\u0000-\u001f\u007f]{0,300}$/
const nativeIdPattern = /^[_a-z][-_:.a-z0-9]{0,127}$/i
const nativeCssPropertyPattern = /^(?:--[-_a-z0-9]{1,80}|-?[_a-z][-_a-z0-9]{0,100})$/i
const nativeCssUnsafeValuePattern = /(?:url\s*\(|image-set\s*\(|cross-fade\s*\(|(?:java|vb)script\s*:|data\s*:|https?\s*:|file\s*:|blob\s*:|@import|expression\s*\(|-moz-binding|behavior\s*:|<|>)/i
const nativeCssDataPngPattern = /url\(\s*(?:(["'])(data:image\/png;base64,[a-z0-9+/]+={0,2})\1|(data:image\/png;base64,[a-z0-9+/]+={0,2}))\s*\)/gi
const nativeSvgLocalReferencePattern = /url\(\s*#[a-z_][-_:.a-z0-9]*\s*\)/gi
export const nativeAnnouncementIframeSandbox = 'allow-same-origin'
export const nativeAnnouncementIframeCsp = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'"
const nativeIframeCsp = nativeAnnouncementIframeCsp
const svgNamespace = 'http://www.w3.org/2000/svg'

interface NativeSanitizerBudget {
  nodes: number
  cssRules: number
  cssDeclarations: number
}

interface NativeSanitizerContext {
  output: Document
  parser: DOMParser
  rootClass: string
  budget: NativeSanitizerBudget
}

function announcementOrigin(noticeUrl: string | undefined): string | null {
  if (!noticeUrl) return null
  try {
    const url = new URL(noticeUrl)
    return url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

export function safeAnnouncementHref(value: string | null): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    return url.href
  } catch {
    return null
  }
}

export function safeAnnouncementImage(value: string | null, origin: string | null): string | null {
  if (!value) return null
  const trimmed = value.trim()
  // Embedded SVG can contain active references. Raster data URLs are enough
  // for the relay's QR/art assets and keep the announcement inert.
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed.length <= 2_000_000 ? trimmed : null
  }
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'https:' || url.username || url.password || !origin || url.origin !== origin) return null
    url.hash = ''
    return url.href
  } catch {
    return null
  }
}

function splitNativeSelectors(value: string): string[] {
  const selectors: string[] = []
  let current = ''
  let depth = 0
  let quote = ''
  let escaped = false
  for (const character of value) {
    if (escaped) {
      current += character
      escaped = false
      continue
    }
    if (character === '\\') {
      current += character
      escaped = true
      continue
    }
    if (quote) {
      current += character
      if (character === quote) quote = ''
      continue
    }
    if (character === '"' || character === "'") {
      current += character
      quote = character
      continue
    }
    if (character === '(' || character === '[') depth += 1
    else if (character === ')' || character === ']') depth = Math.max(0, depth - 1)
    if (character === ',' && depth === 0) {
      selectors.push(current.trim())
      current = ''
    } else current += character
  }
  if (current.trim()) selectors.push(current.trim())
  return selectors
}

export function isSafeNativeAnnouncementSelector(value: string, rootClass: string): boolean {
  if (!nativeRootClassPattern.test(rootClass) || !value || value.length > 4_096) return false
  const root = `.${rootClass}`
  const prefixes = [root, `html.dark ${root}`, `html:not(.dark) ${root}`]
  return splitNativeSelectors(value).every((selector) => prefixes.some((prefix) => {
    if (!selector.startsWith(prefix)) return false
    const next = selector.slice(prefix.length, prefix.length + 1)
    return !next || /[\s>+~.#:[(]/.test(next)
  }))
}

export function isSafeNativeAnnouncementCssValue(value: string): boolean {
  if (value.length > maximumNativeCssValueLength || value.includes('\\')) return false
  let invalidDataImage = false
  const withoutDataImages = value.replace(nativeCssDataPngPattern, (_match, _quote, quotedUrl: string | undefined, bareUrl: string | undefined) => {
    if (!safeNativePngDataUrl(quotedUrl ?? bareUrl ?? '')) invalidDataImage = true
    return ''
  })
  return !invalidDataImage && !nativeCssUnsafeValuePattern.test(withoutDataImages)
}

function sanitizeNativeClass(value: string): string {
  return value.split(/\s+/).filter((entry) => nativeClassPattern.test(entry)).slice(0, 32).join(' ')
}

function splitNativeCssDeclarations(value: string): string[] {
  const declarations: string[] = []
  let current = ''
  let depth = 0
  let quote = ''
  let escaped = false
  for (const character of value) {
    if (escaped) {
      current += character
      escaped = false
      continue
    }
    if (character === '\\') {
      current += character
      escaped = true
      continue
    }
    if (quote) {
      current += character
      if (character === quote) quote = ''
      continue
    }
    if (character === '"' || character === "'") {
      current += character
      quote = character
      continue
    }
    if (character === '(' || character === '[') depth += 1
    else if (character === ')' || character === ']') depth = Math.max(0, depth - 1)
    if (character === ';' && depth === 0) {
      if (current.trim()) declarations.push(current.trim())
      current = ''
    } else current += character
  }
  if (current.trim()) declarations.push(current.trim())
  return declarations
}

function nativeDeclarationSeparator(value: string): number {
  let depth = 0
  let quote = ''
  let escaped = false
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (escaped) { escaped = false; continue }
    if (character === '\\') { escaped = true; continue }
    if (quote) { if (character === quote) quote = ''; continue }
    if (character === '"' || character === "'") { quote = character; continue }
    if (character === '(' || character === '[') depth += 1
    else if (character === ')' || character === ']') depth = Math.max(0, depth - 1)
    else if (character === ':' && depth === 0) return index
  }
  return -1
}

function sanitizeNativeCssDeclarations(style: CSSStyleDeclaration, budget: NativeSanitizerBudget): string | null {
  const declarations: string[] = []
  // Iterating CSSStyleDeclaration expands `background: var(--surface)` into
  // empty longhands in Chromium. Its normalized cssText preserves the safe
  // shorthand, so split that text at top-level separators instead.
  for (const declaration of splitNativeCssDeclarations(style.cssText)) {
    if (++budget.cssDeclarations > maximumNativeCssDeclarations) return null
    const separator = nativeDeclarationSeparator(declaration)
    if (separator < 1) continue
    const property = declaration.slice(0, separator).trim().toLowerCase()
    const rawValue = declaration.slice(separator + 1).trim()
    const important = /\s*!important\s*$/i.test(rawValue)
    const value = important ? rawValue.replace(/\s*!important\s*$/i, '').trim() : rawValue
    if (!nativeCssPropertyPattern.test(property) || property === 'src' || !value || !isSafeNativeAnnouncementCssValue(value)) continue
    declarations.push(`${property}:${value}${important ? ' !important' : ''}`)
  }
  return declarations.join(';')
}

function sanitizeNativeInlineStyle(value: string, budget: NativeSanitizerBudget): string | null {
  if (!value || value.length > maximumNativeCssValueLength || /[<>\u0000]/.test(value)) return null
  const probe = document.createElement('span')
  probe.style.cssText = value
  return sanitizeNativeCssDeclarations(probe.style, budget)
}

function sanitizeNativeCssRules(
  rules: CSSRuleList,
  rootClass: string,
  budget: NativeSanitizerBudget,
  depth = 0,
): string | null {
  if (depth > 8) return null
  const output: string[] = []
  for (const rule of Array.from(rules)) {
    if (++budget.cssRules > maximumNativeCssRules) return null
    const styleRule = rule as CSSStyleRule
    if (typeof styleRule.selectorText === 'string' && styleRule.style) {
      if (!isSafeNativeAnnouncementSelector(styleRule.selectorText, rootClass)) continue
      const declarations = sanitizeNativeCssDeclarations(styleRule.style, budget)
      if (declarations === null) return null
      if (declarations) output.push(`${styleRule.selectorText}{${declarations}}`)
      continue
    }
    const groupingRule = rule as CSSRule & { cssRules?: CSSRuleList }
    if (!groupingRule.cssRules) continue
    const openingBrace = rule.cssText.indexOf('{')
    if (openingBrace < 0) continue
    const header = rule.cssText.slice(0, openingBrace).trim()
    if (!/^@(media|container)\s+[-_a-z0-9\s():.,/%='"\[\]]{1,300}$/i.test(header)) continue
    const nested = sanitizeNativeCssRules(groupingRule.cssRules, rootClass, budget, depth + 1)
    if (nested === null) return null
    if (nested) output.push(`${header}{${nested}}`)
  }
  return output.join('')
}

function sanitizeNativeCss(value: string, rootClass: string, budget: NativeSanitizerBudget): string | null {
  if (!value || value.length > maximumNativeCssTextLength) return null
  try {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(value)
    return sanitizeNativeCssRules(sheet.cssRules, rootClass, budget)
  } catch {
    return null
  }
}

function decodeBase64(value: string, maximumBytes: number): Uint8Array | null {
  const compact = value.replace(/\s+/g, '')
  if (!compact || compact.length > Math.ceil(maximumBytes / 3) * 4 + 4 || !/^[a-z0-9+/]+={0,2}$/i.test(compact)) return null
  try {
    const decoded = atob(compact)
    if (decoded.length > maximumBytes) return null
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
  } catch {
    return null
  }
}

function safeNativePngDataUrl(value: string): string | null {
  const png = /^data:image\/png;base64,([a-z0-9+/]+={0,2})$/i.exec(value.trim())
  if (!png) return null
  const bytes = decodeBase64(png[1], 1_500_000)
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (!bytes || bytes.length < 24 || !signature.every((byte, index) => bytes[index] === byte)
    || String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR') return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  return width > 0 && height > 0 && width <= 4_096 && height <= 4_096 && width * height <= 16_000_000
    ? `data:image/png;base64,${png[1]}`
    : null
}

function encodeBase64(value: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < value.length; offset += 8_192) {
    binary += String.fromCharCode(...value.subarray(offset, offset + 8_192))
  }
  return btoa(binary)
}

function isSafeNativeSvgValue(value: string): boolean {
  if (value.length > 65_536 || value.includes('\\') || /[\u0000-\u001f\u007f<>]/.test(value)) return false
  const withoutLocalReferences = value.replace(nativeSvgLocalReferencePattern, '')
  return !/(?:url\s*\(|(?:java|vb)script\s*:|data\s*:|https?\s*:|file\s*:|blob\s*:|\/\/)/i.test(withoutLocalReferences)
}

function sanitizeStaticSvgElement(element: Element, budget: NativeSanitizerBudget, depth = 0): boolean {
  if (depth > maximumAnnouncementDepth || ++budget.nodes > maximumAnnouncementNodes) return false
  const tag = element.localName.toLowerCase()
  if (element.namespaceURI !== svgNamespace || !nativeSvgTags.has(tag)) return false
  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.name.toLowerCase()
    if (name === 'xmlns' && tag === 'svg' && attribute.value === svgNamespace) continue
    if (name === 'style') {
      const safeStyle = sanitizeNativeInlineStyle(attribute.value, budget)
      if (safeStyle) element.setAttribute('style', safeStyle)
      else element.removeAttribute(attribute.name)
      continue
    }
    if (!nativeSvgAttributes.has(name)
      || (name === 'id' && !nativeIdPattern.test(attribute.value))
      || !isSafeNativeSvgValue(attribute.value)) element.removeAttribute(attribute.name)
  }
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 1) {
      if (!sanitizeStaticSvgElement(child as Element, budget, depth + 1)) child.remove()
    } else if (child.nodeType !== 3) child.remove()
  }
  return true
}

function sanitizeNativeSvgDataUrl(value: string, parser: DOMParser, budget: NativeSanitizerBudget): string | null {
  const match = /^data:image\/svg\+xml;base64,([a-z0-9+/=\s]+)$/i.exec(value.trim())
  if (!match) return null
  const bytes = decodeBase64(match[1], maximumNativeSvgBytes)
  if (!bytes) return null
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const parsed = parser.parseFromString(source, 'image/svg+xml')
    const root = parsed.documentElement
    if (root.localName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror') || !sanitizeStaticSvgElement(root, budget)) return null
    root.setAttribute('xmlns', svgNamespace)
    const serialized = new XMLSerializer().serializeToString(root)
    const sanitizedBytes = new TextEncoder().encode(serialized)
    if (sanitizedBytes.length > maximumNativeSvgBytes) return null
    return `data:image/svg+xml;base64,${encodeBase64(sanitizedBytes)}`
  } catch {
    return null
  }
}

function sanitizeNativeImageDataUrl(value: string | null, parser: DOMParser, budget: NativeSanitizerBudget): string | null {
  if (!value) return null
  const trimmed = value.trim()
  const png = safeNativePngDataUrl(trimmed.replace(/\s+/g, ''))
  if (png) return png
  return sanitizeNativeSvgDataUrl(trimmed, parser, budget)
}

function copyNativeAttributes(source: Element, target: Element, context: NativeSanitizerContext, svg: boolean): void {
  for (const attribute of Array.from(source.attributes)) {
    const name = attribute.name.toLowerCase()
    const value = attribute.value
    if (name.startsWith('on') || name === 'href' || name === 'src' || name === 'target' || name === 'rel') continue
    if (name === 'style') {
      const safeStyle = sanitizeNativeInlineStyle(value, context.budget)
      if (safeStyle) target.setAttribute('style', safeStyle)
      continue
    }
    if (name === 'class') {
      const safeClass = sanitizeNativeClass(value)
      if (safeClass) target.setAttribute('class', safeClass)
      continue
    }
    if (svg) {
      if (nativeSvgAttributes.has(name) && isSafeNativeSvgValue(value)) target.setAttribute(attribute.name, value)
      continue
    }
    if (name.startsWith('data-')) {
      if (name === 'data-xm-external-href') continue
      if (nativeAttributeNamePattern.test(name) && nativeAttributeValuePattern.test(value)) target.setAttribute(name, value)
      continue
    }
    if (!nativeHtmlAttributes.has(name) || !nativeAttributeValuePattern.test(value)) continue
    if (name === 'id' && !nativeIdPattern.test(value)) continue
    if ((name === 'width' || name === 'height' || name === 'colspan' || name === 'rowspan') && !/^\d{1,4}$/.test(value)) continue
    if (name === 'dir' && !/^(?:ltr|rtl|auto)$/i.test(value)) continue
    if (name === 'lang' && !/^[a-z0-9-]{1,35}$/i.test(value)) continue
    target.setAttribute(name, value)
  }
}

function cloneNativeAnnouncementNode(source: ChildNode, context: NativeSanitizerContext, depth = 0): Node[] | null {
  if (depth > maximumAnnouncementDepth || ++context.budget.nodes > maximumAnnouncementNodes) return null
  if (source.nodeType === 3) return [context.output.createTextNode(source.textContent ?? '')]
  if (source.nodeType !== 1) return []
  const element = source as Element
  const tag = element.localName.toLowerCase()
  const svg = element.namespaceURI === svgNamespace
  if (svg && !nativeSvgTags.has(tag)) return []
  if (!svg && nativeDropTags.has(tag)) return []
  if (!svg && tag === 'style') {
    const css = sanitizeNativeCss(element.textContent ?? '', context.rootClass, context.budget)
    if (css === null) return null
    if (!css) return []
    const style = context.output.createElement('style')
    copyNativeAttributes(element, style, context, false)
    style.textContent = css
    return [style]
  }
  if (!svg && !nativeHtmlTags.has(tag)) {
    const unwrapped: Node[] = []
    for (const child of Array.from(element.childNodes)) {
      const cloned = cloneNativeAnnouncementNode(child, context, depth + 1)
      if (cloned === null) return null
      unwrapped.push(...cloned)
    }
    return unwrapped
  }
  const clone = svg
    ? context.output.createElementNS(svgNamespace, element.localName)
    : context.output.createElement(tag)
  copyNativeAttributes(element, clone, context, svg)
  if (!svg && tag === 'img') {
    const src = sanitizeNativeImageDataUrl(element.getAttribute('src'), context.parser, context.budget)
    if (!src) return []
    clone.setAttribute('src', src)
    clone.setAttribute('loading', 'lazy')
    clone.setAttribute('referrerpolicy', 'no-referrer')
    const alt = (element.getAttribute('alt') ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200)
    clone.setAttribute('alt', alt)
  }
  if (!svg && tag === 'a') {
    const href = safeAnnouncementHref(element.getAttribute('href'))
    if (href) {
      clone.setAttribute('data-xm-external-href', href)
      clone.setAttribute('role', 'link')
      clone.setAttribute('tabindex', '0')
    }
  }
  for (const child of Array.from(element.childNodes)) {
    const cloned = cloneNativeAnnouncementNode(child, context, depth + 1)
    if (cloned === null) return null
    for (const node of cloned) clone.appendChild(node)
  }
  return [clone]
}

function findNativeAnnouncementRoot(parsed: Document): { element: Element; rootClass: string } | null {
  const roots = Array.from(parsed.body.children)
  if (roots.length !== 1 || Array.from(parsed.body.childNodes).some((node) => node !== roots[0] && node.nodeType === 3 && node.textContent?.trim())) return null
  const element = roots[0]
  const marker = element.hasAttribute('data-xm-native')
    ? element.getAttribute('data-xm-native')
    : element.getAttribute('data-newapi-notice')
  if (!marker || !nativeMarkerPattern.test(marker)) return null
  const rootClass = Array.from(element.classList).find((name) => nativeRootClassPattern.test(name))
  return rootClass ? { element, rootClass } : null
}

function selectNativeAnnouncementTheme(root: Element, dark: boolean): boolean {
  const children = Array.from(root.children)
  const xmStates = children.filter((element) => element.hasAttribute('data-xm-state'))
  if (xmStates.length) {
    const wanted = dark ? 'zh-dark' : 'zh-light'
    const selected = xmStates.filter((element) => element.getAttribute('data-xm-state') === wanted)
    if (selected.length !== 1) return false
    for (const element of xmStates) {
      if (element === selected[0]) element.removeAttribute('hidden')
      else element.remove()
    }
    return true
  }
  const newApiStates = children.filter((element) => element.hasAttribute('data-newapi-theme'))
  if (!newApiStates.length) return true
  const wanted = dark ? 'dark' : 'light'
  const selected = newApiStates.filter((element) => element.getAttribute('data-newapi-theme') === wanted)
  if (selected.length !== 1) return false
  for (const element of newApiStates) {
    if (element === selected[0]) element.removeAttribute('hidden')
    else element.remove()
  }
  return true
}

export function buildNativeAnnouncementSrcDoc(text: string, dark: boolean): string | null {
  if (typeof DOMParser === 'undefined' || typeof document === 'undefined' || typeof CSSStyleSheet === 'undefined'
    || !/\bdata-(?:xm-native|newapi-notice)\s*=/i.test(text)) return null
  try {
    const parser = new DOMParser()
    const parsed = parser.parseFromString(text, 'text/html')
    const source = findNativeAnnouncementRoot(parsed)
    if (!source || !selectNativeAnnouncementTheme(source.element, dark)) return null
    const output = document.implementation.createHTMLDocument('')
    const context: NativeSanitizerContext = {
      output,
      parser,
      rootClass: source.rootClass,
      budget: { nodes: 0, cssRules: 0, cssDeclarations: 0 },
    }
    const cloned = cloneNativeAnnouncementNode(source.element, context)
    if (!cloned || cloned.length !== 1 || cloned[0].nodeType !== 1) return null
    const cleanRoot = cloned[0] as Element
    if (!cleanRoot.classList.contains(source.rootClass)
      || (!cleanRoot.hasAttribute('data-xm-native') && !cleanRoot.hasAttribute('data-newapi-notice'))) return null
    output.documentElement.lang = (cleanRoot.getAttribute('lang') ?? 'zh-CN').slice(0, 35)
    output.documentElement.classList.toggle('dark', dark)
    output.documentElement.dataset.theme = dark ? 'dark' : 'light'
    const charset = output.createElement('meta')
    charset.setAttribute('charset', 'UTF-8')
    const csp = output.createElement('meta')
    csp.setAttribute('http-equiv', 'Content-Security-Policy')
    csp.setAttribute('content', nativeIframeCsp)
    const colorScheme = output.createElement('meta')
    colorScheme.setAttribute('name', 'color-scheme')
    colorScheme.setAttribute('content', dark ? 'dark' : 'light')
    const reset = output.createElement('style')
    reset.textContent = `html,body{box-sizing:border-box;margin:0;min-width:0;background:transparent;color-scheme:${dark ? 'dark' : 'light'}}body{overflow:auto}`
    output.head.replaceChildren(charset, csp, colorScheme, reset)
    output.body.replaceChildren(cleanRoot)
    return `<!doctype html>${output.documentElement.outerHTML}`
  } catch {
    return null
  }
}

export function announcementTextPreview(value: string): string {
  const plain = value
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    // Keep the banner useful for Markdown notices too. The full body is
    // parsed by ReactMarkdown; this bounded preview only removes syntax and
    // never attempts to interpret links or embedded content.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/gm, '')
    .replace(/(```|~~~|`|\*\*|__|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > 160 ? `${plain.slice(0, 160)}…` : plain
}

function renderAnnouncementNodes(
  nodes: readonly ChildNode[],
  openExternal: (url: string) => Promise<unknown>,
  onError: (cause: unknown) => void,
  imageOrigin: string | null,
  readImage: ReadAnnouncementImage | undefined,
  keyPrefix = 'notice',
  depth = 0,
  budget: { count: number } = { count: 0 },
): ReactNode[] {
  if (depth > maximumAnnouncementDepth || budget.count >= maximumAnnouncementNodes) return []
  return nodes.flatMap<ReactNode>((node, index): ReactNode[] => {
    if (++budget.count > maximumAnnouncementNodes) return []
    const key = `${keyPrefix}-${index}`
    if (node.nodeType === 3) return [node.textContent]
    if (node.nodeType !== 1) return []
    const element = node as Element
    const tag = element.tagName.toLowerCase()
    if (announcementSkipTags.has(tag)) return []
    const children = renderAnnouncementNodes(
      Array.from(element.childNodes),
      openExternal,
      onError,
      imageOrigin,
      readImage,
      key,
      depth + 1,
      budget,
    )
    if (tag === 'br') return [<br key={key} />]
    if (tag === 'hr') return [<hr key={key} />]
    if (tag === 'a') {
      const href = safeAnnouncementHref(element.getAttribute('href'))
      if (!href) return [<span key={key}>{children}</span>]
      return [
        <a
          key={key}
          href={href}
          rel="noreferrer"
          onClick={(event) => {
            event.preventDefault()
            void openExternal(href).catch(onError)
          }}
        >
          {children}
        </a>,
      ]
    }
    if (tag === 'img') {
      const alt = (element.getAttribute('alt') ?? '').trim().slice(0, 200)
      const src = safeAnnouncementImage(element.getAttribute('src'), imageOrigin)
      const fallback = alt ? <span>[图片：{alt}]</span> : null
      return src
        ? [<AnnouncementImage key={key} src={src} alt={alt} readImage={readImage} fallback={fallback} />]
        : (fallback ? [<span key={key}>[图片：{alt}]</span>] : [])
    }
    if (announcementBlockTags.has(tag)) {
      const Block = announcementBlockElements[tag] ?? 'div'
      return [<Block key={key} className={`v2-announcement-${tag}`}>{children}</Block>]
    }
    if (tag === 'strong' || tag === 'b') return [<strong key={key}>{children}</strong>]
    if (tag === 'em' || tag === 'i') return [<em key={key}>{children}</em>]
    if (tag === 'code') return [<code key={key}>{children}</code>]
    return [<span key={key}>{children}</span>]
  })
}

interface AnnouncementImageResult { src: string; dataUrl: string | null }

/**
 * 公告里的一张图。data: 图直接显示；官网的 https 图交给主进程下好（readImage），拿回来的 data: 地址再过一遍
 * safeAnnouncementImage 才显示。下的时候先空着，下不下来、没给 readImage 就显示 fallback（「[图片：说明]」），
 * 页面自己从不去连网上的图。
 */
function AnnouncementImage({ src, alt, readImage, fallback }: {
  src: string
  alt: string
  readImage: ReadAnnouncementImage | undefined
  fallback: ReactNode
}) {
  const inline = src.startsWith('data:')
  const [result, setResult] = useState<AnnouncementImageResult | null>(null)
  useEffect(() => {
    if (inline || !readImage) return undefined
    let current = true
    readImage(src).then((value) => {
      if (!current) return
      const safe = safeAnnouncementImage(value, null)
      setResult({ src, dataUrl: safe?.startsWith('data:') ? safe : null })
    }, () => {
      if (current) setResult({ src, dataUrl: null })
    })
    return () => { current = false }
  }, [inline, readImage, src])
  if (inline) return <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
  if (!readImage) return fallback
  if (result?.src !== src) return null
  return result.dataUrl ? <img src={result.dataUrl} alt={alt} loading="lazy" referrerPolicy="no-referrer" /> : fallback
}

function useAnnouncementDarkTheme(): boolean {
  const [dark, setDark] = useState(() => typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark')
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return undefined
    const update = () => setDark(document.documentElement.dataset.theme === 'dark')
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    update()
    return () => observer.disconnect()
  }, [])
  return dark
}

function NativeAnnouncementFrame({
  srcDoc,
  openExternal,
  onError,
  onClose,
}: {
  srcDoc: string
  openExternal: (url: string) => Promise<unknown>
  onError: (cause: unknown) => void
  onClose?: () => void
}) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame) return undefined
    let boundDocument: Document | null = null
    const activate = (target: EventTarget | null) => {
      const closest = (target as Element | null)?.closest
      const link = typeof closest === 'function'
        ? closest.call(target, 'a[role="link"][data-xm-external-href]') as Element | null
        : null
      const href = safeAnnouncementHref(link?.getAttribute('data-xm-external-href') ?? null)
      if (href) void openExternal(href).catch(onError)
      return Boolean(href)
    }
    const click = (event: Event) => {
      event.preventDefault()
      if (activate(event.target)) event.stopPropagation()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && onClose) {
        event.preventDefault()
        event.stopPropagation()
        onClose()
        return
      }
      if (event.key !== 'Enter' && event.key !== ' ') return
      if (!activate(event.target)) return
      event.preventDefault()
      event.stopPropagation()
    }
    const unbind = () => {
      boundDocument?.removeEventListener('click', click, true)
      boundDocument?.removeEventListener('keydown', keydown, true)
      boundDocument = null
    }
    const bind = () => {
      const nextDocument = frame.contentDocument
      if (!nextDocument || nextDocument === boundDocument) return
      unbind()
      boundDocument = nextDocument
      boundDocument.addEventListener('click', click, true)
      boundDocument.addEventListener('keydown', keydown, true)
    }
    frame.addEventListener('load', bind)
    bind()
    return () => {
      frame.removeEventListener('load', bind)
      unbind()
    }
  }, [srcDoc, openExternal, onError, onClose])
  return <iframe
    ref={frameRef}
    className="v2-announcement-native-frame"
    data-testid="announcement-native-frame"
    sandbox={nativeAnnouncementIframeSandbox}
    referrerPolicy="no-referrer"
    srcDoc={srcDoc}
    tabIndex={0}
    title="公告正文"
  />
}

export function AnnouncementContent({
  text,
  noticeUrl,
  readImage,
  openExternal,
  onError,
  onClose,
}: {
  text: string
  noticeUrl?: string
  /** 见 Props.readImage。 */
  readImage?: ReadAnnouncementImage
  openExternal: (url: string) => Promise<unknown>
  onError: (cause: unknown) => void
  onClose?: () => void
}) {
  const dark = useAnnouncementDarkTheme()
  const nativeSrcDoc = useMemo(() => buildNativeAnnouncementSrcDoc(text, dark), [text, dark])
  if (nativeSrcDoc) return <NativeAnnouncementFrame srcDoc={nativeSrcDoc} openExternal={openExternal} onError={onError} onClose={onClose} />
  const hasHtml = announcementHtmlTagPattern.test(text)
  if (hasHtml && typeof DOMParser !== 'undefined') {
    const parsed = new DOMParser().parseFromString(text, 'text/html')
    return (
      <div className="v2-announcement-rich">
        {renderAnnouncementNodes(
          Array.from(parsed.body.childNodes),
          openExternal,
          onError,
          announcementOrigin(noticeUrl),
          readImage,
        )}
      </div>
    )
  }
  const imageOrigin = announcementOrigin(noticeUrl)
  return (
    <div className="v2-announcement-content">
      <MarkdownView
        gfm
        text={text}
        components={{
          img: ({ alt, src }) => {
            const safeSrc = safeAnnouncementImage(src ?? null, imageOrigin)
            const fallback = <span>[图片：{alt ?? ''}]</span>
            return safeSrc
              ? <AnnouncementImage src={safeSrc} alt={alt ?? ''} readImage={readImage} fallback={fallback} />
              : fallback
          },
          a: ({ children, href }) => {
            const safeHref = safeAnnouncementHref(href ?? null)
            return safeHref
              ? <a href={safeHref} rel="noreferrer" onClick={(event) => { event.preventDefault(); void openExternal(safeHref).catch(onError) }}>{children}</a>
              : <span>{children}</span>
          },
          input: ({ checked, type }) => type === 'checkbox'
            ? <input type="checkbox" className="xm-checkbox" checked={Boolean(checked)} disabled readOnly aria-hidden="true" />
            : null,
        }}
      />
    </div>
  )
}

/**
 * Keep the transport cap meaningful while turning its expected failure mode
 * into an actionable UI state. Electron may prefix the original error with
 * "Error invoking remote method ...", so match the stable, sanitized portion
 * emitted by `readBoundedResponseText` instead of the whole message.
 */
function TimelineTag({ type }: { type: TimelineMeta['type'] }) {
  return <span className={`v2-announcement-tag is-${type}`}>{timelineTypeLabels[type]}</span>
}

// 时间线公告的日期跟着类型标签走；历史账号的公告没有类型，只带发布日期。
function entryPublishedAt(entry: AnnouncementEntry): string | undefined {
  return entry.timeline?.publishedAt ?? entry.publishedAt
}

export function formatAnnouncementError(cause: unknown): AnnouncementError {
  // Chromium/Electron wraps rejected IPC calls with the channel name. That
  // implementation detail is useful in logs but confusing and noisy in the
  // product surface, so remove only the known wrapper and keep the payload.
  // userFacingErrorMessage strips the wrapper and any absolute path the payload
  // carried (R-S7); the RealmAccountError tag is local to this transport.
  const message = userFacingErrorMessage(cause).replace(/^(?:Error|RealmAccountError):\s*/i, '').trim()
  const responseTooLarge = message.includes('公告读取响应超过') && message.includes('安全上限')
  return responseTooLarge
    ? {
        responseTooLarge: true,
        message: '公告中的图片或视频过大，无法在此显示，请前往官网查看完整公告。',
      }
    : { responseTooLarge: false, message: message || '公告读取失败' }
}

/**
 * 读公告失败时上屏的那句。服务端原话、「HTTP 502」这类只进日志（主进程记 IPC 失败那一行带着原话），
 * 客户看到的统一是「暂时没读到」；公告太大、合集读不出来这两种另有去官网的路，照各自那句。
 */
export function formatAnnouncementLoadError(cause: unknown): AnnouncementError {
  const formatted = formatAnnouncementError(cause)
  if (formatted.responseTooLarge) return formatted
  if (cause instanceof AnnouncementCollectionError) return { ...formatted, collectionUnreadable: true }
  return { responseTooLarge: false, message: '公告加载失败，请稍后点击铃铛图标重试。' }
}

/** 这句报错指客户去官网时，旁边就得有「打开官网查看完整公告」；只说「暂时没读到」的不给。 */
export function announcementErrorOffersSite(error: AnnouncementError): boolean {
  return error.responseTooLarge || error.collectionUnreadable === true
}

// 已读没记上时只说这一句，原因不上屏。
const announcementReadFailedMessage = '已读状态保存失败，下次打开时可能再次提醒。'

interface PromoCardProps {
  title: string
  deadline: string | null
  /** 按充值优惠设置算出的档位；空 = 没配优惠，改显示正文前几行。 */
  tiers: PromoTier[]
  lines: string[]
  /** 同时进行的其他活动（比如邀请有礼），收进卡片底部一行。 */
  others: Array<{ id: string; title: string }>
  onTopUp?(amount?: number): void
  onDetail(): void
  onDismiss(): void
  onSnooze(): void
  onOpenOther(id: string | null): void
}

function formatPromoAmount(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}

/** 首页最上面的充值活动卡片：一档一格，点哪格去充值页并选好那档。收起只收卡片，公告还在公告列表里。 */
export function PromoCard({ title, deadline, tiers, lines, others, onTopUp, onDetail, onDismiss, onSnooze, onOpenOther }: PromoCardProps) {
  const bestPercent = tiers.length > 1 ? Math.max(...tiers.map((tier) => tier.percent)) : null
  const bestAmount = bestPercent === null ? null : tiers.find((tier) => tier.percent === bestPercent)?.amount
  return <section className="v2-promo-card" data-testid="announcement-promo-card" aria-label="充值活动">
    <span className="v2-promo-card-icon" aria-hidden="true"><Gift size={20} /></span>
    <div className="v2-promo-card-body">
      <p className="v2-promo-card-eyebrow">充值活动{deadline && <span data-testid="announcement-promo-deadline"> · {deadline}</span>}</p>
      <h2 className="v2-promo-card-title">{title}</h2>
      {tiers.length ? <>
        <p className="v2-promo-card-text">每笔充值单独计算，充值越多赠送越多，赠送额度与充值金额一并计入当前账号余额。{onTopUp && '选择档位即可前往支付。'}</p>
        <ul className="v2-promo-tiers" data-testid="announcement-promo-tiers" aria-label="充值档位">
          {tiers.map((tier) => {
            const best = tier.amount === bestAmount
            const content = <>
              {best && <span className="v2-promo-tier-badge">赠送最多</span>}
              <span className="v2-promo-tier-pay">充 {formatPromoAmount(tier.pay)}</span>
              <span className="v2-promo-tier-gift">送 {tier.percent}%</span>
              <span className="v2-promo-tier-get">到账 <strong>{formatPromoAmount(tier.amount)}</strong></span>
            </>
            return <li key={tier.amount} className={best ? 'is-best' : undefined}>
              {onTopUp
                ? <button type="button" className="v2-promo-tier" data-testid={`announcement-promo-tier-${tier.amount}`} onClick={() => onTopUp(tier.amount)}
                  aria-label={`充 ${formatPromoAmount(tier.pay)} 送 ${tier.percent}%，到账 ${formatPromoAmount(tier.amount)}，前往充值`}>{content}</button>
                : <div className="v2-promo-tier" data-testid={`announcement-promo-tier-${tier.amount}`}>{content}</div>}
            </li>
          })}
        </ul>
      </> : lines.length > 0 && <div className="v2-promo-card-text" data-testid="announcement-promo-lines">
        {lines.map((line, index) => <p key={index}>{line}</p>)}
      </div>}
      <div className="v2-promo-card-actions">
        {onTopUp && <Button size="sm" variant="primary" onClick={() => onTopUp()} testId="announcement-promo-topup">前往充值</Button>}
        <Button size="sm" onClick={onDetail} testId="announcement-promo-detail">活动详情</Button>
        <span className="v2-promo-card-spacer" />
        <Button size="sm" variant="ghost" onClick={onSnooze} testId="announcement-promo-snooze" title="今日不再显示，明日将再次显示">今天不再提醒</Button>
        <Button size="sm" variant="ghost" onClick={onDismiss} testId="announcement-promo-dismiss" title="不再提醒此活动，仍可在公告列表中查看">不再提醒此活动</Button>
      </div>
      {others.length > 0 && <div className="v2-promo-card-more" data-testid="announcement-promo-others">
        <Bell size={14} aria-hidden="true" />
        <span>还有 {others.length} 条活动：{others.map((other) => other.title).join('、')}</span>
        <Button size="xs" variant="ghost" onClick={() => onOpenOther(others.length === 1 ? others[0].id : null)} testId="announcement-promo-others-open">查看</Button>
      </div>}
    </div>
  </section>
}

interface PromoBarItem { id: string; name: string; deadline: string | null; onOpen(): void }

/** 活动还没截止时挂在顶栏下面的一行（所有页面），点过 × 只收起当天，活动一截止自己消失。 */
export function PromoBar({ items, onTopUp, onHide }: { items: PromoBarItem[]; onTopUp?(): void; onHide(): void }) {
  return <div className="v2-promo-bar" data-testid="announcement-promo-bar" role="region" aria-label="进行中的活动">
    <span className="v2-promo-bar-tag">活动</span>
    <span className="v2-promo-bar-items">
      {items.map((item) => <button type="button" key={item.id} className="v2-promo-bar-item" onClick={item.onOpen} data-testid={`announcement-promo-bar-item-${item.id}`}>
        {item.name}{item.deadline && <small>{item.deadline}</small>}
      </button>)}
    </span>
    {onTopUp && <Button size="xs" variant="primary" onClick={onTopUp} testId="announcement-promo-bar-topup">前往充值</Button>}
    <Button size="xs" variant="ghost" icon={X} aria-label="今日不再显示活动提醒" title="今日不再显示，明日将再次提醒" onClick={onHide} testId="announcement-promo-bar-close" />
  </div>
}

// v4：顶栏铃铛下方轻盈弹出的右上角消息 Popover 卡片（不锁死整屏背景、不铺全屏黑遮罩）：
// 列表态 360px、点击单条详情平滑展开至 500px（含原生内嵌排版 560px）；点外部、点右上角 × 或按 Esc 即关。
const popoverAnchor = '[data-testid="announcement-open"]'
function AnnouncementPopover({ open, detail, nativeDetail, onClose, children }: { open: boolean; detail: boolean; nativeDetail: boolean; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const latest = useRef(onClose)
  latest.current = onClose
  const [mounted, setMounted] = useState(open)
  if (open && !mounted) setMounted(true)
  const exiting = mounted && !open
  const frozen = useRef<ReactNode>(null)
  if (open) frozen.current = children
  else if (!mounted) frozen.current = null
  useLayoutEffect(() => {
    const element = ref.current
    if (!open || !element) return
    const panel: HTMLDivElement = element
    function place() {
      const anchor = document.querySelector(popoverAnchor)?.getBoundingClientRect()
      if (!anchor) return
      panel.style.top = `${Math.round(anchor.bottom + 8)}px`
      panel.style.right = `${Math.max(12, Math.round(window.innerWidth - anchor.right))}px`
    }
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || panel.contains(event.target)) return
      if (event.target instanceof Element && event.target.closest(popoverAnchor)) return
      latest.current()
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector(':modal')) return
      event.preventDefault()
      document.querySelector<HTMLElement>(popoverAnchor)?.focus()
      latest.current()
    }
    place()
    panel.setAttribute('popover', 'manual')
    if (!panel.matches(':popover-open')) panel.showPopover()
    panel.focus()
    window.addEventListener('resize', place)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('resize', place)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
      if (panel.matches(':popover-open')) panel.hidePopover()
    }
  }, [open])
  useLayoutEffect(() => {
    if (ref.current) ref.current.inert = exiting
  }, [exiting, mounted])
  useEffect(() => {
    if (open || !mounted) return
    const duration = popoverExitMs(130)
    if (duration <= 0) { setMounted(false); return }
    const timer = window.setTimeout(() => setMounted(false), duration)
    return () => window.clearTimeout(timer)
  }, [open, mounted])
  if (!mounted) return null
  const className = `v2-announcement-popover${detail ? ' is-detail' : ''}${nativeDetail ? ' is-native-detail' : ''}`
  return <div ref={ref} role={exiting ? undefined : 'dialog'} aria-label="公告" className={className} tabIndex={-1} data-testid={exiting ? undefined : 'announcement-popover'} data-exiting={exiting ? 'true' : undefined} aria-hidden={exiting ? 'true' : undefined}>{exiting ? frozen.current : children}</div>
}

export function AnnouncementCenter({ scope, read, refreshTick, markRemoteRead, syncLocalReads, open, onClose, onOpen, onUnread, openExternal, readImage, noticeUrl, notify, promoVisible = false, onTopUp, readTopupOffers, noticeSlot, noticeRoom = 2 }: Props) {
  const [announcement, setAnnouncement] = useState<Announcement | null>(null)
  const [error, setError] = useState<AnnouncementError | null>(null)
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [readErrors, setReadErrors] = useState<Record<string, string>>({})
  const [markingIds, setMarkingIds] = useState<string[]>([])
  const [blockedLink, setBlockedLink] = useState<BlockedLinkNotice | null>(null)
  const revision = useLatestRequest()
  // 正在标已读的那几条，每读一轮换一份：上一轮还没回来的，不挡这一轮再点同一条。
  const pendingReads = useRef(new Set<string>())
  const rows = useRef(new Map<string, HTMLButtonElement>())
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const returnToRow = useRef<string | null>(null)
  const [readId, setReadId] = useState(() => readLegacyAnnouncementId(scope))
  // 活动卡片上点「活动详情」：右上角 Popover 打开并读完列表后直接切入这一条。
  const pendingDetail = useRef<string | null>(null)
  const shown = open
  const announcementRef = useRef<Announcement | null>(null)
  announcementRef.current = announcement
  const fetchedScopeRef = useRef<string | null>(null)
  // 打开铃铛时走 SWR 静默刷新：已有本账号缓存就直接展示不清空不闪屏，仅首次无缓存时显示「正在读取」。
  const [shownBefore, setShownBefore] = useState(shown)
  if (shown !== shownBefore) {
    setShownBefore(shown)
    if (shown && announcement === null) setLoading(true)
  }
  useEffect(() => {
    setBlockedLink(null)
    if (!shown) {
      returnToRow.current = null
      return
    }
    if (!pendingDetail.current) setSelectedId(null)
    setAttempt((value) => value + 1)
    // 排公告正文的那份代码不在首屏包里（R9），框一打开就跟读公告并着读进来。
    void preloadMarkdown()
  }, [shown])
  // 公告里的链接多半不在可直接打开的名单里；被拦下时把地址复制给用户，
  // 其它失败仍走原来的错误提示。
  const openLink = useCallback(async (url: string) => {
    setBlockedLink(await openExternalOrCopy(url, openExternal))
  }, [openExternal])
  const lastSilentLoad = useRef(0)
  const silentLoad = useRef(false)
  // 「内容 → 公告」时间线和旧系统公告合进一个列表：时间线在前、按时间从新到旧，
  // 旧的在后，各自按条记已读。旧系统公告沿用原来的已读编号，接进来之前读过的仍算已读。
  const withTimeline = useCallback(async (value: Announcement, collection: LocalAnnouncementEntry[] | null, previouslyRead: boolean, isCurrent: () => boolean): Promise<Announcement> => {
    const system = collection ?? (value.text ? [{ id: await legacyAnnouncementReadId(value.id), title: '系统公告', text: value.text }] : [])
    const timeline = timelineEntries(value.bulletins ?? [])
    const known = [...new Set([...readLocalAnnouncementIds(scope), ...(previouslyRead ? system.map((entry) => entry.id) : [])])].slice(-200)
    if (!isCurrent()) return value
    let readIds = new Set(syncLocalReads ? await syncLocalReads(scope, known) : known)
    if (previouslyRead && collection && isCurrent()) rememberLocalAnnouncementIds(scope, collection.map((entry) => entry.id))
    if (timeline.length && !readTimelineMigrated(scope) && isCurrent()) {
      const readTitles = (collection ?? []).filter((entry) => readIds.has(entry.id)).map((entry) => entry.title)
      const migrated = timelineMigrationReadIds(timeline, readTitles, Date.now())
      if (migrated.length) {
        readIds = new Set([...readIds, ...(syncLocalReads ? await syncLocalReads(scope, migrated) : migrated)])
        rememberLocalAnnouncementIds(scope, migrated)
      }
      if (isCurrent()) rememberTimelineMigrated(scope)
    }
    const entries: Omit<AnnouncementEntry, 'read'>[] = [...timeline, ...system]
    return { ...value, localEntries: true, entries: entries.map((entry) => ({ ...entry, read: readIds.has(entry.id) })) }
  }, [scope, syncLocalReads])
  const loadNotice = useCallback(async (isCurrent: () => boolean, mode?: RelayNoticeReadMode): Promise<Announcement | null> => {
    const value = await read(mode)
    if (!isCurrent() || !value || value.entries) return value
    const collection = await parseAnnouncementCollectionBesideTimeline(value.text, Boolean(value.bulletins?.length))
    if (!isCurrent()) return value
    const previouslyRead = readLegacyAnnouncementId(scope) === value.id
    if (value.bulletins?.length) return withTimeline(value, collection, previouslyRead, isCurrent)
    if (!collection) {
      if (syncLocalReads) {
        const id = await legacyAnnouncementReadId(value.id)
        if (!isCurrent()) return value
        const ids = await syncLocalReads(scope, previouslyRead ? [id] : [])
        if (isCurrent()) setReadId(ids.includes(id) ? value.id : null)
      }
      return value
    }
    const migrated = [...new Set([...readLocalAnnouncementIds(scope), ...(previouslyRead ? collection.map((entry) => entry.id) : [])])].slice(-200)
    const readIds = new Set(syncLocalReads ? await syncLocalReads(scope, migrated) : migrated)
    if (previouslyRead && isCurrent()) rememberLocalAnnouncementIds(scope, collection.map((entry) => entry.id))
    return { ...value, localEntries: true, entries: collection.map((entry) => ({ ...entry, read: readIds.has(entry.id) })) }
  }, [scope, read, syncLocalReads, withTimeline])
  useEffect(() => {
    let current = true
    revision.invalidate()
    pendingReads.current = new Set()
    const sameScope = fetchedScopeRef.current === scope
    const keepCached = sameScope && announcementRef.current !== null
    if (!keepCached) {
      setAnnouncement(null)
      setLoading(true)
      setSelectedId(null)
      returnToRow.current = null
    }
    setError(null)
    setReadErrors({})
    setMarkingIds([])
    setReadId(readLegacyAnnouncementId(scope))
    lastSilentLoad.current = Date.now()
    void loadNotice(() => current).then((value) => {
      if (!current) return
      fetchedScopeRef.current = scope
      setAnnouncement((previous) => sameScope && sameAnnouncementSnapshot(previous, value) && previous?.text === value?.text ? previous : value)
    }).catch((cause) => {
      if (current) setError(formatAnnouncementLoadError(cause))
    }).finally(() => {
      if (current) setLoading(false)
    })
    return () => { current = false; revision.invalidate() }
  }, [scope, loadNotice, attempt])
  // 后台再读不打断用户：不清空、不转圈，读失败就保留眼前的内容，下一轮再试。
  // 公告窗口开着时不读，那里有「重新读取」，免得正在看的内容被换掉。
  const seenTick = useRef(refreshTick)
  const followsBalance = scope.startsWith('xm-account:')
  useEffect(() => {
    const previous = seenTick.current
    if (refreshTick === previous) return
    seenTick.current = refreshTick
    // The first balance read lands together with the initial announcement load.
    if (previous === null || previous === undefined || shown || silentLoad.current) return
    if (!followsBalance && Date.now() - lastSilentLoad.current < announcementPollIntervalMs) return
    lastSilentLoad.current = Date.now()
    silentLoad.current = true
    let active = true
    const sameRevision = revision.capture()
    const isCurrent = () => active && sameRevision()
    void loadNotice(isCurrent, 'cached').then((value) => {
      if (!isCurrent()) return
      setAnnouncement((previous) => sameAnnouncementSnapshot(previous, value) ? previous : value)
      setError(null)
    }).catch(() => {
      // The next balance refresh retries; a transient failure is not worth an alert.
    }).finally(() => { silentLoad.current = false })
    return () => { active = false }
  }, [refreshTick, shown, followsBalance, loadNotice])
  useLayoutEffect(() => {
    if (selectedId) detailHeading.current?.focus()
    else if (returnToRow.current) {
      rows.current.get(returnToRow.current)?.focus()
      returnToRow.current = null
    }
  }, [selectedId])
  const entries = announcement?.entries
  const selected = entries?.find((entry) => entry.id === selectedId)
  const selectedPublishedAt = selected && entryPublishedAt(selected)
  const [seenKeys, setSeenKeys] = useState(() => readSeenAnnouncementKeys(scope))
  const attentionKeys = useMemo(() => announcementAttentionKeys(announcement, readId), [announcement, readId])
  // 一条公告只提醒一次：打开过公告或关掉过横条，就不再占一整行、铃铛也不再亮红点，
  // 直到服务端出现新的一条。列表里每条的已读/未读照旧。
  const unseen = attentionKeys.some((key) => !seenKeys.includes(key))
  // 活动：只认账号服务时间线里带发布时间、标题有「充值」或「邀请」、还没结束的那几条。
  // 大卡片和每日提醒只跟充值活动走；顶部活动条两种都列。
  // 时间跟着余额刷新重新算（这里每次重绘都取当前时间），过了截止时间卡片、活动条和红点自己消失。
  const now = Date.now()
  const today = localDayKey(now)
  const allPromos = useMemo(() => activePromos(entries, now), [entries, today, refreshTick])
  const promos = useMemo(() => allPromos.filter((item) => item.kind === 'recharge'), [allPromos])
  const [acknowledgedPromos, setAcknowledgedPromos] = useState(() => readAcknowledgedPromos(scope))
  const [snoozedPromos, setSnoozedPromos] = useState(() => readSnoozedPromos(scope))
  const activeBarPromos = useMemo(() => remindablePromos(allPromos, acknowledgedPromos, snoozedPromos, today), [allPromos, acknowledgedPromos, snoozedPromos, today])
  const promo = visiblePromo(promos, acknowledgedPromos, snoozedPromos, today)
  const promoCardShown = Boolean(promoVisible && promo && !shown)
  const [barHiddenDay, setBarHiddenDay] = useState(() => readPromoBarHiddenDay(scope))
  // 首页大卡片已经在说活动时不再挂活动条；点过「不再提醒此活动」或「今天不再提醒」的活动同步从活动条移除，
  // 全部静默或今天关闭后活动条与红点一并消除，仍可在公告列表查看。
  // 断网条和公告条、活动条共用顶栏下面那一个位置：断网时只挂断网条，这两条先藏起来，联网后自己回来。
  const { offline } = useOnlineStatus()
  const promoBarShown = !offline && !shown && activeBarPromos.length > 0 && barHiddenDay !== today && !promoCardShown
  const bellUnread = announcementBellUnread(unseen)
  useEffect(() => { onUnread(bellUnread) }, [bellUnread, onUnread])
  const [topupOffers, setTopupOffers] = useState<TopupOffers | null>(null)
  const topupOffersLoadedAt = useRef(0)
  const hasRechargePromo = promos.length > 0
  useEffect(() => {
    if (!readTopupOffers || !hasRechargePromo || Date.now() - topupOffersLoadedAt.current < topupOffersReuseMs) return
    topupOffersLoadedAt.current = Date.now()
    readTopupOffers().then((value) => setTopupOffers({ amountOptions: value.amountOptions, discounts: value.discounts }))
      // 读不到就先按正文显示，下次余额刷新再试。
      .catch(() => { topupOffersLoadedAt.current = 0 })
  }, [readTopupOffers, hasRechargePromo, refreshTick])
  const promoTiers = useMemo(() => buildPromoTiers(topupOffers?.amountOptions, topupOffers?.discounts), [topupOffers])
  const acknowledge = useCallback(() => {
    if (attentionKeys.length) setSeenKeys(rememberSeenAnnouncementKeys(scope, attentionKeys))
  }, [attentionKeys, scope])
  useEffect(() => { if (shown && unseen) acknowledge() }, [shown, unseen, acknowledge])
  // 窗口在后台或缩到托盘时，横条没人看得见，再补一条系统通知；同一条公告只弹一次。
  useEffect(() => {
    if (!notify || !unseen || (document.visibilityState === 'visible' && document.hasFocus())) return
    const notified = readNotifiedAnnouncementKeys(scope)
    // 充值活动由下面单独提醒，这里不重复弹一条「有新公告」。
    const promoKeys = promos.map((item) => `entry:${item.id}`)
    const fresh = attentionKeys.filter((key) => !seenKeys.includes(key) && !notified.includes(key) && !promoKeys.includes(key))
    if (!fresh.length) return
    rememberNotifiedAnnouncementKeys(scope, fresh)
    notify(announcementNotificationKey(fresh))
  }, [notify, unseen, attentionKeys, seenKeys, scope, promos])
  // 新活动到了弹一次「有新的充值活动」；之后活动没结束，每天第一次读到时再提一次，
  // 窗口在前台就只靠首页卡片，不另弹通知。不另开定时器：跟着余额刷新那次读取走。
  useEffect(() => {
    if (!promos.length) return
    const reminder = nextPromoReminder({
      promos, acknowledged: acknowledgedPromos, snoozed: snoozedPromos, reminded: readRemindedPromos(scope),
      readIds: (entries ?? []).filter((entry) => entry.read).map((entry) => entry.id), today,
      foreground: document.visibilityState === 'visible' && document.hasFocus(),
    })
    if (!reminder) return
    rememberRemindedPromo(scope, reminder.promo.id, today)
    if (!reminder.notify || !notify) return
    const key = announcementNotificationKey([reminder.promo.id])
    notify(reminder.kind === 'arrival' ? `promo:${key}` : `promo-daily:${key}:${today}`)
  }, [promos, acknowledgedPromos, snoozedPromos, entries, today, scope, notify])
  const acknowledgePromoEntry = useCallback((id: string) => {
    setSeenKeys(rememberSeenAnnouncementKeys(scope, [`entry:${id}`]))
  }, [scope])
  function dismissPromo(id: string) {
    setAcknowledgedPromos(rememberAcknowledgedPromo(scope, id))
    acknowledgePromoEntry(id)
  }
  function snoozePromo(id: string) {
    setSnoozedPromos(rememberSnoozedPromo(scope, id, today))
    acknowledgePromoEntry(id)
  }
  function openPromoDetail(id: string) {
    pendingDetail.current = id
    onOpen()
  }
  function hidePromoBar() {
    setBarHiddenDay(rememberPromoBarHiddenDay(scope, today))
    if (activeBarPromos.length) setSeenKeys(rememberSeenAnnouncementKeys(scope, activeBarPromos.map((item) => `entry:${item.id}`)))
  }
  function openPromoFromBar(id: string, kind: string | undefined) {
    if (kind === 'recharge' && onTopUp) {
      acknowledgePromoEntry(id)
      onTopUp()
      return
    }
    openPromoDetail(id)
  }
  useEffect(() => {
    const id = pendingDetail.current
    if (!shown || loading || !id) return
    pendingDetail.current = null
    const entry = entries?.find((item) => item.id === id)
    if (entry) openEntry(entry)
  }, [shown, loading, entries])

  async function markEntryRead(entry: NonNullable<Announcement['entries']>[number]) {
    if (!announcement || entry.read) return
    const capturedRevision = revision.capture()
    const pending = pendingReads.current
    if (pending.has(entry.id)) return
    pending.add(entry.id)
    setMarkingIds((current) => [...current, entry.id])
    setReadErrors((current) => ({ ...current, [entry.id]: '' }))
    try {
      if (announcement.localEntries) {
        if (syncLocalReads) {
          await syncLocalReads(scope, [entry.id])
          // Keep a best-effort cache for older builds; only the host's durable write confirms success.
          markLocalAnnouncementRead(scope, entry.id)
        } else if (!markLocalAnnouncementRead(scope, entry.id)) throw new Error('已读状态保存失败，下次打开时可能再次提醒。')
      } else {
        if (!markRemoteRead) throw new Error('公告已读状态暂时无法保存，请稍后重试。')
        await markRemoteRead(announcement.id, entry.id)
      }
      if (!capturedRevision()) return
      setAnnouncement((current) => current?.id === announcement.id ? {
        ...current, entries: current.entries?.map((item) => item.id === entry.id ? { ...item, read: true } : item),
      } : current)
    } catch {
      if (capturedRevision()) setReadErrors((current) => ({ ...current, [entry.id]: announcementReadFailedMessage }))
    } finally {
      pending.delete(entry.id)
      if (capturedRevision()) setMarkingIds((current) => current.filter((id) => id !== entry.id))
    }
  }
  function openEntry(entry: NonNullable<Announcement['entries']>[number]) {
    setSelectedId(entry.id)
    setBlockedLink(null)
    void markEntryRead(entry)
  }
  function closePopover() {
    setSelectedId(null)
    setBlockedLink(null)
    document.querySelector<HTMLElement>(popoverAnchor)?.focus()
    onClose()
  }
  async function markAllRead() {
    for (const entry of entries ?? []) if (!entry.read) await markEntryRead(entry)
  }
  function backToList() {
    returnToRow.current = selectedId
    setSelectedId(null)
    setBlockedLink(null)
  }
  async function markLegacyRead(closeAfter = false) {
    if (!announcement || entries) return
    const capturedRevision = revision.capture()
    try {
      if (syncLocalReads) {
        const id = await legacyAnnouncementReadId(announcement.id)
        if (!capturedRevision()) return
        await syncLocalReads(scope, [id])
        writeLocalPreference(`xingmang-v2-notice:${scope}`, announcement.id)
      } else if (!writeLocalPreference(`xingmang-v2-notice:${scope}`, announcement.id)) {
        throw new Error('已读状态保存失败，下次打开时可能再次提醒。')
      }
    } catch (cause) {
      if (capturedRevision()) setError(formatAnnouncementError(cause))
      return
    }
    if (!capturedRevision()) return
    setReadId(announcement.id)
    setError(null)
    if (closeAfter) closePopover()
  }
  const openNoticeSite = () => {
    if (!noticeUrl) return
    void openLink(noticeUrl).catch((cause) => setError(formatAnnouncementError(cause)))
  }
  // 首页卡片或活动条已经在说的活动，细横条不再重复说一遍。
  const coveredPromoIds = promoCardShown ? allPromos.map((item) => item.id) : promoBarShown ? activeBarPromos.map((item) => item.id) : []
  const bannerShown = !offline && unseen && !shown && announcement && attentionKeys.some((key) => !seenKeys.includes(key) && !coveredPromoIds.some((id) => key === `entry:${id}`))
  const unreadEntries = entries?.filter((entry) => !entry.read && !coveredPromoIds.includes(entry.id))
  const promoOthers = promoCardShown && promo ? activeBarPromos.filter((item) => item.id !== promo.id).map((item) => ({ id: item.id, title: stripSiteAddresses(item.title) || '活动' })) : []
  const soonestExplicitEnd = Math.min(...activeBarPromos.filter((item) => item.endsExplicitly).map((item) => item.endsAt))
  const promoBarItems = promoBarShown ? activeBarPromos.map((item) => ({
    id: item.id,
    name: promoShortName(item.title) || '活动',
    deadline: formatPromoShortDeadline(item, now, item.endsAt === soonestExplicitEnd),
    onOpen: () => openPromoFromBar(item.id, item.kind),
  })) : []
  const preview = (unreadEntries?.find((entry) => !seenKeys.includes(`entry:${entry.id}`)) ?? unreadEntries?.[0])?.title ?? announcement?.text ?? ''
  // 活动（条或卡片）在前、公告条在后，按首页提示区剩下的位置往里放；放不下的等前面的收起再出来。
  const strips = [
    promoBarShown && <PromoBar key="promo-bar" items={promoBarItems} onHide={hidePromoBar}
      onTopUp={onTopUp && promos.length ? () => { promos.forEach((item) => acknowledgePromoEntry(item.id)); onTopUp() } : undefined} />,
    promoCardShown && promo && <PromoCard key="promo-card" title={stripSiteAddresses(promo.title) || '充值活动'} deadline={formatPromoDeadline(promo, now)}
      tiers={promoTiers} lines={promoTiers.length ? [] : promoPreviewLines(promo.text)} others={promoOthers}
      onTopUp={onTopUp ? (amount) => { acknowledgePromoEntry(promo.id); onTopUp(amount) } : undefined} onDetail={() => openPromoDetail(promo.id)}
      onDismiss={() => dismissPromo(promo.id)} onSnooze={() => snoozePromo(promo.id)}
      onOpenOther={(id) => id ? openPromoDetail(id) : onOpen()} />,
    bannerShown && <div key="banner" className="v2-announcement-banner" data-testid="announcement-banner">
      <Bell size={15} /><strong>公告</strong><span>{announcementTextPreview(preview) || '有一条新公告'}</span>
      <Button size="xs" variant="ghost" onClick={onOpen}>查看</Button>
      <Button size="xs" variant="ghost" icon={X} aria-label="关闭公告提示" title="关闭，有新公告时再提醒" onClick={acknowledge} testId="announcement-banner-close" />
    </div>,
  ].filter(Boolean).slice(0, noticeSlot === undefined ? undefined : Math.max(0, noticeRoom))
  const stripArea = <>{strips}</>
  const unreadCount = entries ? entries.filter((entry) => !entry.read).length : 0
  const legacySingle = Boolean(announcement && !entries)
  const showingDetail = Boolean(selected || legacySingle)
  const showingNativeDetail = Boolean(
    (selected && /\bdata-(?:xm-native|newapi-notice)\s*=/i.test(selected.text))
    || (legacySingle && announcement && /\bdata-(?:xm-native|newapi-notice)\s*=/i.test(announcement.text)),
  )
  return <>
    {noticeSlot === undefined ? stripArea : noticeSlot ? createPortal(stripArea, noticeSlot) : null}
    <AnnouncementPopover open={open} detail={showingDetail} nativeDetail={showingNativeDetail} onClose={closePopover}>
      <header className="v2-announcement-pop-head">
        {selected ? (
          <Button size="xs" variant="ghost" icon={ArrowLeft} onClick={backToList}>返回列表</Button>
        ) : (
          <span className="v2-announcement-pop-title">
            <b>公告</b>
            {unreadCount > 0 && <span className="v2-announcement-pop-count" aria-hidden="true">{unreadCount} 条未读</span>}
          </span>
        )}
        <span className="v2-announcement-pop-head-actions">
          {!selected && unreadCount > 0 && (
            <button type="button" className="v2-announcement-mark-all" onClick={() => void markAllRead()} data-testid="announcement-mark-all-read">全部已读</button>
          )}
          <button type="button" className="xm-icon-btn v2-announcement-pop-close" aria-label="关闭" onClick={closePopover}>
            <X size={14} aria-hidden="true" />
          </button>
        </span>
      </header>
      <div className="v2-announcement-pop-body">
        {error && <div className="v2-announcement-error" role="alert"><p>{error.message}</p><div className="v2-announcement-error-actions">
          {!(error.responseTooLarge && noticeUrl) && <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>刷新</Button>}
          {announcementErrorOffersSite(error) && noticeUrl && <Button size="sm" icon={ExternalLink} onClick={openNoticeSite} testId="announcement-open-site">打开官网查看完整公告</Button>}
        </div></div>}
        {blockedLink && <BlockedLinkHint notice={blockedLink} testId="announcement-blocked-link" />}
        {!selected && entries?.map((entry) => readErrors[entry.id] && <p key={entry.id} className="v2-announcement-error" role="alert">{readErrors[entry.id]}</p>)}
        {loading && !announcement ? (
          <p role="status" className="v2-announcement-pop-note">正在读取公告</p>
        ) : announcement ? entries ? selected ? (
          <article className="v2-announcement-entry" data-testid="announcement-detail" key={selected.id}>
            <h2 tabIndex={-1} ref={detailHeading}>{selected.title}</h2>
            {selectedPublishedAt && <p className="v2-announcement-meta" data-testid="announcement-detail-meta">
              {selected.timeline && <TimelineTag type={selected.timeline.type} />}
              <time dateTime={selectedPublishedAt}>{formatTimelineDate(selectedPublishedAt, Date.now())}</time>
            </p>}
            {markingIds.includes(selected.id) && <p className="v2-announcement-read-status" role="status">正在保存已读状态…</p>}
            {readErrors[selected.id] && <div className="v2-announcement-error" role="alert">
              <p>{readErrors[selected.id]}</p>
              <Button size="sm" onClick={() => void markEntryRead(selected)}>重试保存已读</Button>
            </div>}
            <AnnouncementContent text={selected.timeline ? withMarkdownLineBreaks(selected.text) : selected.text} noticeUrl={noticeUrl} readImage={readImage} openExternal={openLink} onError={(cause) => setError(formatAnnouncementError(cause))} onClose={closePopover} />
            {selected.timeline?.extra && <div className="v2-announcement-extra" data-testid="announcement-detail-extra">
              <AnnouncementContent text={withMarkdownLineBreaks(selected.timeline.extra)} noticeUrl={noticeUrl} readImage={readImage} openExternal={openLink} onError={(cause) => setError(formatAnnouncementError(cause))} onClose={closePopover} />
            </div>}
          </article>
        ) : entries.length ? (
          <ul className="v2-announcement-list" data-testid="announcement-list" aria-label="公告列表">
            {entries.map((entry) => { const publishedAt = entryPublishedAt(entry); const preview = announcementTextPreview(entry.text); return <li key={entry.id}>
              <button
                type="button"
                className={`v2-announcement-row${entry.read ? '' : ' is-unread'}`}
                data-testid={`announcement-item-${entry.id}`}
                ref={(element) => { if (element) rows.current.set(entry.id, element); else rows.current.delete(entry.id) }}
                onClick={() => openEntry(entry)}
                title={entry.title}
              >
                <span className="v2-announcement-row-head">
                  {entry.timeline && <TimelineTag type={entry.timeline.type} />}
                  <span className="v2-announcement-title">{entry.title}</span>
                  {publishedAt && <time className="v2-announcement-date" dateTime={publishedAt}>{formatTimelineListDate(publishedAt)}</time>}
                  <span className="v2-announcement-read-state xm-visually-hidden">{entry.read ? '已读' : '未读'}</span>
                  <ChevronRight className="v2-announcement-chevron" size={14} aria-hidden="true" />
                </span>
                {/* 第一句只给眼睛看：读屏点进去就是全文，列表里每条只念标题、日期和已读未读。 */}
                {preview && preview !== entry.title && <span className="v2-announcement-preview" aria-hidden="true">{preview}</span>}
              </button>
            </li> })}
          </ul>
        ) : !error && <p className="v2-announcement-pop-note">暂无公告</p> : (
          <div className="v2-announcement-legacy-body">
            <AnnouncementContent text={announcement.text} noticeUrl={noticeUrl} readImage={readImage} openExternal={openLink} onError={(cause) => setError(formatAnnouncementError(cause))} onClose={closePopover} />
          </div>
        ) : !error && <p className="v2-announcement-pop-note">暂无公告</p>}
      </div>
      {!selected && (!error || legacySingle) && (
        <footer className="v2-announcement-pop-foot">
          {!error && (
            <Button size="xs" variant="ghost" icon={RefreshCw} onClick={() => setAttempt((value) => value + 1)}>刷新</Button>
          )}
          {legacySingle && (
            <Button size="xs" variant="primary" onClick={() => void markLegacyRead(true)}>标为已读</Button>
          )}
        </footer>
      )}
    </AnnouncementPopover>
  </>
}
