const assert = require('node:assert/strict')
const test = require('node:test')
const fc = require('fast-check')
const { planBatchStatus } = require('./release-batch-status.cjs')

const version = '1.0.0'
const desktops = ['windows', 'mac']
const linux = ['linux-x64', 'linux-arm64']
const signed = { releaseGuardSignature: 'old', updatedAt: '2026-12-10T00:00:00.000Z' }
const request = { site: 'xm', previous: {}, version, platforms: desktops, mode: 'rollout', percent: 20 }
const pause = { site: 'xm', previous: {}, version, platforms: ['linux-x64'], mode: 'pause' }
const withdraw = { ...pause, mode: 'withdraw' }
const restoreVersion = '0.2.28'
const restore = { ...withdraw, restoreVersion }
const minimum = { version, publishedVersions: [version, version, version, version] }

test('a Linux-only pause must not release the first batch to every desktop', () => {
  const previous = { rollout: { version, percent: 20, platforms: desktops } }
  assert.throws(() => planBatchStatus({ ...pause, previous }), /放量/)
  assert.throws(() => planBatchStatus({ ...request, previous, platforms: linux, percent: 40 }), /放量/)
  assert.throws(() => planBatchStatus({ ...request, previous, platforms: linux, version: '1.0.1' }), /放量/)
  assert.throws(() => planBatchStatus({ ...request, previous, platforms: ['windows'], percent: 40 }), /放量/)
  assert.deepEqual(previous, { rollout: { version, percent: 20, platforms: desktops } })
})

test('rollout and minimum always specify the approved packages, on the right site', () => {
  for (const site of ['xm', 'api']) {
    const publishedVersions = Array(site === 'xm' ? 4 : 2).fill(version)
    const result = planBatchStatus({ ...request, site, minimum: { version, publishedVersions } })
    assert.deepEqual(result, {
      changed: true,
      status: { rollout: { version, percent: 20, platforms: desktops }, minimumVersion: version, minimumVersionPlatforms: desktops },
    })
  }
  const both = planBatchStatus({ ...request, platforms: linux, minimum })
  assert.deepEqual(both.status.rollout.platforms, ['linux'])
  assert.deepEqual(both.status.minimumVersionPlatforms, ['linux'])
  const arm = planBatchStatus({ ...request, platforms: ['linux-arm64'], minimum })
  assert.deepEqual(arm.status.rollout.platforms, ['linux-arm64'])
  assert.deepEqual(arm.status.minimumVersionPlatforms, ['linux-arm64'])
})

test('only the targeted rollout changes and only its old guard signature is discarded', () => {
  const previous = {
    ...signed,
    rollout: { version, percent: 25, platforms: ['linux-x64'], extra: 7 },
    minimumVersion: '0.2.28', minimumVersionPlatforms: desktops,
    serviceSwitchesSignature: 'keep', switchesUpdatedAt: signed.updatedAt,
    featuresOff: [{ feature: 'future' }], unknown: { nested: [1] },
  }
  const before = structuredClone(previous)
  const { changed, status } = planBatchStatus({ ...pause, previous })
  assert.equal(changed, true)
  const expected = structuredClone(previous)
  expected.rollout.percent = 0
  delete expected.releaseGuardSignature
  assert.deepEqual(status, expected)
  assert.deepEqual(previous, before)
  const paused = { ...status, ...signed }
  assert.deepEqual(planBatchStatus({ ...pause, previous: paused }), { changed: false, status: paused })
  assert.deepEqual(planBatchStatus({ ...request, previous: paused, platforms: pause.platforms }).status.rollout,
    { version, percent: 20, platforms: ['linux-x64'], extra: 7 })
})

