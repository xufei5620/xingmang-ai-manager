const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')
const {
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
} = require('./audit-vendor-dependencies.cjs')

const root = path.resolve(__dirname, '..')
const validSha512 = `sha512-${Buffer.alloc(64, 0xab).toString('base64')}`

function makeTempDir(t, prefix = 'xm-vendor-audit-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function cleanNpmAuditReport(overrides = {}) {
  return {
    auditReportVersion: 2,
    vulnerabilities: {},
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
    },
    ...overrides,
  }
}

function sampleNpmAuditReport({
  severity = 'high',
  packageName = 'ws',
  url = 'https://github.com/advisories/GHSA-37g9-w4hg-h9qr',
} = {}) {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      [packageName]: {
        name: packageName,
        severity,
        isDirect: true,
        via: [
          {
            source: 1251030,
            name: packageName,
            dependency: packageName,
            title: `${packageName} advisory`,
            url,
            severity,
          },
        ],
        effects: [],
      },
    },
    metadata: {
      vulnerabilities: {
        info: severity === 'info' ? 1 : 0,
        low: severity === 'low' ? 1 : 0,
        moderate: severity === 'moderate' ? 1 : 0,
        high: severity === 'high' ? 1 : 0,
        critical: severity === 'critical' ? 1 : 0,
        total: 1,
      },
    },
  }
}

function validPackageLock(overrides = {}) {
  return {
    name: 'vendor-npm-fixture',
    version: '0.1.0',
    lockfileVersion: 3,
    packages: {
      '': { name: 'vendor-npm-fixture', version: '0.1.0' },
      'packages/core': { name: '@fixture/core', version: '0.0.0' },
      'node_modules/@fixture/core': { resolved: 'packages/core', link: true },
      'node_modules/ws': {
        version: '8.23.4',
        resolved: 'https://registry.npmjs.org/ws/-/ws-8.23.4.tgz',
        integrity: validSha512,
      },
    },
    ...overrides,
  }
}

function cleanPnpmAuditReport(overrides = {}) {
  return {
    advisories: {},
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
    },
    ...overrides,
  }
}

function samplePnpmAuditReport({
  severity = 'high',
  packageName = 'vulnerable-pkg',
  url = 'https://example.test/advisories/1',
} = {}) {
  return {
    advisories: {
      '1001': {
        module_name: packageName,
        url,
        severity,
        findings: [{ version: '1.0.0', paths: ['root>vulnerable-pkg'] }],
      },
    },
    metadata: {
      vulnerabilities: {
        info: severity === 'info' ? 1 : 0,
        low: severity === 'low' ? 1 : 0,
        moderate: severity === 'moderate' ? 1 : 0,
        high: severity === 'high' ? 1 : 0,
        critical: severity === 'critical' ? 1 : 0,
      },
    },
  }
}

test('pins vendor temporary exceptions list to empty and enforces zero advisories', () => {
  assert.deepEqual(temporaryVendorAdvisoryExceptions, [])
  assert.equal(PINNED_VENDOR_PNPM, '12.18.0')
  const clean = validatePnpmAuditReport(cleanPnpmAuditReport(), { workspaceName: 'vendor/orca' })
  assert.deepEqual(clean.affectedPackages, [])
  assert.equal(clean.counts.total, 0)

  for (const severity of ['info', 'low', 'moderate', 'high', 'critical']) {
    assert.throws(
      () => validatePnpmAuditReport(samplePnpmAuditReport({ severity }), { workspaceName: 'vendor/orca' }),
      /依赖存在安全告警/,
    )
  }
})

test('rejects malformed audit payloads and metadata/advisory severity drift', () => {
  assert.throws(
    () => validatePnpmAuditReport(null, { workspaceName: 'vendor/orca' }),
    /不受支持的 JSON 结构/,
  )
  assert.throws(
    () => validatePnpmAuditReport(cleanPnpmAuditReport({
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
    }), { workspaceName: 'vendor/orca' }),
    /计数 \(1\) 与明细条目数 \(0\) 不一致/,
  )
})

