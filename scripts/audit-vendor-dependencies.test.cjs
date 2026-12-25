const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')
const {
  PINNED_VENDOR_PNPM,
  VENDOR_TARGETS,
  temporaryVendorAdvisoryExceptions,
  validatePnpmLockSources,
  validatePnpmAuditReport,
  resolveNpmCliPath,
} = require('./audit-vendor-dependencies.cjs')

const root = path.resolve(__dirname, '..')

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

test('real vendor pnpm-lock.yaml files match YAML document package counts with zero non-registry or missing-hash entries', () => {
  for (const target of VENDOR_TARGETS) {
    const lockPath = path.join(root, target.relDir, 'pnpm-lock.yaml')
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
