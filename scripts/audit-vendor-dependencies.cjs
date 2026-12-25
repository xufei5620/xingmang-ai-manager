const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const {
  validateDevelopmentAuditReport,
  validatePackageLockSources,
} = require('./audit-development-dependencies.cjs')

const PINNED_VENDOR_PNPM = '12.18.0'
const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024
const auditSeverityNames = ['info', 'low', 'moderate', 'high', 'critical']
const severityRank = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 }

const VENDOR_TARGETS = Object.freeze([
  { name: 'vendor/infinite-canvas', relDir: path.join('vendor', 'infinite-canvas'), manager: 'pnpm' },
  { name: 'vendor/orca', relDir: path.join('vendor', 'orca'), manager: 'pnpm' },
  { name: 'vendor/codexhost', relDir: path.join('vendor', 'codexhost'), manager: 'npm' },
])

// 这里放宽的是安全校验：每加一条、每延一次期，都要 yoyo 亲手打字同意，并写明到期日。
// 表空着的时候，pnpm audit 报出任何严重级别（含低危/提示）都会让审计变红。
const temporaryVendorAdvisoryExceptions = []

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right))
}

function unquoteYamlKey(raw) {
  const trimmed = raw.trim()
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function splitYamlDocuments(text) {
  const lines = text.split(/\r?\n/)
  const docs = []
  let current = []
  let seenContent = false
  for (const line of lines) {
    if (/^---\s*(?:#.*)?$/.test(line)) {
      if (seenContent) {
        docs.push(current)
        current = []
        seenContent = false
      }
      continue
    }
    if (/^\.\.\.\s*(?:#.*)?$/.test(line)) {
      if (seenContent) {
        docs.push(current)
        current = []
        seenContent = false
      }
      continue
    }
    if (line.trim() && !/^\s*#/.test(line)) seenContent = true
    current.push(line)
  }
  if (seenContent || current.some((line) => line.trim())) docs.push(current)
  return docs
}

function validateNpmTarballUrl(rawUrl, location, label) {
  let resolved
  try {
    resolved = new URL(rawUrl)
  } catch {
    throw new Error(`${label} 依赖地址无效：${location}`)
  }
  if (
    resolved.protocol !== 'https:'
    || resolved.hostname !== 'registry.npmjs.org'
    || resolved.port
    || resolved.username
    || resolved.password
    || resolved.search
    || resolved.hash
  ) {
    throw new Error(`${label} 依赖未固定到 npm 官方 HTTPS 源：${location}`)
  }
}

function isRemoteOrGitPackageKey(pkgKey) {
  return /@(?:https?:\/\/|git\+|git:\/\/|github:|gitlab:|bitbucket:|ssh:|file:)/i.test(pkgKey)
}

function parseResolutionBlock(blockLines) {
  const info = { integrity: '', tarball: '', type: '' }
  let inResolution = false
  let resolutionIndent = -1

  for (const line of blockLines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length

    if (!inResolution) {
      const inlineMatch = /^resolution:\s*\{(.*)\}\s*(?:#.*)?$/.exec(trimmed)
      if (inlineMatch) {
        const inner = inlineMatch[1]
        const typeMatch = /(?:^|,)\s*type:\s*([^,}\s]+)/.exec(inner)
        const integrityMatch = /(?:^|,)\s*integrity:\s*(['"]?)([^,'"\s}]+)\1/.exec(inner)
        const tarballMatch = /(?:^|,)\s*tarball:\s*(['"]?)([^,'"\s}]+)\1/.exec(inner)
        if (typeMatch) info.type = unquoteYamlKey(typeMatch[1])
        if (integrityMatch) info.integrity = unquoteYamlKey(integrityMatch[2])
        if (tarballMatch) info.tarball = unquoteYamlKey(tarballMatch[2])
        break
      }
      if (/^resolution:\s*(?:#.*)?$/.test(trimmed)) {
        inResolution = true
        resolutionIndent = indent
      }
      continue
    }

    if (indent <= resolutionIndent) break
    const kv = /^([A-Za-z0-9_-]+):\s*(.+?)\s*(?:#.*)?$/.exec(trimmed)
    if (!kv) continue
    const field = kv[1]
    const value = unquoteYamlKey(kv[2])
    if (field === 'type') info.type = value
    else if (field === 'integrity') info.integrity = value
    else if (field === 'tarball') info.tarball = value
  }
  return info
}

function validatePnpmPackageEntry(pkgKey, blockLines, label) {
  const res = parseResolutionBlock(blockLines)
  if (res.type === 'directory') {
    if (/@(?:https?:\/\/|git\+|git:\/\/)/i.test(pkgKey)) {
      throw new Error(`${label} 目录依赖包含非法远端协议：${pkgKey}`)
    }
    return 'directory'
  }
  if (res.type) {
    throw new Error(`${label} 依赖使用非 npm 官方源 (${res.type})：${pkgKey}`)
  }
  if (isRemoteOrGitPackageKey(pkgKey)) {
    throw new Error(`${label} 依赖未固定到 npm 官方版本：${pkgKey}`)
  }
  if (res.tarball) {
    validateNpmTarballUrl(res.tarball, pkgKey, label)
  }
  const match = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(res.integrity)
  if (!match || Buffer.from(match[1], 'base64').length !== 64) {
    throw new Error(`${label} 依赖缺少有效 SHA-512：${pkgKey}`)
  }
  return 'registry'
}

function validatePnpmLockSources(lockText, label = 'pnpm-lock.yaml') {
  if (typeof lockText !== 'string' || !lockText.trim()) {
    throw new Error(`${label} 内容为空`)
  }
  const docs = splitYamlDocuments(lockText)
  if (docs.length === 0) {
    throw new Error(`${label} 不是有效的 pnpm-lock.yaml 文档`)
  }

  let hasLockVersion9 = false
  let verifiedPackages = 0

  for (const docLines of docs) {
    if (docLines.some((line) => /^lockfileVersion:\s*['"]?9\.0['"]?\s*(?:#.*)?$/.test(line))) {
      hasLockVersion9 = true
    }
    const pkgHeaderIndex = docLines.findIndex((line) => /^packages:\s*(?:#.*)?$/.test(line))
    if (pkgHeaderIndex === -1) continue

    let currentKey = null
    let currentLines = []
    const flushEntry = () => {
      if (!currentKey) return
      const kind = validatePnpmPackageEntry(currentKey, currentLines, label)
      if (kind === 'registry') verifiedPackages += 1
      currentKey = null
      currentLines = []
    }

    for (let index = pkgHeaderIndex + 1; index < docLines.length; index += 1) {
      const line = docLines[index]
      if (!line.trim() || /^\s*#/.test(line)) continue
      if (/^\S/.test(line)) break
      const pkgLine = /^ {2}([^ ].*):\s*(?:\{\s*\}\s*)?(?:#.*)?$/.exec(line)
      if (pkgLine) {
        flushEntry()
        currentKey = unquoteYamlKey(pkgLine[1])
        continue
      }
      if (currentKey) currentLines.push(line)
    }
    flushEntry()
  }

  if (!hasLockVersion9) {
    throw new Error(`${label} 不是受支持的 pnpm lockfileVersion 9.0 结构`)
  }
  if (verifiedPackages === 0) {
    throw new Error(`${label} 没有可验证的依赖包`)
  }
  return verifiedPackages
}

function readAndValidateVendorPnpmLock(workspaceDir, label) {
  const lockPath = path.join(workspaceDir, 'pnpm-lock.yaml')
  if (!fs.existsSync(lockPath)) {
    throw new Error(`${label} 缺少 pnpm-lock.yaml`)
  }
  const stat = fs.statSync(lockPath)
  if (!stat.isFile() || stat.size > MAX_LOCKFILE_BYTES) {
    throw new Error(`${label} 的 pnpm-lock.yaml 不是普通文件或超过 16 MiB 安全上限`)
  }
  return validatePnpmLockSources(fs.readFileSync(lockPath, 'utf8'), label)
}

function validateNpmLockSources(lockText, label = 'package-lock.json') {
  if (typeof lockText !== 'string' || !lockText.trim()) {
    throw new Error(`${label} 的 package-lock.json 内容为空`)
  }
  let lockfile
  try {
    lockfile = JSON.parse(lockText)
  } catch {
    throw new Error(`${label} 的 package-lock.json 不是有效的 JSON`)
  }
  try {
    return validatePackageLockSources(lockfile)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(message.startsWith(label) ? message : `${label} ${message}`)
  }
}

function readAndValidateVendorNpmLock(workspaceDir, label) {
  const lockPath = path.join(workspaceDir, 'package-lock.json')
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false })
  if (!stat) {
    throw new Error(`${label} 缺少 package-lock.json`)
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_LOCKFILE_BYTES) {
    throw new Error(`${label} 的 package-lock.json 不是普通文件或超过 16 MiB 安全上限`)
  }
  return validateNpmLockSources(fs.readFileSync(lockPath, 'utf8'), label)
}

function formatSeveritySummary(counts) {
  return [...auditSeverityNames, 'total']
    .map((name) => `${name} ${String(counts[name])}`)
    .join(' / ')
}

function advisoryUrlsFromPnpmReport(report) {
  const urls = new Set()
  for (const advisory of Object.values(report.advisories ?? {})) {
    if (advisory && typeof advisory === 'object' && typeof advisory.url === 'string' && advisory.url) {
      urls.add(advisory.url)
    }
  }
  return sorted(urls)
}

function validateVendorExceptions(exceptions, label = 'vendor') {
  if (!Array.isArray(exceptions)) {
    throw new Error(`${label} 临时例外配置无效：exceptions 必须是数组`)
  }
  for (let index = 0; index < exceptions.length; index += 1) {
    const ex = exceptions[index]
    if (!ex || typeof ex !== 'object' || Array.isArray(ex)) {
      throw new Error(`${label} 临时例外配置无效：第 ${index} 项必须是对象`)
    }
    if (typeof ex.workspace !== 'string' || !ex.workspace.trim()) {
      throw new Error(`${label} 临时例外配置无效：第 ${index} 项缺少有效的 workspace`)
    }
    if (typeof ex.packageName !== 'string' || !ex.packageName.trim()) {
      throw new Error(`${label} 临时例外配置无效：第 ${index} 项缺少有效的 packageName`)
    }
    if (typeof ex.url !== 'string' || !ex.url.trim()) {
      throw new Error(`${label} 临时例外配置无效：第 ${index} 项缺少有效的 url`)
    }
    if (typeof ex.maxSeverity !== 'string' || !Object.hasOwn(severityRank, ex.maxSeverity)) {
      throw new Error(`${label} 临时例外配置无效：第 ${index} 项的 maxSeverity 非法`)
    }
    if (typeof ex.expiresAt !== 'string' || !Number.isFinite(Date.parse(ex.expiresAt))) {
      throw new Error(`${label} 临时例外配置无效：第 ${index} 项的 expiresAt 非法`)
    }
  }
}

function matchVendorException(advisory, workspaceName, exceptions) {
  if (!advisory || typeof advisory !== 'object') return null
  if (!Object.prototype.hasOwnProperty.call(severityRank, advisory.severity)) return null
  return exceptions.find((exception) => (
    exception.workspace === workspaceName
    && advisory.module_name === exception.packageName
    && advisory.url === exception.url
    && severityRank[advisory.severity] <= severityRank[exception.maxSeverity]
  )) || null
}

function vendorVulnerabilityError(workspaceName, affectedPackages, counts, extra) {
  return new Error([
    `${workspaceName} 依赖存在安全告警`,
    affectedPackages.length ? `受影响包：${affectedPackages.join(', ')}` : '',
    `计数：${formatSeveritySummary(counts)}`,
    extra ?? '',
  ].filter(Boolean).join('；'))
}

function validatePnpmAuditReport(report, options = {}) {
  const workspaceName = options.workspaceName ?? 'vendor'
  const exceptions = options.exceptions ?? temporaryVendorAdvisoryExceptions
  const now = options.now ?? new Date()
  validateVendorExceptions(exceptions, workspaceName)

  const rawCounts = report?.metadata?.vulnerabilities
  if (
    !report
    || typeof report !== 'object'
    || Array.isArray(report)
    || !rawCounts
    || typeof rawCounts !== 'object'
    || !report.advisories
    || typeof report.advisories !== 'object'
    || Array.isArray(report.advisories)
  ) {
    throw new Error(`${workspaceName} 的 pnpm audit 返回了不受支持的 JSON 结构`)
  }

  const counts = {}
  const actualBySeverity = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }
  let totalCount = 0
  for (const severity of auditSeverityNames) {
    const val = rawCounts[severity]
    if (!Number.isInteger(val) || val < 0) {
      throw new Error(`${workspaceName} 的 pnpm audit 严重级别计数非法：${severity}=${String(val)}`)
    }
    counts[severity] = val
    totalCount += val
  }
  counts.total = totalCount

  const advisoryEntries = Object.values(report.advisories)
  const affectedPackages = new Set()
  for (const advisory of advisoryEntries) {
    if (
      !advisory
      || typeof advisory !== 'object'
      || typeof advisory.module_name !== 'string'
      || !advisory.module_name
      || !Object.prototype.hasOwnProperty.call(severityRank, advisory.severity)
    ) {
      throw new Error(`${workspaceName} 的 pnpm audit 包含格式异常的告警条目`)
    }
    actualBySeverity[advisory.severity] += 1
    affectedPackages.add(advisory.module_name)
  }

  for (const severity of auditSeverityNames) {
    if (counts[severity] !== actualBySeverity[severity]) {
      throw vendorVulnerabilityError(
        workspaceName,
        sorted(affectedPackages),
        counts,
        `严重级别 ${severity} 计数 (${counts[severity]}) 与明细条目数 (${actualBySeverity[severity]}) 不一致`,
      )
    }
  }

  const sortedAffected = sorted(affectedPackages)
  const actualUrls = advisoryUrlsFromPnpmReport(report)
  const hasNonZeroCount = totalCount > 0
  if (advisoryEntries.length === 0 && !hasNonZeroCount) {
    return {
      workspace: workspaceName,
      advisories: [],
      affectedPackages: [],
      counts,
      exceptedPackages: [],
      unusedExceptions: sorted(
        exceptions.filter((ex) => ex.workspace === workspaceName).map((ex) => `${ex.packageName}@${ex.maxSeverity}`),
      ),
    }
  }

  const usedExceptions = new Set()
  const unexceptedPackages = new Set()
  for (const advisory of advisoryEntries) {
    const matched = matchVendorException(advisory, workspaceName, exceptions)
    if (!matched) {
      unexceptedPackages.add(advisory.module_name)
    } else {
      usedExceptions.add(matched)
    }
  }

  if (unexceptedPackages.size > 0 || usedExceptions.size === 0) {
    throw vendorVulnerabilityError(workspaceName, sorted(unexceptedPackages.size ? unexceptedPackages : sortedAffected), counts)
  }

  const expired = [...usedExceptions].filter((exception) => !(now.getTime() < Date.parse(exception.expiresAt)))
  if (expired.length > 0) {
    throw vendorVulnerabilityError(
      workspaceName,
      sortedAffected,
      counts,
      `临时例外已到期：${expired.map((exception) => `${exception.packageName}（${exception.expiresAt}）`).join(', ')}`,
    )
  }

  return {
    workspace: workspaceName,
    advisories: actualUrls,
    affectedPackages: sortedAffected,
    counts,
    exceptedPackages: sorted([...usedExceptions].map((ex) => ex.packageName)),
    unusedExceptions: sorted(
      exceptions
        .filter((ex) => ex.workspace === workspaceName && !usedExceptions.has(ex))
        .map((ex) => `${ex.packageName}@${ex.maxSeverity}`),
    ),
  }
}

function validateNpmAuditReport(report, options = {}) {
  const workspaceName = options.workspaceName ?? 'vendor'
  const exceptions = options.exceptions ?? temporaryVendorAdvisoryExceptions
  const now = options.now ?? new Date()
  validateVendorExceptions(exceptions, workspaceName)

  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error(`${workspaceName} 的 npm audit 返回了不受支持的 JSON 结构`)
  }
  if (report.error !== undefined && report.error !== null) {
    const detail = typeof report.error === 'object'
      ? (report.error.summary || report.error.detail || report.error.code || JSON.stringify(report.error))
      : String(report.error)
    throw new Error(`${workspaceName} 的 npm audit 查询失败${detail ? `：${detail}` : ''}`)
  }

  const rawCounts = report.metadata?.vulnerabilities
  if (
    report.auditReportVersion !== 2
    || !rawCounts
    || typeof rawCounts !== 'object'
    || Array.isArray(rawCounts)
    || !report.vulnerabilities
    || typeof report.vulnerabilities !== 'object'
    || Array.isArray(report.vulnerabilities)
  ) {
    throw new Error(`${workspaceName} 的 npm audit 返回了不受支持的 JSON 结构`)
  }

  const counts = {}
  const actualBySeverity = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }
  let sumSeverityCounts = 0
  for (const severity of auditSeverityNames) {
    const val = rawCounts[severity]
    if (!Number.isInteger(val) || val < 0) {
      throw new Error(`${workspaceName} 的 npm audit 严重级别计数非法：${severity}=${String(val)}`)
    }
    counts[severity] = val
    sumSeverityCounts += val
  }
  if (!Number.isInteger(rawCounts.total) || rawCounts.total < 0) {
    throw new Error(`${workspaceName} 的 npm audit 严重级别计数非法：total=${String(rawCounts.total)}`)
  }
  counts.total = rawCounts.total

  const vulnerabilityEntries = Object.entries(report.vulnerabilities)
  const affectedPackages = new Set()
  const directAdvisories = []
  for (const [pkgName, node] of vulnerabilityEntries) {
    if (
      !node
      || typeof node !== 'object'
      || Array.isArray(node)
      || !Array.isArray(node.via)
      || !Object.prototype.hasOwnProperty.call(severityRank, node.severity)
    ) {
      throw new Error(`${workspaceName} 的 npm audit 包含格式异常的漏洞条目：${pkgName}`)
    }
    actualBySeverity[node.severity] += 1
    affectedPackages.add(pkgName)
    for (const source of node.via) {
      if (typeof source === 'string') continue
      if (
        !source
        || typeof source !== 'object'
        || Array.isArray(source)
        || typeof source.url !== 'string'
        || source.url.length === 0
        || typeof source.name !== 'string'
        || source.name.length === 0
        || !Object.hasOwn(severityRank, source.severity)
      ) {
        throw new Error(`${workspaceName} 的 npm audit 包含格式异常的漏洞来源条目：${pkgName}`)
      }
      directAdvisories.push({
        url: source.url,
        name: source.name,
        severity: source.severity,
      })
    }
  }

  const sortedAffected = sorted(affectedPackages)
  for (const severity of auditSeverityNames) {
    if (counts[severity] !== actualBySeverity[severity]) {
      throw vendorVulnerabilityError(
        workspaceName,
        sortedAffected,
        counts,
        `严重级别 ${severity} 计数 (${counts[severity]}) 与明细条目数 (${actualBySeverity[severity]}) 不一致`,
      )
    }
  }
  if (counts.total !== sumSeverityCounts || counts.total !== vulnerabilityEntries.length) {
    throw vendorVulnerabilityError(
      workspaceName,
      sortedAffected,
      counts,
      `漏洞总数 (${counts.total}) 与明细条目数 (${vulnerabilityEntries.length}) 不一致`,
    )
  }

  const workspaceExceptions = exceptions.filter((ex) => ex.workspace === workspaceName)

  let validated
  try {
    validated = validateDevelopmentAuditReport(report, {
      exceptions: workspaceExceptions,
      now,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(message.replace(/^构建依赖存在漏洞/, `${workspaceName} 依赖存在安全告警`))
  }

  const usedExceptions = new Set()
  if (validated.exceptedAdvisories.length > 0) {
    for (const source of directAdvisories) {
      const matched = workspaceExceptions.find((ex) => (
        ex.url === source.url
        && ex.packageName === source.name
        && severityRank[source.severity] <= severityRank[ex.maxSeverity]
      ))
      if (matched) {
        usedExceptions.add(matched)
      }
    }
  }
  const exceptedPackages = sorted([...new Set([...usedExceptions].map((ex) => ex.packageName))])
  const unusedExceptions = sorted(
    workspaceExceptions
      .filter((ex) => !usedExceptions.has(ex))
      .map((ex) => `${ex.packageName}@${ex.maxSeverity}`),
  )

  return {
    workspace: workspaceName,
    advisories: validated.advisories,
    affectedPackages: validated.affectedPackages,
    counts,
    exceptedPackages,
    unusedExceptions,
  }
}

function resolveNpmCliPath(options = {}) {
  const execPath = options.execPath ?? process.execPath
  const env = options.env ?? process.env
  const exists = options.existsSync ?? fs.existsSync
  const binDir = path.dirname(execPath)
  const candidates = [
    env.npm_execpath && /npm-cli\.c?js$/i.test(env.npm_execpath) ? env.npm_execpath : null,
    path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean)

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  throw new Error(`找不到 npm-cli.js，无法无 shell 调度 pnpm@${PINNED_VENDOR_PNPM}`)
}

function runPnpmAuditForTarget(rootDir, target, options = {}) {
  const workspaceDir = path.join(rootDir, target.relDir)
  const verifiedLockPackages = readAndValidateVendorPnpmLock(workspaceDir, target.name)
  const npmCli = (options.resolveNpmCliPath ?? resolveNpmCliPath)()
  const spawn = options.spawnSync ?? spawnSync
  const argv = [
    npmCli,
    'exec',
    '--yes',
    `--package=pnpm@${PINNED_VENDOR_PNPM}`,
    '--',
    'pnpm',
    'audit',
    '--json',
    '--ignore-pnpmfile',
    '--registry=https://registry.npmjs.org/',
  ]
  const result = spawn(process.execPath, argv, {
    cwd: workspaceDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 240_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.signal) {
    throw new Error(`${target.name} pnpm audit 被信号中断：${result.signal}`)
  }
  if (result.status !== 0 && result.status !== 1) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 500)
    throw new Error(`${target.name} pnpm audit 异常退出 (${String(result.status)})${detail ? `：${detail}` : ''}`)
  }

  let report
  try {
    report = JSON.parse(result.stdout)
  } catch {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 500)
    throw new Error(`${target.name} pnpm audit JSON 读取失败${detail ? `：${detail}` : ''}`)
  }
  return {
    ...validatePnpmAuditReport(report, {
      workspaceName: target.name,
      exceptions: options.exceptions,
      now: options.now,
    }),
    verifiedLockPackages,
    manager: 'pnpm',
  }
}

function runNpmAuditForTarget(rootDir, target, options = {}) {
  const workspaceDir = path.join(rootDir, target.relDir)
  const verifiedLockPackages = readAndValidateVendorNpmLock(workspaceDir, target.name)
  const npmCli = (options.resolveNpmCliPath ?? resolveNpmCliPath)()
  const spawn = options.spawnSync ?? spawnSync
  const argv = [
    npmCli,
    'audit',
    '--json',
    '--registry=https://registry.npmjs.org/',
  ]
  const result = spawn(process.execPath, argv, {
    cwd: workspaceDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 240_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') {
      throw new Error(`${target.name} npm audit 执行超时：${result.error.message}`)
    }
    throw new Error(`${target.name} npm audit 执行失败：${result.error.message}`)
  }
  if (result.signal) {
    throw new Error(`${target.name} npm audit 被信号中断：${result.signal}`)
  }
  if (result.status !== 0 && result.status !== 1) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 500)
    throw new Error(`${target.name} npm audit 异常退出 (${String(result.status)})${detail ? `：${detail}` : ''}`)
  }

  let report
  try {
    report = JSON.parse(result.stdout)
  } catch {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 500)
    throw new Error(`${target.name} npm audit JSON 读取失败${detail ? `：${detail}` : ''}`)
  }
  return {
    ...validateNpmAuditReport(report, {
      workspaceName: target.name,
      exceptions: options.exceptions,
      now: options.now,
    }),
    verifiedLockPackages,
    manager: 'npm',
  }
}

function runVendorAudit(rootDir = process.cwd(), targets = VENDOR_TARGETS, options = {}) {
  const results = []
  const errors = []
  for (const target of targets) {
    try {
      const manager = target.manager ?? 'pnpm'
      if (manager === 'npm') {
        results.push(runNpmAuditForTarget(rootDir, target, options))
      } else if (manager === 'pnpm') {
        results.push(runPnpmAuditForTarget(rootDir, target, options))
      } else {
        throw new Error(`${target.name} 使用了不受支持的包管理器类型：${String(manager)}`)
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (errors.length > 0) {
    throw new Error(errors.join('\n'))
  }
  return results
}

if (require.main === module) {
  try {
    const results = runVendorAudit(process.cwd())
    for (const item of results) {
      const auditTool = item.manager === 'npm' ? 'npm' : 'pnpm'
      const auditSummary = item.exceptedPackages.length
        ? `${auditTool} audit 仅命中临时放行包：${item.exceptedPackages.join(', ')}`
        : `${auditTool} audit 未发现漏洞`
      console.log(
        `${item.workspace} 依赖审计通过：${item.verifiedLockPackages} 个锁定包均来自 npm 官方源并带 SHA-512；${auditSummary}`,
      )
      if (item.unusedExceptions.length) {
        console.warn(`${item.workspace} 这些临时例外已用不上：${item.unusedExceptions.join(', ')}`)
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

module.exports = {
  MAX_LOCKFILE_BYTES,
  PINNED_VENDOR_PNPM,
  VENDOR_TARGETS,
  temporaryVendorAdvisoryExceptions,
  validatePnpmLockSources,
  validateNpmLockSources,
  readAndValidateVendorNpmLock,
  validatePnpmAuditReport,
  validateNpmAuditReport,
  resolveNpmCliPath,
  runNpmAuditForTarget,
  runVendorAudit,
}
