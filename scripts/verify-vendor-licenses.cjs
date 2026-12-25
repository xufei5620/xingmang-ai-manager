const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')

// LGPL-3.0 敏感图片转换包（M0-01 §4 硬性清理与防回流红线）
const FORBIDDEN_PACKAGES = ['heic-to']

function walkFiles(dir, ignoreDirs = new Set(['node_modules', '.git', '.cache', 'dist', 'dist-xm-ui', 'out'])) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoreDirs.has(entry.name)) continue
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkFiles(abs, ignoreDirs))
    } else if (entry.isFile()) {
      out.push(abs)
    }
  }
  return out
}

function scanPackageJsonForForbidden(pkgPath, rootDir) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  const violations = []
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[section]
    if (!deps || typeof deps !== 'object') continue
    for (const [depName, spec] of Object.entries(deps)) {
      const loweredName = depName.toLowerCase()
      const loweredSpec = String(spec).toLowerCase()
      for (const bad of FORBIDDEN_PACKAGES) {
        if (loweredName === bad || loweredName.startsWith(`${bad}/`) || loweredSpec.includes(bad)) {
          violations.push(`${path.relative(rootDir, pkgPath).replaceAll('\\', '/')} (${section}): 命中禁止依赖 ${depName}@${spec}`)
        }
      }
    }
  }
  return violations
}

function scanLockfileForForbidden(lockPath, rootDir) {
  const text = fs.readFileSync(lockPath, 'utf8')
  const docs = YAML.parseAllDocuments(text, { maxAliasCount: 0, uniqueKeys: true })
  const violations = []
  for (let i = 0; i < docs.length; i++) {
    const data = docs[i].toJS()
    if (!data || typeof data !== 'object') continue
    const checkKeys = (obj, label) => {
      if (!obj || typeof obj !== 'object') return
      for (const key of Object.keys(obj)) {
        for (const bad of FORBIDDEN_PACKAGES) {
          if (key.toLowerCase().includes(bad)) {
            violations.push(`${path.relative(rootDir, lockPath).replaceAll('\\', '/')} [doc#${i + 1} ${label}]: 命中禁止依赖 ${key}`)
          }
        }
      }
    }
    checkKeys(data.packages, 'packages')
    checkKeys(data.snapshots, 'snapshots')
    if (data.importers && typeof data.importers === 'object') {
      for (const [impName, impVal] of Object.entries(data.importers)) {
        if (impVal && typeof impVal === 'object') {
          checkKeys(impVal.dependencies, `importers.${impName}.dependencies`)
          checkKeys(impVal.devDependencies, `importers.${impName}.devDependencies`)
          checkKeys(impVal.optionalDependencies, `importers.${impName}.optionalDependencies`)
        }
      }
    }
  }
  return violations
}