test('supports bounded unexpired temporary exceptions and rejects expired or mismatched ones', () => {
  const ex = {
    workspace: 'vendor/orca',
    packageName: 'sample-pkg',
    url: 'https://example.test/advisories/sample',
    maxSeverity: 'moderate',
    expiresAt: '2027-01-15T00:00:00.000Z',
  }
  const report = samplePnpmAuditReport({
    severity: 'moderate',
    packageName: 'sample-pkg',
    url: ex.url,
  })
  const ok = validatePnpmAuditReport(report, {
    workspaceName: 'vendor/orca',
    exceptions: [ex],
    now: new Date('2027-01-01T00:00:00.000Z'),
  })
  assert.deepEqual(ok.exceptedPackages, ['sample-pkg'])

  assert.throws(
    () => validatePnpmAuditReport(report, {
      workspaceName: 'vendor/orca',
      exceptions: [ex],
      now: new Date('2027-01-15T00:00:00.000Z'),
    }),
    /临时例外已到期/,
  )

  const escalated = samplePnpmAuditReport({
    severity: 'high',
    packageName: 'sample-pkg',
    url: ex.url,
  })
  assert.throws(
    () => validatePnpmAuditReport(escalated, {
      workspaceName: 'vendor/orca',
      exceptions: [ex],
      now: new Date('2027-01-01T00:00:00.000Z'),
    }),
    /依赖存在安全告警/,
  )
})

test('validates multi-document pnpm lockfiles in both inline and block resolution formats and rejects non-registry entries', () => {
  const validSha512 = `sha512-${Buffer.alloc(64, 0xab).toString('base64')}`
  const multiDocLock = [
    '---',
    "lockfileVersion: '9.0'",
    'packages:',
    '  "@pnpm/exe.win32-x64@12.18.0":',
    '    resolution:',
    `      integrity: ${validSha512}`,
    '---',
    "lockfileVersion: '9.0'",
    'packages:',
    "  '@vendor/local@1.0.0':",
    '    resolution: {type: directory, directory: packages/local}',
    "  'zod@4.6.7':",
    `    resolution: {integrity: ${validSha512}, tarball: https://registry.npmjs.org/zod/-/zod-4.6.7.tgz}`,
    '',
  ].join('\n')
  assert.equal(validatePnpmLockSources(multiDocLock, 'test-lock'), 2)

  assert.throws(
    () => validatePnpmLockSources([
      "lockfileVersion: '9.0'",
      'packages:',
      "  'bad-pkg@1.0.0':",
      `    resolution: {integrity: ${validSha512}, tarball: https://evil.example/bad.tgz}`,
    ].join('\n')),
    /非|npm 官方 HTTPS 源/,
  )

  assert.throws(
    () => validatePnpmLockSources([
      "lockfileVersion: '9.0'",
      'packages:',
      "  'git-pkg@1.0.0':",
      '    resolution: {type: git, repo: https://github.com/org/repo.git, commit: deadbeef}',
    ].join('\n')),
    /非 npm 官方源/,
  )

  assert.throws(
    () => validatePnpmLockSources([
      "lockfileVersion: '9.0'",
      'packages:',
      "  'missing-hash@1.0.0':",
      '    resolution: {integrity: sha256-deadbeef}',
    ].join('\n')),
    /缺少有效 SHA-512/,
  )
})