test('a partial batch blocks the other family in both directions even at the same percentage', () => {
  for (const percent of [0, 20, 99]) {
    for (const [active, platforms] of [[desktops, linux], [['mac-x64'], ['linux-arm64']], [['linux'], desktops], [['linux-arm64'], ['windows']]]) {
      const previous = { ...signed, rollout: { version, percent, platforms: active } }
      const before = structuredClone(previous)
      assert.throws(() => planBatchStatus({ ...request, percent, platforms, previous }), /放量/)
      assert.throws(() => planBatchStatus({ ...request, percent: 100, platforms, previous }), /放量/)
      assert.throws(() => planBatchStatus({ ...pause, platforms, previous }), /放量/)
      assert.deepEqual(previous, before)
    }
  }
  for (const platforms of [undefined, ['windows', 'linux'], ['linux-x64', 'mac-arm64']]) {
    const previous = { rollout: { version, percent: 20, ...(platforms ? { platforms } : {}) } }
    assert.throws(() => planBatchStatus({ ...request, previous }), /放量/)
    assert.throws(() => planBatchStatus({ ...pause, previous }), /放量/)
  }
})

test('an identical rule can grow inside its batch and a subset retry leaves the signature intact', () => {
  const first = planBatchStatus({ ...request, minimum, platforms: ['windows'] }).status
  const second = planBatchStatus({ ...request, minimum, platforms: ['mac'], previous: first }).status
  assert.deepEqual(second.rollout, { version, percent: 20, platforms: desktops })
  assert.deepEqual(second.minimumVersionPlatforms, desktops)
  const previous = { ...second, ...signed }
  assert.deepEqual(planBatchStatus({ ...request, minimum, platforms: ['mac'], previous }), { changed: false, status: previous })
})

test('a fully open slot can switch batches without carrying the old target or dropping its minimum', () => {
  for (const [active, platforms, expected] of [[desktops, linux, ['linux']], [['linux'], desktops, desktops]]) {
    const previous = { ...signed, rollout: { version, percent: 100, platforms: active }, minimumVersion: version, minimumVersionPlatforms: active }
    for (const percent of [20, 100]) {
      const next = planBatchStatus({ ...request, previous, platforms, percent })
      assert.deepEqual(next.status.rollout, { version, percent, platforms: expected })
      assert.deepEqual(next.status.minimumVersionPlatforms, active)
      assert.equal(next.status.minimumVersion, version)
      assert.equal(next.changed, true)
      assert.equal(Object.hasOwn(next, 'expandedPause'), false)
    }
    const both = planBatchStatus({ ...request, previous, platforms, minimum })
    assert.deepEqual(both.status.minimumVersionPlatforms, [...active, ...expected])
    const older = { ...previous, minimumVersion: '0.2.28' }
    assert.throws(() => planBatchStatus({ ...request, previous: older, platforms, minimum }), /最低版本/)
  }
})

test('a fully open rule cannot move a pause between versions or overwrite a newer release', () => {
  const previous = { rollout: { version: '0.2.28', percent: 100, platforms: desktops } }
  const partial = { rollout: { ...previous.rollout, percent: 75 } }
  assert.throws(() => planBatchStatus({ ...request, previous: partial }), /放量/)
  assert.throws(() => planBatchStatus({ ...request, previous: partial, percent: 75 }), /放量/)
  assert.deepEqual(planBatchStatus({ ...request, previous }).status.rollout, { version, percent: 20, platforms: desktops })
  assert.deepEqual(planBatchStatus({ ...request, previous, platforms: linux }).status.rollout, { version, percent: 20, platforms: ['linux'] })
  assert.throws(() => planBatchStatus({ ...pause, previous, platforms: desktops }), /放量/)
  assert.throws(() => planBatchStatus({ ...pause, previous }), /放量/)
  assert.throws(() => planBatchStatus({ ...request, previous, version: '0.2.27' }), /放量/)
  assert.throws(() => planBatchStatus({ ...request, previous, version: '0.2.27', platforms: linux }), /放量/)
  assert.throws(() => planBatchStatus({ ...pause, previous: { rollout: { version, percent: 10 } } }), /放量/)
  assert.throws(() => planBatchStatus({ ...request, previous: { rollout: { version, percent: 10, platforms: ['linux'] } } }), /放量/)
})