function scanSourceFilesForForbidden(baseDir, rootDir, preWalkedFiles = null) {
  const violations = []
  const importOrCallRe = /(?:from\s+['"`]|import\s*\(\s*['"`]|require\s*\(\s*['"`])([^'"`\n]+)['"`]/g
  for (const file of preWalkedFiles ?? walkFiles(baseDir)) {
    if (!/\.(?:[cm]?[jt]sx?|mjs|cjs)$/.test(file)) continue
    if (/\.test\.[cm]?[jt]sx?$/.test(file)) continue
    const rel = path.relative(rootDir, file).replaceAll('\\', '/')
    if (rel === 'scripts/verify-vendor-licenses.cjs' || rel === 'scripts/verify-vendor-licenses.test.cjs') continue
    const content = fs.readFileSync(file, 'utf8')
    const loweredContent = content.toLowerCase()
    if (!FORBIDDEN_PACKAGES.some((bad) => loweredContent.includes(bad))) continue
    importOrCallRe.lastIndex = 0
    let match
    while ((match = importOrCallRe.exec(content)) !== null) {
      const specifier = match[1].toLowerCase()
      for (const bad of FORBIDDEN_PACKAGES) {
        if (specifier === bad || specifier.startsWith(`${bad}/`)) {
          violations.push(`${rel}: 源码导入禁止的包 ${match[1]}`)
        }
      }
    }
  }
  return violations
}

function scanNpmLockfileForForbidden(lockPath, rootDir) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
  const violations = []
  const relLock = path.relative(rootDir, lockPath).replaceAll('\\', '/')

  const matchesBadPackageName = (name) => {
    const lowered = String(name || '').toLowerCase()
    return FORBIDDEN_PACKAGES.some((bad) => lowered === bad || lowered.startsWith(`${bad}/`))
  }
  const matchesBadNodeModulesKey = (pkgKey) => {
    const lowered = String(pkgKey || '').toLowerCase().replaceAll('\\', '/')
    return FORBIDDEN_PACKAGES.some((bad) => (
      lowered === bad ||
      lowered.endsWith(`/node_modules/${bad}`) ||
      lowered.startsWith(`node_modules/${bad}`) ||
      new RegExp(`(^|/)node_modules/${bad}(/|$)`).test(lowered)
    ))
  }

  if (lock.packages && typeof lock.packages === 'object') {
    for (const [pkgKey, entry] of Object.entries(lock.packages)) {
      if (matchesBadNodeModulesKey(pkgKey)) {
        violations.push(`${relLock} (packages[${pkgKey}]): 命中禁止依赖 ${pkgKey}`)
      }
      if (!entry || typeof entry !== 'object') continue
      if (entry.name && matchesBadPackageName(entry.name)) {
        violations.push(`${relLock} (packages[${pkgKey}].name): 命中禁止依赖 ${entry.name}`)
      }
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const deps = entry[section]
        if (!deps || typeof deps !== 'object') continue
        for (const [depName, spec] of Object.entries(deps)) {
          const loweredSpec = String(spec).toLowerCase()
          if (matchesBadPackageName(depName) || FORBIDDEN_PACKAGES.some((bad) => loweredSpec.includes(bad))) {
            violations.push(`${relLock} (packages[${pkgKey}].${section}): 命中禁止依赖 ${depName}@${spec}`)
          }
        }
      }
    }
  }

  const walkLegacyDeps = (depsObj, prefix) => {
    if (!depsObj || typeof depsObj !== 'object') return
    for (const [depName, info] of Object.entries(depsObj)) {
      if (matchesBadPackageName(depName)) {
        violations.push(`${relLock} (${prefix}.${depName}): 命中禁止依赖 ${depName}`)
      }
      if (info && typeof info === 'object' && info.dependencies) {
        walkLegacyDeps(info.dependencies, `${prefix}.${depName}.dependencies`)
      }
    }
  }
  walkLegacyDeps(lock.dependencies, 'dependencies')

  return violations
}

function isVendorCodexhostSpecifier(specifier) {
  const lowered = String(specifier || '').trim().toLowerCase().replaceAll('\\', '/')
  if (lowered === '@codexhost' || lowered.startsWith('@codexhost/')) return true
  if (lowered === 'vendor/codexhost' || lowered.startsWith('vendor/codexhost/')) return true
  return /(?:^|\/)vendor\/codexhost(?:\/|$)/.test(lowered)
}