test('real vendor lockfiles cover all targets with zero non-registry, missing-hash, or invalid-link entries', () => {
  assert.deepEqual(
    VENDOR_TARGETS.map((target) => ({ name: target.name, manager: target.manager })),
    [
      { name: 'vendor/infinite-canvas', manager: 'pnpm' },
      { name: 'vendor/orca', manager: 'pnpm' },
      { name: 'vendor/codexhost', manager: 'npm' },
    ],
  )

  for (const target of VENDOR_TARGETS) {
    const targetDir = path.join(root, target.relDir)
    if (target.manager === 'pnpm') {
      const lockPath = path.join(targetDir, 'pnpm-lock.yaml')
      const raw = fs.readFileSync(lockPath, 'utf8')
      const docs = YAML.parseAllDocuments(raw, { maxAliasCount: 0, uniqueKeys: true }).map((doc) => doc.toJS())
      let expectedRegistryCount = 0
      for (const doc of docs) {
        for (const entry of Object.values(doc?.packages ?? {})) {
          if (entry?.resolution?.type !== 'directory') expectedRegistryCount += 1
        }
      }
      assert.ok(expectedRegistryCount > 100, `${target.name} lockfile must have packages`)
      assert.equal(validatePnpmLockSources(raw, target.name), expectedRegistryCount)
    } else if (target.manager === 'npm') {
      const lockPath = path.join(targetDir, 'package-lock.json')
      const raw = fs.readFileSync(lockPath, 'utf8')
      const parsed = JSON.parse(raw)
      assert.equal(parsed.lockfileVersion, 3)
      const linkedTargets = new Set()
      for (const [location, entry] of Object.entries(parsed.packages ?? {})) {
        if (location !== '' && entry?.link === true) {
          assert.equal(typeof entry.resolved, 'string', `${target.name} link ${location} must have resolved target`)
          assert.ok(Object.hasOwn(parsed.packages, entry.resolved), `${target.name} link ${location} target must exist`)
          linkedTargets.add(entry.resolved)
        }
      }
      let expectedRegistryCount = 0
      for (const [location, entry] of Object.entries(parsed.packages ?? {})) {
        if (location === '' || entry?.link === true || linkedTargets.has(location)) continue
        assert.ok(
          typeof entry?.resolved === 'string' && entry.resolved.startsWith('https://registry.npmjs.org/'),
          `${target.name} ${location} must pin official npm HTTPS URL`,
        )
        assert.match(entry?.integrity ?? '', /^sha512-/, `${target.name} ${location} must pin SHA-512`)
        expectedRegistryCount += 1
      }
      assert.ok(expectedRegistryCount > 50, `${target.name} package-lock.json must have packages`)
      assert.equal(validateNpmLockSources(raw, target.name), expectedRegistryCount)
      assert.equal(readAndValidateVendorNpmLock(targetDir, target.name), expectedRegistryCount)
    } else {
      assert.fail(`unexpected vendor manager: ${String(target.manager)}`)
    }
  }
})

test('npm audit accepts zero-vulnerability v2 report, keeps temporary exceptions empty, and rejects all 5 severities', (t) => {
  assert.deepEqual(temporaryVendorAdvisoryExceptions, [])

  const clean = validateNpmAuditReport(cleanNpmAuditReport(), { workspaceName: 'vendor/codexhost' })
  assert.equal(clean.workspace, 'vendor/codexhost')
  assert.deepEqual(clean.advisories, [])
  assert.deepEqual(clean.affectedPackages, [])
  assert.deepEqual(clean.exceptedPackages, [])
  assert.equal(clean.counts.total, 0)

  for (const severity of ['info', 'low', 'moderate', 'high', 'critical']) {
    assert.throws(
      () => validateNpmAuditReport(sampleNpmAuditReport({ severity }), { workspaceName: 'vendor/codexhost' }),
      /依赖存在安全告警/,
    )
  }

  const transitive = sampleNpmAuditReport({ severity: 'high', packageName: 'ws' })
  transitive.vulnerabilities.wrapper = {
    name: 'wrapper',
    severity: 'high',
    via: ['ws'],
  }
  transitive.metadata.vulnerabilities.high = 2
  transitive.metadata.vulnerabilities.total = 2
  assert.throws(
    () => validateNpmAuditReport(transitive, { workspaceName: 'vendor/codexhost' }),
    /依赖存在安全告警/,
  )

  const workspaceException = {
    workspace: 'vendor/orca',
    packageName: 'ws',
    url: 'https://github.com/advisories/GHSA-37g9-w4hg-h9qr',
    maxSeverity: 'high',
    expiresAt: '2027-01-15T00:00:00.000Z',
  }
  assert.throws(
    () => validateNpmAuditReport(sampleNpmAuditReport({ severity: 'high', packageName: 'ws' }), {
      workspaceName: 'vendor/codexhost',
      exceptions: [workspaceException],
      now: new Date('2027-01-01T00:00:00.000Z'),
    }),
    /依赖存在安全告警/,
  )

  const tmpRoot = makeTempDir(t)
  const targetDir = path.join(tmpRoot, 'vendor', 'codexhost')
  fs.mkdirSync(targetDir, { recursive: true })
  fs.writeFileSync(path.join(targetDir, 'package-lock.json'), JSON.stringify(validPackageLock()))
  const fakeNpmCli = path.join(tmpRoot, 'npm-cli.js')
  fs.writeFileSync(fakeNpmCli, '')

  const capturedCalls = []
  const fakeSpawnOk = (cmd, argv, opts) => {
    capturedCalls.push({ cmd, argv, opts })
    return {
      status: 0,
      signal: null,
      stdout: JSON.stringify(cleanNpmAuditReport()),
      stderr: '',
    }
  }

  const targets = [{ name: 'vendor/codexhost', relDir: path.join('vendor', 'codexhost'), manager: 'npm' }]
  const results = runVendorAudit(tmpRoot, targets, {
    resolveNpmCliPath: () => fakeNpmCli,
    spawnSync: fakeSpawnOk,
  })
  assert.equal(results.length, 1)
  assert.equal(results[0].workspace, 'vendor/codexhost')
  assert.equal(results[0].manager, 'npm')
  assert.equal(results[0].verifiedLockPackages, 1)
  assert.deepEqual(results[0].affectedPackages, [])
  assert.equal(capturedCalls.length, 1)
  assert.equal(capturedCalls[0].cmd, process.execPath)
  assert.deepEqual(capturedCalls[0].argv, [
    fakeNpmCli,
    'audit',
    '--json',
    '--registry=https://registry.npmjs.org/',
  ])
  assert.equal(capturedCalls[0].opts.cwd, targetDir)
  assert.equal(capturedCalls[0].opts.windowsHide, true)
  assert.equal(capturedCalls[0].opts.timeout, 240_000)
  assert.equal(capturedCalls[0].opts.maxBuffer, 32 * 1024 * 1024)
  assert.equal(capturedCalls[0].opts.shell, undefined)

  for (const severity of ['info', 'low', 'moderate', 'high', 'critical']) {
    assert.throws(
      () => runNpmAuditForTarget(tmpRoot, targets[0], {
        resolveNpmCliPath: () => fakeNpmCli,
        spawnSync: () => ({
          status: 1,
          signal: null,
          stdout: JSON.stringify(sampleNpmAuditReport({ severity })),
          stderr: '',
        }),
      }),
      /依赖存在安全告警/,
    )
  }
})