test('a Linux pause can affect just one architecture when no sibling percentage would be lost', () => {
  for (const target of linux) {
    for (const rollout of [undefined, { version, percent: 15, platforms: [target] }, { version, percent: 100, platforms: desktops }, { version, percent: 100, platforms: ['linux'] }]) {
      const previous = { ...signed, ...(rollout ? { rollout } : {}), minimumVersion: '0.2.28', minimumVersionPlatforms: desktops }
      const next = planBatchStatus({ ...pause, previous, platforms: [target] })
      assert.deepEqual(next, { changed: true, status: {
        updatedAt: signed.updatedAt, rollout: { version, percent: 0, platforms: [target] },
        minimumVersion: '0.2.28', minimumVersionPlatforms: desktops,
      } })
    }
  }
})

test('a single architecture pause never widens itself even when the caller could pause both', () => {
  for (const target of linux) {
    const sibling = linux.find((name) => name !== target)
    for (const platforms of [['linux'], linux, [sibling], [' Linux ']]) {
      const previous = {
        ...signed, rollout: { version, percent: 25, platforms, note: 'keep' },
        minimumVersion: '0.2.28', minimumVersionPlatforms: desktops,
        unknown: { nested: true }, badVersions: ['0.2.27'],
      }
      const before = structuredClone(previous)
      assert.throws(() => planBatchStatus({ ...pause, previous, platforms: [target] }), /放量/)
      const next = planBatchStatus({ ...pause, previous, platforms: linux })
      assert.deepEqual(next.status.rollout, { version, percent: 0, platforms: ['linux'], note: 'keep' })
      assert.deepEqual(next.status.minimumVersionPlatforms, desktops)
      assert.deepEqual(next.status.unknown, { nested: true })
      assert.deepEqual(next.status.badVersions, ['0.2.27'])
      assert.equal(Object.hasOwn(next.status, 'releaseGuardSignature'), false)
      assert.deepEqual(previous, before)
      const paused = { ...next.status, ...signed }
      assert.deepEqual(planBatchStatus({ ...pause, previous: paused, platforms: [target] }), { changed: false, status: paused })
      assert.throws(() => planBatchStatus({ ...request, previous, platforms: [target], percent: 0 }), /放量/)
      const exact = planBatchStatus({ ...withdraw, previous, platforms: [target], featuresOff: ['video-studio'] })
      assert.deepEqual(exact.status.rollout, previous.rollout)
      assert.deepEqual(exact.status.badVersionPlatforms, { [version]: [target] })
      assert.deepEqual(exact.status.featuresOff, [{ feature: 'video-studio', versions: [version], platforms: [target] }])
      assert.equal(Object.hasOwn(exact, 'expandedPause'), false)
    }
  }
})

test('an already paused sibling stays paused without another approval to expand', () => {
  const previous = { rollout: { version, percent: 0, platforms: ['linux-arm64'] } }
  const next = planBatchStatus({ ...pause, previous })
  assert.equal(Object.hasOwn(next, 'expandedPause'), false)
  assert.equal(next.status.rollout.percent, 0)
  assert.deepEqual(new Set(next.status.rollout.platforms), new Set(linux))
  const together = planBatchStatus({ ...pause, platforms: linux, previous: { rollout: { version, percent: 25, platforms: ['linux'] } } })
  assert.deepEqual(together, { changed: true, status: { rollout: { version, percent: 0, platforms: ['linux'] } } })
})

test('an emergency pause cannot absorb a desktop rule or a different version or conceal an invalid rule', () => {
  for (const rollout of [
    { version, percent: 1, platforms: ['windows', 'linux'] },
    { version, percent: 1, platforms: ['mac-arm64', 'linux-x64'] },
    { version: '0.2.28', percent: 15, platforms: ['linux'] },
    { version: '1.0.1', percent: 100, platforms: ['linux'] },
    { version, percent: '100', platforms: ['linux'] },
    { version, percent: 101, platforms: ['linux'] },
    { version, percent: 15, platforms: [] },
    { version, percent: 15, platforms: ['linux', 'unknown'] },
    { version, percent: 15, platforms: ['linux'], signature: 'unknown' },
  ]) assert.throws(() => planBatchStatus({ ...pause, previous: { rollout } }))
  const previous = { rollout: { version, percent: 5, platforms: ['linux'] }, futureSignature: 'unknown' }
  assert.throws(() => planBatchStatus({ ...pause, platforms: linux, previous }), /签名/)
  assert.throws(() => planBatchStatus({ ...pause, previous: { rollout: { version, percent: 5, platforms: desktops } }, platforms: ['mac'] }), /放量/)
})

