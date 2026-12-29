// 「检查」页的文字、路径和网址在这里处理。导出的 JSON 和诊断包共用更严格的脱敏规则（I13），
// 包括遮住邮箱和客户自己起的文件名，不能改动页面还要用的原报告。
//
// 这里只 import diagnostics.ts 的类型：值要是也从那边拿，两个文件就互相 require 了。
import os from 'node:os'
import path from 'node:path'
import { providerIds } from './catalog'
import type { inspectProviderConfig } from './config-files'
import { readReportIdentityNames } from './diagnostic-bundle/identity'
import { defaultProviderConfigRoots, type ProviderConfigRoots } from './codex-home'
import { createBundleRedactor, redactReportFields, ReportPrivacyError, type BundleRedactor } from './diagnostic-bundle/redactor'
import type { DiagnosticRedactionOptions, DiagnosticsReport } from './diagnostics'
import { installedPackageSite } from './installed-package-site'
import { redactSecretPatterns } from './redaction-patterns'
import { pathRootSpellings } from './startup-log'

// A crash can precede the diagnostics service. The host supplies the usual
// bounded reader, so this module never imports the config or bootstrap graph.
// Unlike a manual export, an automatic report must stop on any read failure.
export function readCrashReportRedaction(
  inspect: typeof inspectProviderConfig,
  roots = defaultProviderConfigRoots(),
  known: readonly string[] = [],
) {
  const values = providerIds.map((provider) => inspect(provider, roots, undefined, { requireCompleteRead: true }).apiKey).filter(Boolean)
  return { userHome: roots.userHome, codexHome: roots.codexHome, secrets: [...known, ...values] }
}

function pathApiFor(value: string, ...roots: string[]): typeof path.win32 | typeof path.posix {
  return /^[A-Za-z]:[\\/]/.test(value)
    || value.startsWith('\\\\')
    || roots.some((root) => /^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\'))
    ? path.win32
    : path.posix
}

function resolvePathLike(value: string): string {
  return pathApiFor(value, value).resolve(value)
}

function isAbsolutePathLike(value: string, roots: ProviderConfigRoots): boolean {
  return pathApiFor(value, roots.userHome, roots.codexHome).isAbsolute(value)
}

export function pathForDisplay(filePath: string | null, roots: ProviderConfigRoots): string | null {
  if (!filePath) return null
  const pathApi = pathApiFor(filePath, roots.userHome, roots.codexHome)
  const resolved = pathApi.resolve(filePath)
  const rootLabels = [
    { root: pathApi.resolve(roots.codexHome), label: '[CODEX_HOME]' },
    { root: pathApi.resolve(roots.userHome), label: '~' },
  ].sort((left, right) => right.root.length - left.root.length)
  for (const { root, label } of rootLabels) {
    const relative = pathApi.relative(root, resolved)
    if (relative === '') return label
    if (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative)) {
      return `${label}/${relative.split(pathApi.sep).join('/')}`
    }
  }
  const basename = pathApi.basename(resolved)
  return basename && basename !== pathApi.parse(resolved).root
    ? `[ABSOLUTE_PATH]/${basename}`
    : '[ABSOLUTE_PATH]'
}

export function pathOrIdentifierForDisplay(value: string | null, roots: ProviderConfigRoots): string | null {
  if (!value) return null
  return isAbsolutePathLike(value, roots) || value.includes('/') || value.includes('\\')
    ? pathForDisplay(value, roots)
    : value
}

interface RootReplacement {
  candidate: string
  label: string
  caseInsensitive: boolean
}

function rootReplacements(roots: { userHome?: string, codexHome?: string }): RootReplacement[] {
  const replacements = new Map<string, RootReplacement>()
  for (const [root, label] of [
    [roots.codexHome?.trim(), '[CODEX_HOME]'],
    [roots.userHome?.trim(), '~'],
  ] as const) {
    if (!root) continue
    const caseInsensitive = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\')
    for (const candidate of pathRootSpellings(root, resolvePathLike(root))) {
      if (replacements.has(candidate)) continue
      replacements.set(candidate, { candidate, label, caseInsensitive })
    }
  }
  return [...replacements.values()].sort((left, right) => right.candidate.length - left.candidate.length)
}