test('npm audit rejects query failures: report.error, unsupported JSON, count mismatches, bad exit codes, timeouts, and corrupt JSON', (t) => {
  assert.throws(
    () => validateNpmAuditReport(
      { error: { code: 'ENOTFOUND', summary: 'network unreachable' } },
      { workspaceName: 'vendor/codexhost' },
    ),
    /npm audit 查询失败：network unreachable/,
  )
  assert.throws(
    () => validateNpmAuditReport(null, { workspaceName: 'vendor/codexhost' }),
    /不受支持的 JSON 结构/,
  )
  assert.throws(
    () => validateNpmAuditReport([], { workspaceName: 'vendor/codexhost' }),
    /不受支持的 JSON 结构/,
  )
  assert.throws(
    () => validateNpmAuditReport({ ...cleanNpmAuditReport(), auditReportVersion: 1 }, { workspaceName: 'vendor/codexhost' }),
    /不受支持的 JSON 结构/,
  )
  assert.throws(
    () => validateNpmAuditReport({
      auditReportVersion: 2,
      vulnerabilities: { bad: { name: 'bad', severity: 'unknown', via: [] } },
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
    }, { workspaceName: 'vendor/codexhost' }),
    /格式异常的漏洞条目/,
  )
  assert.throws(
    () => validateNpmAuditReport(cleanNpmAuditReport({
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } },
    }), { workspaceName: 'vendor/codexhost' }),
    /计数 \(1\) 与明细条目数 \(0\) 不一致/,
  )
  assert.throws(
    () => validateNpmAuditReport({
      ...sampleNpmAuditReport({ severity: 'low' }),
      metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 0, critical: 0, total: 2 } },
    }, { workspaceName: 'vendor/codexhost' }),
    /漏洞总数 \(2\) 与明细条目数 \(1\) 不一致/,
  )
  assert.throws(
    () => validateNpmAuditReport(cleanNpmAuditReport({
      metadata: { vulnerabilities: { info: 0, low: -1, moderate: 0, high: 0, critical: 0, total: 0 } },
    }), { workspaceName: 'vendor/codexhost' }),
    /严重级别计数非法/,
  )

  const tmpRoot = makeTempDir(t)
  const targetDir = path.join(tmpRoot, 'vendor', 'codexhost')
  fs.mkdirSync(targetDir, { recursive: true })
  fs.writeFileSync(path.join(targetDir, 'package-lock.json'), JSON.stringify(validPackageLock()))
  const target = { name: 'vendor/codexhost', relDir: path.join('vendor', 'codexhost'), manager: 'npm' }
  const fakeCli = () => path.join(tmpRoot, 'npm-cli.js')

  assert.throws(
    () => runNpmAuditForTarget(tmpRoot, target, {
      resolveNpmCliPath: fakeCli,
      spawnSync: () => ({
        status: 1,
        signal: null,
        stdout: JSON.stringify({ error: { code: 'E500', summary: 'registry 500' } }),
        stderr: '',
      }),
    }),
    /npm audit 查询失败：registry 500/,
  )
  assert.throws(
    () => runNpmAuditForTarget(tmpRoot, target, {
      resolveNpmCliPath: fakeCli,
      spawnSync: () => ({ status: 2, signal: null, stdout: '', stderr: 'fatal npm error' }),
    }),
    /npm audit 异常退出 \(2\)/,
  )
  assert.throws(
    () => runNpmAuditForTarget(tmpRoot, target, {
      resolveNpmCliPath: fakeCli,
      spawnSync: () => ({
        status: null,
        signal: 'SIGTERM',
        error: Object.assign(new Error('spawnSync node ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        stdout: '',
        stderr: '',
      }),
    }),
    /npm audit 执行超时/,
  )
  assert.throws(
    () => runNpmAuditForTarget(tmpRoot, target, {
      resolveNpmCliPath: fakeCli,
      spawnSync: () => ({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }),
    }),
    /npm audit 被信号中断：SIGKILL/,
  )
  assert.throws(
    () => runNpmAuditForTarget(tmpRoot, target, {
      resolveNpmCliPath: fakeCli,
      spawnSync: () => ({ status: 0, signal: null, stdout: '<html>not json</html>', stderr: '' }),
    }),
    /npm audit JSON 读取失败/,
  )
})