test('a withdrawn build cannot be offered again to any of its withdrawn packages', () => {
  const previous = { ...signed, badVersions: [version], badVersionPlatforms: { [version]: ['mac-x64', 'linux-arm64'] } }
  assert.throws(() => planBatchStatus({ ...request, previous }), /撤回/)
  assert.throws(() => planBatchStatus({ ...request, previous, platforms: linux }), /撤回/)
  assert.throws(() => planBatchStatus({ ...request, previous: { badVersions: [version] } }), /撤回/)
  const { status } = planBatchStatus({ ...request, previous, platforms: ['windows'] })
  assert.deepEqual(status.badVersionPlatforms, { [version]: ['mac-x64', 'linux-arm64'] })
  assert.deepEqual(status.rollout.platforms, ['windows'])
})

test('an unknown signature must never be reattached to a changed rule', () => {
  const previous = { ...signed, rollout: { version, percent: 15, platforms: desktops, signature: 'future' } }
  assert.throws(() => planBatchStatus({ ...request, previous }), /签名/)
  assert.throws(() => planBatchStatus({ ...request, previous: { ...signed, customSig: 'future' } }), /签名/)
  assert.deepEqual(planBatchStatus({ ...request, percent: 15, previous }), { changed: false, status: previous })
  assert.deepEqual(planBatchStatus({ ...withdraw, previous }).status.rollout, previous.rollout)
})

test('minimum uses every published manifest, compares numeric segments, and preserves the floor outside the batch', () => {
  const previous = { minimumVersion: '0.9.9', minimumVersionPlatforms: desktops }
  const input = { ...request, previous, minimum: { version: '0.9.10', publishedVersions: ['0.9.10', version, version, '0.9.11'] } }
  assert.equal(planBatchStatus(input).status.minimumVersion, '0.9.10')
  assert.throws(() => planBatchStatus({ ...input, platforms: ['mac'] }), /最低版本/)
  assert.throws(() => planBatchStatus({ ...input, platforms: linux }), /最低版本/)
  assert.throws(() => planBatchStatus({ ...input, minimum: { ...minimum, version: '0.9.8' } }), /最低版本/)
  assert.throws(() => planBatchStatus({ ...request, minimum: { ...minimum, version: '0.2.10' } }), /最低版本/)
  assert.throws(() => planBatchStatus({ ...request, minimum: { version, publishedVersions: [version, version] } }), /清单/)
  assert.throws(() => planBatchStatus({ ...request, minimum: { version, publishedVersions: [version, version, version, '0.2.28'] } }), /最低版本/)
})

test('only confirmed missing Linux roots may be excluded when raising the xm desktop minimum', () => {
  for (const publishedVersions of [[version, version, null, null], [version, version, version, null], [version, version, null, version]]) {
    const { status } = planBatchStatus({ ...request, minimum: { version, publishedVersions } })
    assert.equal(status.minimumVersion, version)
    assert.deepEqual(status.minimumVersionPlatforms, desktops)
  }
  for (const publishedVersions of [[version, version, null, '0.2.28'], [version, version, '0.2.28', null]]) {
    assert.throws(() => planBatchStatus({ ...request, minimum: { version, publishedVersions } }), /最低版本/)
  }
  const oneLinuxRoot = { version, publishedVersions: [version, version, version, null] }
  assert.equal(planBatchStatus({ ...request, platforms: ['linux-x64'], minimum: oneLinuxRoot }).changed, true)
  assert.throws(() => planBatchStatus({ ...request, platforms: ['linux-arm64'], minimum: oneLinuxRoot }), /清单/)
})

