// 出包作业里核对「这一套包是哪个站的」（yoyo 2026-12-03 选「两包」：0.2.27 起每一版出星芒站、历史站
// 两套包）。两套包只靠出包那一步的 XINGMANG_PACKAGE_SITE 分开，产物校验也照同一个变量算期望值：
// 它没传到时，出来的是两套一模一样的星芒站包，校验照样全绿。历史站的客户装上以后默认星芒账号、读星芒站
// 的更新目录，等于把他们整批迁走了。
//
// 所以出完包另外拆开看两处，期望值只从 --site 来，不读环境变量：
//   - resources/app-update.yml 的更新地址是这个站的目录（resolveUpdateUrlForVersion）；
//   - app.asar 里 package.json 的 xingmangPackageSite：历史站那套必须写 api，星芒站那套一个字都不写
//     （跟加开关以前的包一样，见 electron-builder.config.cjs），版本也得是这次出包的版本。
// publish 里还有一道（publish-guard.cjs --other-site 比两套的字节），这一道在出包作业里先拦，免得白传、
// 白批一套。
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')
const asar = require('@electron/asar')
const { normalizeUpdateBaseUrl, resolveUpdateUrlForVersion } = require('./update-release-utils.cjs')

class PackageSiteError extends Error {}

const SITE_LABELS = Object.freeze({ xm: '星芒站', api: '历史站' })

function siteLabel(site) {
  if (!Object.hasOwn(SITE_LABELS, site)) throw new PackageSiteError(`不认识的站：${site}（只认 xm 或 api）`)
  return SITE_LABELS[site]
}

function parseUpdateConfig(text, label) {
  let config
  try {
    config = YAML.parse(text, { maxAliasCount: 0, uniqueKeys: true })
  } catch {
    throw new PackageSiteError(`${label}那套包的 app-update.yml 读不懂`)
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new PackageSiteError(`${label}那套包的 app-update.yml 顶层不是对象`)
  }
  if (config.provider !== 'generic') {
    throw new PackageSiteError(`${label}那套包的 app-update.yml 不是 generic 更新源（读到 ${JSON.stringify(config.provider)}）`)
  }
  try {
    return normalizeUpdateBaseUrl(config.url)
  } catch {
    throw new PackageSiteError(`${label}那套包的更新地址读不懂（${JSON.stringify(config.url)}）`)
  }
}

function parsePackageJson(text, label) {
  let metadata
  try {
    metadata = JSON.parse(text)
  } catch {
    throw new PackageSiteError(`${label}那套包里的 package.json 读不懂`)
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new PackageSiteError(`${label}那套包里的 package.json 顶层不是对象`)
  }
  return metadata
}

/**
 * 只看文字、不碰文件，方便测试。站、版本是出包作业给的期望值；另外两个是从包里读出来的原文。
 */
function assertPackageSite({ site, version, channel, updateConfigText, packageJsonText }) {
  const label = siteLabel(site)
  if (channel !== undefined && (channel !== 'developer-id' || site !== 'xm')) {
    throw new PackageSiteError('只有星芒站的 Mac 包可以指定 developer-id 更新通道')
  }
  const base = normalizeUpdateBaseUrl(resolveUpdateUrlForVersion(version, site))
  const expectedUrl = channel === 'developer-id' ? new URL('developer-id/', base).href : base
  const actualUrl = parseUpdateConfig(updateConfigText, label)
  if (actualUrl !== expectedUrl) {
    throw new PackageSiteError(`这套包应该是${label}的，可包里的更新地址是 ${actualUrl}（${label}的是 ${expectedUrl}）。多半是出包时 XINGMANG_PACKAGE_SITE 没传到`)
  }
  const metadata = parsePackageJson(packageJsonText, label)
  if (metadata.version !== version) {
    throw new PackageSiteError(`${label}那套包里的版本是 ${JSON.stringify(metadata.version)}，这次出的是 ${version}`)
  }
  const hasMarker = Object.hasOwn(metadata, 'xingmangPackageSite')
  if (site === 'api' && metadata.xingmangPackageSite !== 'api') {
    throw new PackageSiteError(`这套包应该是历史站的，可包里没写历史站的标记（xingmangPackageSite 读到 ${hasMarker ? JSON.stringify(metadata.xingmangPackageSite) : '没有'}），客户装上会默认星芒账号`)
  }
  if (site === 'xm' && hasMarker) {
    throw new PackageSiteError(`星芒站那套包里不该有 xingmangPackageSite（读到 ${JSON.stringify(metadata.xingmangPackageSite)}）`)
  }
  return { label, updateUrl: actualUrl }
}

function readPackagedSiteFiles(resourcesDirectory) {
  const updateConfigText = fs.readFileSync(path.join(resourcesDirectory, 'app-update.yml'), 'utf8')
  const packageJsonText = asar.extractFile(path.join(resourcesDirectory, 'app.asar'), 'package.json').toString('utf8')
  return { updateConfigText, packageJsonText }
}

function parseArguments(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (!flag.startsWith('--') || value === undefined) throw new PackageSiteError(`参数不对：${flag}`)
    options[flag.slice(2)] = value
  }
  return options
}

function main(argv) {
  const options = parseArguments(argv)
  if (!options.site || !options.version || !options.resources) {
    throw new PackageSiteError('用法：verify-package-site.cjs --site xm|api --version <版本> --resources <包里的 resources 目录> [--channel developer-id]')
  }
  siteLabel(options.site)
  let files
  try {
    files = readPackagedSiteFiles(options.resources)
  } catch (error) {
    throw new PackageSiteError(`在 ${options.resources} 里读不到 app-update.yml 或 app.asar 里的 package.json：${error instanceof Error ? error.message : String(error)}`)
  }
  const { label, updateUrl } = assertPackageSite({ site: options.site, version: options.version, channel: options.channel, ...files })
  console.log(`确认是${label}那套包：更新地址 ${updateUrl}，版本 ${options.version}`)
}

if (require.main === module) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    if (process.argv.includes('--channel')) {
      console.error('::error::核对更新包站点、版本和更新通道失败')
      process.exit(1)
    }
    const known = error instanceof PackageSiteError || error?.name === 'ReleaseValidationError'
    console.error(`::error::${known ? error.message : '核对是哪个站的包时脚本自身出错，看上面的日志'}`)
    if (!known) console.error(error)
    process.exit(1)
  }
}

module.exports = { PackageSiteError, assertPackageSite, readPackagedSiteFiles }