test('npm lockfile check rejects missing, non-regular, corrupt JSON, non-official URLs, missing SHA-512, and bad workspace links before running audit', (t) => {
  const target = { name: 'vendor/codexhost', relDir: path.join('vendor', 'codexhost'), manager: 'npm' }
  let spawnCalls = 0
  const neverSpawn = () => {
    spawnCalls += 1
    return { status: 0, stdout: JSON.stringify(cleanNpmAuditReport()), stderr: '' }
  }

  const missingRoot = makeTempDir(t)
  fs.mkdirSync(path.join(missingRoot, 'vendor', 'codexhost'), { recursive: true })
  assert.throws(
    () => runNpmAuditForTarget(missingRoot, target, { resolveNpmCliPath: () => 'unused', spawnSync: neverSpawn }),
    /缺少 package-lock\.json/,
  )

  const dirLockRoot = makeTempDir(t)
  fs.mkdirSync(path.join(dirLockRoot, 'vendor', 'codexhost', 'package-lock.json'), { recursive: true })
  assert.throws(
    () => runNpmAuditForTarget(dirLockRoot, target, { resolveNpmCliPath: () => 'unused', spawnSync: neverSpawn }),
    /不是普通文件/,
  )

  const symlinkRoot = makeTempDir(t)
  const symlinkVendorDir = path.join(symlinkRoot, 'vendor', 'codexhost')
  fs.mkdirSync(symlinkVendorDir, { recursive: true })
  const realTargetLock = path.join(symlinkRoot, 'elsewhere.json')
  fs.writeFileSync(realTargetLock, JSON.stringify(validPackageLock()))
  let createdSymlink = false
  try {
    fs.symlinkSync(realTargetLock, path.join(symlinkVendorDir, 'package-lock.json'), 'file')
    createdSymlink = true
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'ENOTSUP') throw error
  }
  if (createdSymlink) {
    assert.throws(
      () => runNpmAuditForTarget(symlinkRoot, target, { resolveNpmCliPath: () => 'unused', spawnSync: neverSpawn }),
      /不是普通文件/,
    )
  }

  const badJsonRoot = makeTempDir(t)
  fs.mkdirSync(path.join(badJsonRoot, 'vendor', 'codexhost'), { recursive: true })
  fs.writeFileSync(path.join(badJsonRoot, 'vendor', 'codexhost', 'package-lock.json'), '{broken json')
  assert.throws(
    () => runNpmAuditForTarget(badJsonRoot, target, { resolveNpmCliPath: () => 'unused', spawnSync: neverSpawn }),
    /不是有效的 JSON/,
  )

  assert.throws(() => validateNpmLockSources('', 'vendor/codexhost'), /内容为空/)
  assert.throws(
    () => validateNpmLockSources(JSON.stringify({ lockfileVersion: 2, packages: {} }), 'vendor/codexhost'),
    /lockfileVersion 3/,
  )

  const badUrlLock = validPackageLock()
  badUrlLock.packages['node_modules/ws'].resolved = 'https://registry.npmmirror.com/ws/-/ws-8.23.4.tgz'
  assert.throws(() => validateNpmLockSources(JSON.stringify(badUrlLock), 'vendor/codexhost'), /npm 官方 HTTPS 源/)

  const httpUrlLock = validPackageLock()
  httpUrlLock.packages['node_modules/ws'].resolved = 'http://registry.npmjs.org/ws/-/ws-8.23.4.tgz'
  assert.throws(() => validateNpmLockSources(JSON.stringify(httpUrlLock), 'vendor/codexhost'), /npm 官方 HTTPS 源/)

  const missingIntegrityLock = validPackageLock()
  delete missingIntegrityLock.packages['node_modules/ws'].integrity
  assert.throws(() => validateNpmLockSources(JSON.stringify(missingIntegrityLock), 'vendor/codexhost'), /有效 SHA-512/)

  const badShaLock = validPackageLock()
  badShaLock.packages['node_modules/ws'].integrity = 'sha256-deadbeef'
  assert.throws(() => validateNpmLockSources(JSON.stringify(badShaLock), 'vendor/codexhost'), /有效 SHA-512/)

  for (const badTarget of [
    '../outside',
    'node_modules/ws',
    '/abs/path',
    'https://registry.npmjs.org/pkg',
  ]) {
    const badLinkLock = validPackageLock()
    badLinkLock.packages['node_modules/@fixture/evil'] = { resolved: badTarget, link: true }
    badLinkLock.packages[badTarget] = { name: 'evil', version: '1.0.0' }
    assert.throws(() => validateNpmLockSources(JSON.stringify(badLinkLock), 'vendor/codexhost'), /工作区链接无效/)
  }

  const badLinkRoot = makeTempDir(t)
  fs.mkdirSync(path.join(badLinkRoot, 'vendor', 'codexhost'), { recursive: true })
  fs.writeFileSync(path.join(badLinkRoot, 'vendor', 'codexhost', 'package-lock.json'), JSON.stringify(badUrlLock))
  assert.throws(
    () => runNpmAuditForTarget(badLinkRoot, target, { resolveNpmCliPath: () => 'unused', spawnSync: neverSpawn }),
    /npm 官方 HTTPS 源/,
  )

  const oversizedRoot = makeTempDir(t)
  const oversizedDir = path.join(oversizedRoot, 'vendor', 'codexhost')
  fs.mkdirSync(oversizedDir, { recursive: true })
  const oversizedLockPath = path.join(oversizedDir, 'package-lock.json')
  const fd = fs.openSync(oversizedLockPath, 'w')
  try {
    fs.ftruncateSync(fd, MAX_LOCKFILE_BYTES + 1)
  } finally {
    fs.closeSync(fd)
  }
  try {
    assert.throws(
      () => readAndValidateVendorNpmLock(oversizedDir, 'vendor/codexhost'),
      /超过 16 MiB 安全上限/,
    )
    assert.throws(
      () => runNpmAuditForTarget(oversizedRoot, target, { resolveNpmCliPath: () => 'unused', spawnSync: neverSpawn }),
      /超过 16 MiB 安全上限/,
    )
  } finally {
    fs.rmSync(oversizedRoot, { recursive: true, force: true })
  }
  assert.equal(spawnCalls, 0)
})