test('a missing target, an unread root or a gap never counts as a confirmed absent Linux root', () => {
  for (const publishedVersions of [
    [version, null, null, null], [null, version, version, version], [null, null, null, null],
    [version, version, null], [version, version, , null], [version, version, null, undefined], [version, version, '', null],
  ]) assert.throws(() => planBatchStatus({ ...request, minimum: { version, publishedVersions } }), /清单/)
  assert.throws(() => planBatchStatus({ ...request, site: 'api', minimum: { version, publishedVersions: [version, null] } }), /清单/)
  assert.throws(() => planBatchStatus({ ...request, platforms: linux, minimum: { version, publishedVersions: [version, version, null, null] } }), /清单/)
})

test('withdrawal preserves both release slots and pre-existing withdrawals, including aliases and broader scopes', () => {
  const previous = {
    ...signed, badVersions: ['0.2.27', 'v1.0.0'], badVersionPlatforms: { 'v1.0.0': [' Mac '] },
    rollout: { version, percent: 25, platforms: desktops }, minimumVersion: '0.2.28', minimumVersionPlatforms: desktops,
  }
  const before = structuredClone(previous)
  const { status } = planBatchStatus({ ...withdraw, previous })
  assert.deepEqual(status.badVersions, ['0.2.27', 'v1.0.0'])
  assert.deepEqual(status.badVersionPlatforms, { 'v1.0.0': [' Mac ', 'linux-x64'] })
  assert.deepEqual(status.rollout, previous.rollout)
  assert.deepEqual(status.minimumVersionPlatforms, desktops)
  assert.equal(status.minimumVersion, '0.2.28')
  assert.equal(Object.hasOwn(status, 'releaseGuardSignature'), false)
  assert.deepEqual(previous, before)
  for (const old of [status, { badVersions: [version] }, { badVersions: [version], badVersionPlatforms: { [version]: ['linux'] } }]) {
    const protectedStatus = { ...old, ...signed }
    assert.deepEqual(planBatchStatus({ ...withdraw, previous: protectedStatus }), { changed: false, status: protectedStatus })
  }
})

test('an interrupted withdrawal never removes a previous hit and never names the repair release', () => {
  const first = planBatchStatus(withdraw).status
  assert.deepEqual(first, { badVersions: [version], badVersionPlatforms: { [version]: ['linux-x64'] } })
  const next = planBatchStatus({ ...withdraw, previous: first, platforms: ['linux-arm64'] }).status
  assert.deepEqual(next.badVersionPlatforms, { [version]: linux })
  const previous = { ...next, ...signed }
  for (const platforms of [[], ['linux-arm64'], linux]) {
    assert.deepEqual(planBatchStatus({ ...withdraw, previous, platforms }), { changed: false, status: previous })
  }
  const later = planBatchStatus({ ...withdraw, previous: { rollout: { version, percent: 20, platforms: desktops } }, version: '1.0.1' }).status
  assert.deepEqual(later.badVersionPlatforms, { '1.0.1': ['linux-x64'] })
  assert.deepEqual(later.badVersions, ['1.0.1'])
})

test('a Linux rollback rejects a withdrawn restore package only on the affected architectures', () => {
  const previous = { ...signed, badVersions: [restoreVersion], badVersionPlatforms: { [restoreVersion]: ['linux-arm64'] } }
  const { status } = planBatchStatus({ ...restore, previous })
  assert.deepEqual(status.badVersionPlatforms, { [restoreVersion]: ['linux-arm64'], [version]: ['linux-x64'] })
  assert.throws(() => planBatchStatus({ ...restore, previous, platforms: linux }), /撤回/)
  for (const blocked of [
    { badVersions: [restoreVersion] },
    { badVersions: [restoreVersion], badVersionPlatforms: { [restoreVersion]: ['linux'] } },
    { badVersions: ['v0.2.28'], badVersionPlatforms: { [restoreVersion]: ['mac'], 'v0.2.28': [' Linux-X64 '] } },
    { badVersions: [version, restoreVersion] },
  ]) {
    const before = structuredClone(blocked)
    assert.throws(() => planBatchStatus({ ...restore, previous: blocked }), /撤回/)
    assert.deepEqual(blocked, before)
  }
})

