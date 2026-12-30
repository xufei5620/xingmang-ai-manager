const {
  resolveUpdateUrlForVersion,
  verifyRemoteFeed,
} = require('./update-release-utils.cjs')
const packageVersion = require('../package.json').version

// 0.2.27 起每一版出两套包（yoyo 2026-12-03 选「两包」），历史站那套在它自己的更新目录里。
// --site=api 复核的就是那个目录；带了 --site 就不看 XINGMANG_UPDATE_URL，免得一个留在环境里的地址
// 把两个站复核成同一个目录。不带 --site 时和分站以前一样。
const SITE_LABELS = { xm: '星芒站', api: '历史站' }

function resolveSite(rawArgs) {
  const argument = rawArgs.find((entry) => entry.startsWith('--site='))
  if (argument === undefined) return null
  const site = argument.slice('--site='.length)
  if (!Object.hasOwn(SITE_LABELS, site)) {
    const error = new Error(`不认识的站：${site}（只认 xm 或 api）`)
    error.code = 'PACKAGE_SITE_INVALID'
    throw error
  }
  return site
}

/** 复核哪个目录：命令行给的地址优先；带了 --site 就是那个站的目录；都没有才看 XINGMANG_UPDATE_URL。 */
function resolveVerifyTarget(rawArgs, env, version) {
  const explicitUrl = rawArgs.find((argument) => !argument.startsWith('--'))
  const site = resolveSite(rawArgs)
  if (rawArgs.includes('--developer-id')) {
    if (site !== 'xm' || explicitUrl || rawArgs.find(arg => arg.startsWith('--platform=')) !== '--platform=macos') {
      throw new Error('Mac 正式签名版只允许核对星芒站的专用更新目录')
    }
    return { site, baseUrl: new URL('developer-id/', resolveUpdateUrlForVersion(version, site)).href }
  }
  const baseUrl = explicitUrl
    || (site === null ? env.XINGMANG_UPDATE_URL : undefined)
    || resolveUpdateUrlForVersion(version, site ?? 'xm')
  return { site, baseUrl }
}

async function main(rawArgs, report) {
  const args = new Set(rawArgs)
  const platformArgument = rawArgs.find((argument) => argument.startsWith('--platform='))
  const platform = platformArgument?.slice('--platform='.length) || 'all'
  const { site, baseUrl } = resolveVerifyTarget(rawArgs, process.env, packageVersion)
  if (site !== null) report.prefix = `${SITE_LABELS[site]}：`
  const allowLocalHttp = args.has('--allow-local')
  const verifyAssets = !args.has('--metadata-only')
  const result = await verifyRemoteFeed({ baseUrl, allowLocalHttp, verifyAssets, platform })
  const passed = `更新源校验通过：${report.prefix}`
  if (platform === 'windows') {
    const scope = verifyAssets ? 'Windows 元数据与引用文件、blockmap' : 'Windows 元数据'
    console.log(`${passed}Windows v${result.metadata.version}（${scope}）`)
    return
  }
  if (result.linux) {
    const architectures = Object.keys(result.linux)
    const versions = architectures.map((arch) => `${arch} v${result.linux[arch].metadata.version}`).join('；')
    const scope = `Linux ${architectures.join(' 与 ')} 元数据${verifyAssets ? '、deb 安装包' : ''}`
    console.log(`${passed}Linux ${versions}（${scope}）`)
    return
  }
  if (platform === 'macos') {
    const scope = verifyAssets ? 'macOS 元数据、双架构引用文件与 ZIP blockmap' : 'macOS 元数据'
    console.log(`${passed}macOS v${result.mac.metadata.version}（${scope}）`)
    return
  }
  const scope = verifyAssets
    ? '双平台元数据与引用文件、Windows blockmap、macOS 双架构 ZIP blockmap'
    : '双平台元数据'
  console.log(`${passed}Windows v${result.metadata.version}；macOS v${result.mac.metadata.version}（${scope}）`)
}

if (require.main === module) {
  const report = { prefix: '' }
  main(process.argv.slice(2), report).catch((error) => {
    console.error(`更新源校验失败 [${error.code || 'UNKNOWN'}]：${report.prefix}${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { resolveVerifyTarget }