function scanSourceFilesForVendorCodexhost(baseDir, rootDir) {
  const violations = []
  const importOrCallRe = /(?:from\s+['"`]|^[\t ]*import\s+['"`]|import\s*\(\s*['"`]|require\s*\(\s*['"`])([^'"`\n]+)['"`]/gm
  for (const file of walkFiles(baseDir)) {
    if (!/\.(?:[cm]?[jt]sx?|mjs|cjs)$/.test(file)) continue
    const rel = path.relative(rootDir, file).replaceAll('\\', '/')
    const content = fs.readFileSync(file, 'utf8')
    if (!/codexhost/i.test(content)) continue
    importOrCallRe.lastIndex = 0
    let match
    while ((match = importOrCallRe.exec(content)) !== null) {
      if (isVendorCodexhostSpecifier(match[1])) {
        violations.push(`${rel}: 专有代码区禁止直接导入 LGPL 隔离区 ${match[1]}`)
      }
    }
  }
  return violations
}

function isExpectedVendorLicense(vendorName, licenseText) {
  if (vendorName === 'codexhost') {
    return /GNU LESSER GENERAL PUBLIC LICENSE/i.test(licenseText) && /\bVersion 3\b/i.test(licenseText)
  }
  return /MIT License/i.test(licenseText)
}

/**
 * 校验根专有 LICENSE 与 vendor/* 独立许可证不混同（其中 vendor/codexhost 允许并保持独立 LGPL-3.0，其余 vendor/* 保持 MIT），
 * 确保 electron/xingmang/src 对 vendor/codexhost 保持零导入物理隔离，同时杜绝 heic-to (LGPL-3.0) 出现在根清单、工作区清单、npm/pnpm 锁、依赖图或源码中。
 */
function verifyVendorLicenses(rootDir, options = {}) {
  const violations = []
  const rootLicensePath = path.join(rootDir, 'LICENSE')
  if (!fs.existsSync(rootLicensePath)) {
    violations.push('缺少根目录 LICENSE')
  } else {
    const rootLicense = fs.readFileSync(rootLicensePath, 'utf8')
    if (!/专有软件|保留所有权利/.test(rootLicense)) {
      violations.push('根目录 LICENSE 必须保持星芒专有声明，禁止混成开源协议')
    }
  }

  const rootPkgPath = path.join(rootDir, 'package.json')
  if (!fs.existsSync(rootPkgPath)) {
    violations.push('缺少根目录 package.json')
  } else {
    violations.push(...scanPackageJsonForForbidden(rootPkgPath, rootDir))
    const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
    const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : []
    for (const wsRel of workspaces) {
      const wsPkgPath = path.resolve(rootDir, String(wsRel), 'package.json')
      if (wsPkgPath.startsWith(path.resolve(rootDir) + path.sep) && fs.existsSync(wsPkgPath)) {
        violations.push(...scanPackageJsonForForbidden(wsPkgPath, rootDir))
      }
    }
  }

  const rootLockPath = path.join(rootDir, 'package-lock.json')
  if (!fs.existsSync(rootLockPath)) {
    violations.push('缺少根目录 package-lock.json')
  } else {
    violations.push(...scanNpmLockfileForForbidden(rootLockPath, rootDir))
  }

  const vendorRoot = path.join(rootDir, 'vendor')
  const checkedVendors = []
  if (fs.existsSync(vendorRoot)) {
    for (const entry of fs.readdirSync(vendorRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const subDir = path.join(vendorRoot, entry.name)
      const subLicense = path.join(subDir, 'LICENSE')
      if (!fs.existsSync(subLicense)) {
        violations.push(`vendor/${entry.name} 缺少上游 LICENSE 文件`)
      } else {
        const text = fs.readFileSync(subLicense, 'utf8')
        if (!isExpectedVendorLicense(entry.name, text)) {
          violations.push(
            entry.name === 'codexhost'
              ? `vendor/${entry.name}/LICENSE 非预期的独立 LGPL-3.0 协议`
              : `vendor/${entry.name}/LICENSE 非预期的上游 MIT 协议`,
          )
        }
      }
      checkedVendors.push(entry.name)

      const vendorFiles = walkFiles(subDir)
      for (const file of vendorFiles) {
        const base = path.basename(file)
        if (base === 'package.json') {
          violations.push(...scanPackageJsonForForbidden(file, rootDir))
        } else if (base === 'pnpm-lock.yaml') {
          violations.push(...scanLockfileForForbidden(file, rootDir))
        } else if (base === 'package-lock.json') {
          violations.push(...scanNpmLockfileForForbidden(file, rootDir))
        }
      }
      violations.push(...scanSourceFilesForForbidden(subDir, rootDir, vendorFiles))
    }
  }

  for (const extraScanDir of [
    path.join(rootDir, 'electron'),
    path.join(rootDir, 'xingmang'),
    path.join(rootDir, 'src'),
    ...(options.extraBuildDirs ?? []),
  ]) {
    violations.push(...scanSourceFilesForForbidden(extraScanDir, rootDir))
  }

  for (const proprietaryDir of [
    path.join(rootDir, 'electron'),
    path.join(rootDir, 'xingmang'),
    path.join(rootDir, 'src'),
  ]) {
    violations.push(...scanSourceFilesForVendorCodexhost(proprietaryDir, rootDir))
  }

  if (violations.length > 0) {
    throw new Error(`第三方许可证与禁忌依赖校验失败:\n${violations.join('\n')}`)
  }

  return { ok: true, vendors: checkedVendors, forbiddenChecked: FORBIDDEN_PACKAGES }
}

if (require.main === module) {
  const rootDir = path.resolve(__dirname, '..')
  const result = verifyVendorLicenses(rootDir)
  console.log(JSON.stringify(result, null, 2))
}

module.exports = {
  FORBIDDEN_PACKAGES,
  scanSourceFilesForVendorCodexhost,
  verifyVendorLicenses,
}