test('a restore respects its own floor without changing the minimum on other platforms', () => {
  const previous = { ...signed, minimumVersion: version, minimumVersionPlatforms: ['mac'] }
  assert.throws(() => planBatchStatus({ ...restore, previous, platforms: ['mac'] }), /最低版本/)
  assert.throws(() => planBatchStatus({ ...restore, previous, platforms: desktops }), /最低版本/)
  const { status } = planBatchStatus({ ...restore, previous, platforms: ['windows'] })
  assert.equal(status.minimumVersion, version)
  assert.deepEqual(status.minimumVersionPlatforms, ['mac'])
  assert.deepEqual(status.badVersionPlatforms, { [version]: ['windows'] })
  assert.throws(() => planBatchStatus({ ...restore, previous: { minimumVersion: '0.2.100' } }), /最低版本/)
  assert.throws(() => planBatchStatus({ ...restore, previous: { minimumVersion: version, minimumVersionPlatforms: ['linux'] } }), /最低版本/)
  assert.equal(planBatchStatus({ ...restore, previous: { minimumVersion: version, minimumVersionPlatforms: ['linux-arm64'] } }).changed, true)
  assert.throws(() => planBatchStatus({ ...restore, previous: { minimumVersion: restoreVersion } }), /最低版本/)
  assert.equal(planBatchStatus({ ...restore, previous: { minimumVersion: '0.2.27' } }).changed, true)
})

test('a recovery signs an exact 0% hold for the restored version without losing any earlier hold', () => {
  const original = { ...signed, rollout: { version, percent: 37, platforms: ['linux-x64'], extra: 'retain' } }
  const x64 = planBatchStatus({ ...restore, previous: original }).status
  assert.deepEqual(x64.rollout, { version: restoreVersion, percent: 0, platforms: ['linux-x64'], extra: 'retain' })
  assert.deepEqual(x64.badVersionPlatforms, { [version]: ['linux-x64'] })
  const both = planBatchStatus({ ...restore, previous: x64, platforms: ['linux-arm64'] }).status
  assert.deepEqual(both.rollout, { ...x64.rollout, platforms: linux })
  assert.deepEqual(both.badVersionPlatforms, { [version]: linux })
  assert.deepEqual(planBatchStatus({ ...restore, previous: both }), { changed: false, status: both })
  assert.deepEqual(original.rollout, { version, percent: 37, platforms: ['linux-x64'], extra: 'retain' })
})

test('a recovery never bypasses a different rollout, an active floor or the exemption for a withdrawn 0.2.27', () => {
  for (const previous of [
    { badVersions: ['0.2.27'] },
    { badVersions: ['0.2.27'], badVersionPlatforms: { '0.2.27': ['linux'] } },
    { minimumVersion: '0.2.28', minimumVersionPlatforms: ['linux-x64'] },
    { rollout: { version, percent: 12, platforms: ['linux'] } },
    { rollout: { version, percent: 30, platforms: desktops } },
    { rollout: { version: '1.0.1', percent: 100, platforms: ['linux'] } },
  ]) assert.throws(() => planBatchStatus({ ...restore, previous }), /撤回|最低版本|放量/)
  const previous = {
    minimumVersion: '0.2.28', minimumVersionPlatforms: desktops,
    badVersions: ['0.2.27'], badVersionPlatforms: { '0.2.27': ['linux-arm64'] },
  }
  const { status } = planBatchStatus({ ...restore, previous })
  assert.equal(status.minimumVersion, '0.2.28')
  assert.deepEqual(status.minimumVersionPlatforms, desktops)
  assert.deepEqual(status.badVersionPlatforms['0.2.27'], ['linux-arm64'])
})

test('changing just a platform minimum leaves a different active rollout untouched', () => {
  const previous = { ...signed, rollout: { version, percent: 13, platforms: ['linux'] } }
  const result = planBatchStatus({ ...request, previous, minimum, percent: undefined, platforms: ['mac'] })
  assert.deepEqual(result.status.rollout, previous.rollout)
  assert.deepEqual(result.status.minimumVersionPlatforms, ['mac'])
  assert.equal(result.status.minimumVersion, version)
})