test('npm audit supports bounded unexpired exceptions for the matching workspace and rejects invalid, expired, escalated, or malformed via entries', () => {
  const advisoryUrl = 'https://github.com/advisories/GHSA-37g9-w4hg-h9qr'
  const validHigh = {
    workspace: 'vendor/codexhost',
    packageName: 'ws',
    url: advisoryUrl,
    maxSeverity: 'high',
    expiresAt: '2027-01-15T00:00:00.000Z',
  }
  const unusedLow = {
    workspace: 'vendor/codexhost',
    packageName: 'diff',
    url: 'https://github.com/advisories/GHSA-73rr-hh4g-fpgx',
    maxSeverity: 'low',
    expiresAt: '2027-01-15T00:00:00.000Z',
  }
  const highReport = sampleNpmAuditReport({ severity: 'high', packageName: 'ws', url: advisoryUrl })

  const allowed = validateNpmAuditReport(highReport, {
    workspaceName: 'vendor/codexhost',
    exceptions: [validHigh, unusedLow],
    now: new Date('2027-01-01T00:00:00.000Z'),
  })
  assert.deepEqual(allowed.exceptedPackages, ['ws'])
  assert.deepEqual(allowed.advisories, [advisoryUrl])
  assert.deepEqual(allowed.unusedExceptions, ['diff@low'])

  assert.throws(
    () => validateNpmAuditReport(highReport, {
      workspaceName: 'vendor/codexhost',
      exceptions: [validHigh],
      now: new Date('2027-01-15T00:00:00.000Z'),
    }),
    /临时例外已到期/,
  )

  const lowCeiling = { ...validHigh, maxSeverity: 'low' }
  assert.throws(
    () => validateNpmAuditReport(highReport, {
      workspaceName: 'vendor/codexhost',
      exceptions: [lowCeiling],
      now: new Date('2027-01-01T00:00:00.000Z'),
    }),
    /依赖存在安全告警/,
  )

  const duplicateSameOrder = validateNpmAuditReport(highReport, {
    workspaceName: 'vendor/codexhost',
    exceptions: [lowCeiling, validHigh],
    now: new Date('2027-01-01T00:00:00.000Z'),
  })
  assert.deepEqual(duplicateSameOrder.exceptedPackages, ['ws'])
  assert.deepEqual(duplicateSameOrder.unusedExceptions, ['ws@low'])

  const duplicateReverseOrder = validateNpmAuditReport(highReport, {
    workspaceName: 'vendor/codexhost',
    exceptions: [validHigh, lowCeiling],
    now: new Date('2027-01-01T00:00:00.000Z'),
  })
  assert.deepEqual(duplicateReverseOrder.exceptedPackages, ['ws'])
  assert.deepEqual(duplicateReverseOrder.unusedExceptions, ['ws@low'])

  for (const badException of [
    null,
    'not-an-object',
    { ...validHigh, workspace: '' },
    { ...validHigh, packageName: undefined },
    { ...validHigh, url: undefined },
    { ...validHigh, maxSeverity: 'extreme' },
    { ...validHigh, expiresAt: 'not-a-date' },
  ]) {
    assert.throws(
      () => validateNpmAuditReport(cleanNpmAuditReport(), {
        workspaceName: 'vendor/codexhost',
        exceptions: [badException],
      }),
      /临时例外配置无效/,
    )
    assert.throws(
      () => validatePnpmAuditReport(cleanPnpmAuditReport(), {
        workspaceName: 'vendor/orca',
        exceptions: [badException],
      }),
      /临时例外配置无效/,
    )
  }

  for (const badSource of [
    null,
    { name: 'ws', severity: 'high' },
    { name: 'ws', url: '', severity: 'high' },
    { url: advisoryUrl, severity: 'high' },
    { name: 'ws', url: advisoryUrl, severity: 'unknown' },
  ]) {
    assert.throws(
      () => validateNpmAuditReport({
        auditReportVersion: 2,
        vulnerabilities: {
          ws: {
            name: 'ws',
            severity: 'high',
            via: [badSource],
          },
        },
        metadata: {
          vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 },
        },
      }, { workspaceName: 'vendor/codexhost' }),
      /漏洞来源条目/,
    )
  }
})

test('resolveNpmCliPath locates npm-cli.js for shell-free pnpm invocation and package scripts wire audit:vendor', () => {
  const npmCli = resolveNpmCliPath()
  assert.ok(fs.existsSync(npmCli))

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['audit:vendor'], 'node scripts/audit-vendor-dependencies.cjs')
  const { TEST_SCRIPTS_LIST, readScriptTestList } = require('./run-script-tests.cjs')
  assert.equal(pkg.scripts['test:scripts'], `node scripts/run-script-tests.cjs --concurrency 1 ${TEST_SCRIPTS_LIST}`)
  assert.ok(readScriptTestList(TEST_SCRIPTS_LIST).includes('scripts/audit-vendor-dependencies.test.cjs'))
})
