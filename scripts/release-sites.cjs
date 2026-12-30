// 发布范围随提交一起审。单发历史站急修时，只在该热修分支把版本号加入 apiOnlyHotfixes。
// 触发参数、仓库变量、上次留下的产物都不能打开一个站。
const { compareReleaseVersions } = require('./update-release-utils.cjs')

const apiOnlyHotfixes = new Set([])

function releaseSites(version) {
  // 1.0 的预发布包同样不能进历史站。单独改急修名单也不能打开这条路。
  if (compareReleaseVersions(version, '1.0.0-0') >= 0) return ['xm']
  if (apiOnlyHotfixes.has(version)) return ['api']
  return ['xm', 'api']
}

function assertReleaseSite(site, version) {
  const sites = releaseSites(version)
  // 过去的双站调用可以不带 --site。只发一站时不猜。
  if (site === undefined && sites.length === 2) return
  if (!sites.includes(site)) {
    throw new Error(`${site || '未指定站点'} 未列入 ${version} 的发布范围`)
  }
}

function buildReleasePlan(version, platforms, archiveOnly = false) {
  if (!['all', 'both', 'windows', 'macos', 'linux'].includes(platforms)) throw new Error('发布平台不正确')
  const selected = releaseSites(version)
  // 清单备份、分批放量、撤回和回退都只认 x.y.z。预发布版真发出去就没有退路，所以在出包以前停下。
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('正式发布只收 1.0.0 这样的版本号，不能发预发布版')
  if (archiveOnly && (platforms !== 'both' || selected.length !== 2)) {
    throw new Error('只存档需要两个站的 Windows 和 macOS 四份清单，不能扩大本版的发布范围')
  }
  const sites = selected.filter(site => platforms !== 'linux' || site === 'xm')
  if (sites.length === 0) throw new Error('Linux 只支持星芒站，本次没有可发布的站')
  return {
    sites: sites.join(' '),
    developer_id: sites.includes('xm') && ['both', 'all', 'macos'].includes(platforms)
      && (compareReleaseVersions(version, '1.0.0-0') >= 0 || (archiveOnly && version === '0.2.28')),
    xm: sites.includes('xm'),
    api: sites.includes('api'),
    windows_matrix: JSON.stringify({
      include: sites.map(site => ({ site, artifact: site === 'xm' ? 'windows-release' : 'windows-release-api' })),
    }),
  }
}

if (require.main === module) {
  try {
    const { version } = require('../package.json')
    const plan = buildReleasePlan(version, process.env.PLATFORMS, process.env.ARCHIVE_ONLY === 'true')
    for (const [key, value] of Object.entries(plan)) console.log(`${key}=${value}`)
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exitCode = 1
  }
}

module.exports = { assertReleaseSite, buildReleasePlan }