test('a desktop root cannot be restored when any one of its package architectures would reject it', () => {
  for (const scope of ['mac-x64', 'mac-arm64', 'windows-x64', 'windows-arm64']) {
    const platforms = [scope.split('-')[0]]
    const bad = { badVersions: [restoreVersion], badVersionPlatforms: { [restoreVersion]: [scope] } }
    const required = { minimumVersion: version, minimumVersionPlatforms: [scope] }
    assert.throws(() => planBatchStatus({ ...restore, platforms, previous: bad }), /撤回/)
    assert.throws(() => planBatchStatus({ ...restore, platforms, previous: required }), /最低版本/)
  }
})

test('a restore version must be an installable downgrade and only belongs to withdrawal', () => {
  for (const candidate of [null, '', '0.2.28@linux', '0.2.21', '1.0.0', '1.0.1']) {
    assert.throws(() => planBatchStatus({ ...restore, restoreVersion: candidate }), /恢复/)
  }
  assert.throws(() => planBatchStatus({ ...request, restoreVersion }), /恢复/)
  assert.throws(() => planBatchStatus({ ...pause, restoreVersion }), /恢复/)
  assert.equal(planBatchStatus({ ...restore, restoreVersion: '0.2.22' }).changed, true)
  const previous = { ...signed, badVersions: [restoreVersion] }
  assert.deepEqual(planBatchStatus({ ...restore, previous, platforms: [] }), { changed: false, status: previous })
})

test('incident switches add only missing version and package pairs without dropping same-name or unknown rows', () => {
  const featuresOff = [
    { feature: 'future', additional: { opaque: true } },
    { feature: 'video-studio', versions: ['0.2.28'], platforms: ['windows'] },
    { feature: 'video-studio', versions: [version], platforms: ['linux-arm64'] },
    { feature: 'tray-release' },
  ]
  const previous = { ...signed, badVersions: [version], featuresOff }
  const input = { ...withdraw, platforms: linux, featuresOff: ['video-studio', 'tray-release', 'install:codexDesktop'] }
  const { changed, status } = planBatchStatus({ ...input, previous })
  assert.equal(changed, true)
  assert.deepEqual(status, { ...previous, featuresOff: [
    ...featuresOff,
    { feature: 'video-studio', versions: [version], platforms: ['linux-x64'] },
    { feature: 'install:codexDesktop', versions: [version], platforms: ['linux'] },
  ] })
  assert.equal(previous.featuresOff.length, 4)
  assert.deepEqual(planBatchStatus({ ...input, previous: status }), { changed: false, status })
  assert.deepEqual(planBatchStatus({ ...input, previous: status, platforms: ['linux-x64'] }), { changed: false, status })
})

test('unsupported signatures, malformed scopes and limits stop the plan before it can widen protection', () => {
  for (const previous of [
    { customSignature: 'unrecognized' },
    { badVersionPlatforms: { [version]: ['mac'] } },
    { badVersions: [version], badVersionPlatforms: { [version]: ['unknown'] } },
    { badVersions: [version], badVersionPlatforms: { [version]: [] } },
    { badVersions: Array.from({ length: 100 }, (_, index) => `0.4.${index}`) },
    { rollout: { version, percent: 20, platforms: ['other'] } },
    { minimumVersion: '0.2.28', minimumVersionPlatforms: ['unknown'] },
    { minimumVersionPlatforms: ['mac'] },
  ]) assert.throws(() => planBatchStatus({ ...withdraw, previous }))
  for (const previous of [
    { serviceSwitchesSignature: 'unverified' }, { switchesUpdatedAt: signed.updatedAt },
    { featuresOff: Array(32).fill({ feature: 'future' }) },
    { featuresOff: [{ feature: 'video-studio', platforms: ['bad'] }] },
  ]) assert.throws(() => planBatchStatus({ ...withdraw, previous, featuresOff: ['video-studio'] }))
})

