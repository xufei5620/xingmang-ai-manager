const PACKAGE_UI_ENV = 'XINGMANG_UI'
const PACKAGE_UI_METADATA_KEY = 'xingmangUi'
const DEFAULT_PACKAGE_UI = 'classic'
const NEXT_PACKAGE_UI = '1.0'

function validationError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * 这一包默认开哪套界面（M1-26a 第 2 条，照 resolvePackageSite 写法）：
 * 默认不设或为空串返回 'classic'（不写 package.json 字段、不打 dist-panels/），
 * 仅精确等于 '1.0' 时打入 1.0 新界面，其余任何拼写都直接拒掉。
 */
function resolvePackageUi(env = process.env) {
  const raw = env[PACKAGE_UI_ENV]
  if (raw === undefined || raw === '') return DEFAULT_PACKAGE_UI
  if (raw === NEXT_PACKAGE_UI) return NEXT_PACKAGE_UI
  throw validationError('PACKAGE_UI_INVALID', `${PACKAGE_UI_ENV} 只接受精确的 1.0 或留空`)
}

module.exports = {
  DEFAULT_PACKAGE_UI,
  NEXT_PACKAGE_UI,
  PACKAGE_UI_ENV,
  PACKAGE_UI_METADATA_KEY,
  resolvePackageUi,
}
