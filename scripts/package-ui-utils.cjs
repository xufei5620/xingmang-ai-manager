const packageVersion = require('../package.json').version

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
 * 这一包默认开哪套界面（M1-26a 第 2 条）。没写明时看版本号：1.0 起是新界面，0.x 照旧是经典界面。
 * 正式发版的几条流程都不写 XINGMANG_UI，靠人记着加，忘了一处就会把经典界面当成 1.0 发给客户。
 * 写明的只认精确的 '1.0'（0.9.x 测试包用），其余任何拼写都直接拒掉。
 */
function resolvePackageUi(env = process.env, version = packageVersion) {
  const raw = env[PACKAGE_UI_ENV]
  if (raw === undefined || raw === '') return Number.parseInt(version, 10) >= 1 ? NEXT_PACKAGE_UI : DEFAULT_PACKAGE_UI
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
