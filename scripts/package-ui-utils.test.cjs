const assert = require('node:assert/strict')
const test = require('node:test')
const {
  DEFAULT_PACKAGE_UI,
  NEXT_PACKAGE_UI,
  PACKAGE_UI_ENV,
  PACKAGE_UI_METADATA_KEY,
  resolvePackageUi,
} = require('./package-ui-utils.cjs')

test('resolvePackageUi returns classic by default and accepts only exact 1.0', () => {
  assert.equal(PACKAGE_UI_ENV, 'XINGMANG_UI')
  assert.equal(PACKAGE_UI_METADATA_KEY, 'xingmangUi')
  assert.equal(DEFAULT_PACKAGE_UI, 'classic')
  assert.equal(NEXT_PACKAGE_UI, '1.0')
  assert.equal(resolvePackageUi({}), 'classic')
  assert.equal(resolvePackageUi({ XINGMANG_UI: undefined }), 'classic')
  assert.equal(resolvePackageUi({ XINGMANG_UI: '' }), 'classic')
  assert.equal(resolvePackageUi({ XINGMANG_UI: '1.0' }), '1.0')
})

test('resolvePackageUi rejects unknown or padded UI flags before packaging', () => {
  for (const value of ['2.0', '1', 'classic', ' 1.0', '1.0 ', 'v1.0', 'true']) {
    assert.throws(() => resolvePackageUi({ XINGMANG_UI: value }), {
      code: 'PACKAGE_UI_INVALID',
      message: /XINGMANG_UI 只接受精确的 1\.0 或留空/,
    })
  }
})
