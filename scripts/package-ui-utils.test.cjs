const assert = require('node:assert/strict')
const test = require('node:test')
const {
  DEFAULT_PACKAGE_UI,
  NEXT_PACKAGE_UI,
  PACKAGE_UI_ENV,
  PACKAGE_UI_METADATA_KEY,
  resolvePackageUi,
} = require('./package-ui-utils.cjs')

test('a 0.x package stays classic unless the 1.0 interface is asked for by its exact name', () => {
  assert.equal(PACKAGE_UI_ENV, 'XINGMANG_UI')
  assert.equal(PACKAGE_UI_METADATA_KEY, 'xingmangUi')
  assert.equal(DEFAULT_PACKAGE_UI, 'classic')
  assert.equal(NEXT_PACKAGE_UI, '1.0')
  for (const version of ['0.2.27', '0.2.28', '0.9.55']) {
    assert.equal(resolvePackageUi({}, version), 'classic')
    assert.equal(resolvePackageUi({ XINGMANG_UI: undefined }, version), 'classic')
    assert.equal(resolvePackageUi({ XINGMANG_UI: '' }, version), 'classic')
    assert.equal(resolvePackageUi({ XINGMANG_UI: '1.0' }, version), '1.0')
  }
})

test('from 1.0.0 on every package opens the 1.0 interface without anyone having to ask for it', () => {
  for (const version of ['1.0.0', '1.0.1', '1.12.0', '2.0.0', '10.0.0']) {
    assert.equal(resolvePackageUi({}, version), '1.0')
    assert.equal(resolvePackageUi({ XINGMANG_UI: '' }, version), '1.0')
  }
  // The packaging scripts pass no version: they mean the one in package.json.
  assert.equal(resolvePackageUi({}), resolvePackageUi({}, require('../package.json').version))
})

test('resolvePackageUi rejects unknown or padded UI flags before packaging', () => {
  for (const value of ['2.0', '1', 'classic', ' 1.0', '1.0 ', 'v1.0', 'true']) {
    assert.throws(() => resolvePackageUi({ XINGMANG_UI: value }, '1.0.0'), {
      code: 'PACKAGE_UI_INVALID',
      message: /XINGMANG_UI 只接受精确的 1\.0 或留空/,
    })
  }
})