function redactRootPaths(value: string, roots: { userHome?: string, codexHome?: string }): string {
  let result = value
  for (const replacement of rootReplacements(roots)) {
    const flags = replacement.caseInsensitive ? 'gi' : 'g'
    const pattern = new RegExp(
      `(^|[^A-Za-z0-9\\\\/._-])${escapeRegExp(replacement.candidate)}(?=$|[\\\\/]|[^A-Za-z0-9\\\\/._-])`,
      flags,
    )
    result = result.replace(
      pattern,
      (_match, prefix: string) => `${prefix}${replacement.label}`,
    )
  }
  return result
}

export function safeUrlForDisplay(value: string): string {
  if (!value) return ''
  try {
    const parsed = new URL(value)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/$/, parsed.pathname === '/' ? '/' : '')
  } catch {
    return '[invalid URL]'
  }
}

function redactUrls(value: string): string {
  return value.replace(/\b(?:https?|socks4|socks5):\/\/[^\s"'<>]+/gi, (match) => {
    const suffix = match.match(/[),.;]+$/)?.[0] ?? ''
    const rawUrl = suffix ? match.slice(0, -suffix.length) : match
    try {
      const parsed = new URL(rawUrl)
      if (parsed.username) parsed.username = '[REDACTED]'
      if (parsed.password) parsed.password = '[REDACTED]'
      if (parsed.search) parsed.search = '?[REDACTED]'
      parsed.hash = ''
      return `${parsed.toString()}${suffix}`
    } catch {
      return `[REDACTED_URL]${suffix}`
    }
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function redactDiagnosticText(
  value: string,
  options: DiagnosticRedactionOptions = {},
): string {
  let result = value
  const secrets = [...new Set((options.sensitiveValues ?? []).filter((entry) => entry.length >= 3))]
    .sort((left, right) => right.length - left.length)
  for (const secret of secrets) result = result.split(secret).join('[REDACTED]')

  result = redactUrls(redactSecretPatterns(result))

  return redactRootPaths(result, {
    userHome: options.userHome ?? options.homeDirectory,
    codexHome: options.codexHome,
  })
}

/** Both report formats have the same schema. Only these keys are fixed.
 * A probe's own detail keys and values remain untrusted. */
export function redactDiagnosticsReport(report: DiagnosticsReport, redactor: BundleRedactor) {
  const { pass, warn, fail, error } = report.counts
  const header = redactReportFields(redactor, { version: report.version, generatedAt: report.generatedAt, durationMs: report.durationMs })
  const counts = { pass, warn, fail, error }
  const fields = [...Object.values(header), ...Object.values(counts)]
  const items = report.items.map(({ code, title, state, summary, details, durationMs }) => {
    const row = redactReportFields(redactor, { code, title, summary, durationMs, ...(details ? { details } : {}) })
    if (!['pass', 'warn', 'fail', 'error'].includes(state)) throw new ReportPrivacyError()
    fields.push(...Object.values(row))
    return { ...row, state }
  })
  return { data: { ...header, counts, items }, fields }
}

export function createDiagnosticsExport(
  report: DiagnosticsReport,
  options: DiagnosticRedactionOptions = {},
): string {
  const userHome = resolvePathLike(options.userHome ?? options.homeDirectory ?? os.homedir())
  const codexHome = resolvePathLike(
    options.codexHome ?? defaultProviderConfigRoots(userHome).codexHome,
  )
  const redactor = createBundleRedactor({
    userHome,
    codexHome,
    identityNames: readReportIdentityNames(),
    packageSite: installedPackageSite,
    secrets: options.sensitiveValues ?? [],
    classic: true,
  })
  // JSON escaping can split a known secret. Redact the original keys and values,
  // then check the exact bytes about to leave the app without rewriting the JSON.
  const { data, fields } = redactDiagnosticsReport(report, redactor)
  const payload = {
    product: '星芒AI管理工具',
    exportedAt: new Date().toISOString(),
    diagnostics: data,
  }
  const output = `${JSON.stringify(payload, null, 2)}\n`
  if (!redactor.isClean(output, fields)) throw new ReportPrivacyError()
  return output
}