test('malformed requests never become global or cross-site instructions', () => {
  for (const invalid of [
    { site: 'both' }, { site: 'api' }, { previous: null }, { previous: [] }, { previous: { site: 'api' } },
    { version: '1.0.0@mac' }, { version: '0.2.19' }, { mode: 'clear' }, { platforms: ['linux'] },
    { platforms: ['mac', 'linux-x64'] }, { platforms: ['mac', 'mac'] }, { platforms: ['windows', 'other'] },
    { featuresOff: 'video-studio' }, { featuresOff: ['video-studio@mac'] }, { featuresOff: ['future'] },
    { featuresOff: ['-video-studio'] }, { featuresOff: ['install:opencode'] }, { featuresOff: ['none'] },
    { percent: 0 }, { minimum },
  ]) assert.throws(() => planBatchStatus({ ...withdraw, ...invalid }))
  for (const percent of [-1, 101, 0.5, '20', undefined]) assert.throws(() => planBatchStatus({ ...request, percent }))
  assert.throws(() => planBatchStatus({ ...request, featuresOff: ['video-studio'] }))
  assert.throws(() => planBatchStatus({ ...pause, percent: 20 }))
  assert.throws(() => planBatchStatus({ ...pause, minimum }))
})

test('withdrawal leaves arbitrary unrelated JSON intact and is idempotent for every hit subset', () => {
  fc.assert(fc.property(fc.jsonValue(), fc.constantFrom(['windows'], ['mac'], desktops, ['linux-x64'], ['linux-arm64'], linux),
    (other, platforms) => {
      const previous = { ...signed, other, badVersions: ['0.2.25'] }
      const before = structuredClone(previous)
      const { status } = planBatchStatus({ ...withdraw, previous, platforms })
      assert.deepEqual(status.other, before.other)
      assert.deepEqual(previous, before)
      assert.deepEqual(status.badVersions, ['0.2.25', version])
      assert.deepEqual(status.badVersionPlatforms[version], platforms.length === 2 && platforms[0] === 'linux-x64' ? ['linux'] : platforms)
      const after = { ...status, ...signed }
      assert.deepEqual(planBatchStatus({ ...withdraw, previous: after, platforms }), { changed: false, status: after })
    }))
})

test('a new batch waits for the old one to reach 100 percent and all unaffected packages keep their effective percentage', () => {
  const packages = [
    { root: 'windows', names: ['windows', 'windows-x64'] },
    { root: 'mac', names: ['mac', 'mac-x64'] },
    { root: 'mac', names: ['mac', 'mac-arm64'] },
    { root: 'mac', names: ['mac', 'mac-x64', 'mac-arm64'] },
    { root: 'linux-x64', names: ['linux', 'linux-x64'] },
    { root: 'linux-arm64', names: ['linux', 'linux-arm64'] },
  ]
  const scopes = [...new Set(packages.flatMap((entry) => entry.names))]
  const affected = (rule, entry) => entry.names.some((name) => rule.platforms.includes(name))
  fc.assert(fc.property(fc.subarray(scopes, { minLength: 1 }),
    fc.constantFrom(['windows'], ['mac'], desktops, ['linux-x64'], ['linux-arm64'], linux),
    fc.constantFrom(0, 20, 100), fc.constantFrom(0, 20, 100),
    (oldScope, platforms, oldPercent, percent) => {
      const rollout = { version, platforms: oldScope, percent: oldPercent }
      const input = { ...request, platforms, percent, previous: { ...signed, rollout } }
      const outside = packages.some((entry) => !platforms.includes(entry.root) && affected(rollout, entry))
      const otherBatch = packages.some((entry) => desktops.includes(entry.root) !== desktops.includes(platforms[0]) && affected(rollout, entry))
      if (oldPercent < 100 && (otherBatch || (outside && oldPercent !== percent))) {
        assert.throws(() => planBatchStatus(input), /放量/)
        return
      }
      const { status } = planBatchStatus(input)
      for (const entry of packages) {
        // The outer preflight has already ruled out additional staging on the manifests.
        const before = affected(rollout, entry) ? oldPercent : 100
        const after = affected(status.rollout, entry) ? status.rollout.percent : 100
        assert.equal(after, platforms.includes(entry.root) ? percent : before)
      }
      assert.equal(planBatchStatus({ ...input, previous: status }).changed, false)
    }))
})
