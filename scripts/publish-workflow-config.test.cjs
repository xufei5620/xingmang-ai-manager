const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const YAML = require('yaml')

const root = path.resolve(__dirname, '..')
const workflowPath = path.join(root, '.github', 'workflows', 'publish-release.yml')
const source = fs.readFileSync(workflowPath, 'utf8')
const workflow = YAML.parse(source)
const windowsJob = workflow.jobs['windows-build']
const macosJob = workflow.jobs['macos-build']
const linuxChecksJob = workflow.jobs['linux-checks']
const linuxBrowserJob = workflow.jobs['linux-renderer-v2-browser']
const linuxBuildJob = workflow.jobs['linux-build']
const publishJob = workflow.jobs.publish
const buildJobs = [windowsJob, macosJob]
const allJobs = Object.values(workflow.jobs)
const { UPDATE_MANIFEST_NAMES } = require('./update-release-utils.cjs')
const { buildReleasePlan } = require('./release-sites.cjs')
const MANIFEST_LOOP = `for manifest in ${UPDATE_MANIFEST_NAMES.join(' ')}; do`

// 已有发布凭据保留；COS 两个可选凭据只在打开镜像开关后使用。
// 名字与发布配置文档必须字字相同，否则只会得到 403 或空取值。
const RELEASE_SECRET_NAMES = [
  'COS_SECRET_ID',
  'COS_SECRET_KEY',
  'CSC_NAME',
  'R2_ACCESS_KEY_ID',
  'R2_ACCOUNT_ID',
  'R2_BUCKET',
  'R2_SECRET_ACCESS_KEY',
  // Sentry 组织令牌（2026-10-28 加，G06），放在 sentry 环境，不在 release。缺了它只是这一版
  // 的对照表不传，发版照常。
  'SENTRY_AUTH_TOKEN',
  'XINGMANG_MAC_DEVELOPER_ID_P12_BASE64',
  'XINGMANG_MAC_DEVELOPER_ID_P12_PASSWORD',
  'XINGMANG_MAC_DEVELOPER_ID_TEAM_ID',
  'XINGMANG_MAC_NOTARY_ISSUER_ID',
  'XINGMANG_MAC_NOTARY_KEY_BASE64',
  'XINGMANG_MAC_NOTARY_KEY_ID',
  'XINGMANG_MAC_SIGNING_P12_BASE64',
  'XINGMANG_MAC_SIGNING_P12_PASSWORD',
  'XINGMANG_MAC_SIGNING_SHA256',
  // 更新包签名私钥（2026-09-25 加）。产品所有者照 docs/RELEASING.md「更新包签名」
  // 在自己电脑上生成、加进 release 环境；缺了它 Windows 发布会在上传前失败。
  'XINGMANG_UPDATE_SIGNING_KEY',
]

function stepIndex(job, pattern) {
  return job.steps.findIndex((step) => pattern.test(`${step.name || ''}\n${step.run || ''}`))
}

function referencedSecretNames() {
  const names = new Set()
  for (const match of source.matchAll(/secrets\.([A-Za-z0-9_]+)/g)) names.add(match[1])
  return [...names].sort()
}

test('the manifests are published last, after the installers are proven downloadable', () => {
  // latest.yml 是客户端用来判断「有没有新版本」的清单。它先落地，用户就会在安装包
  // 还没传完时被告知有新版本，点下载拿到 404。所以这三步的先后是发布正确性的一部分，
  // 不是风格问题：先传安装包与 blockmap，确认它们能从客户会用的地址下载且字节一致，
  // 最后才覆盖清单。
  const payload = stepIndex(publishJob, /Upload the installers and their blockmaps/)
  const verify = stepIndex(publishJob, /Verify the uploaded files are downloadable/)
  const manifest = stepIndex(publishJob, /Publish the update manifests/)
  const feed = stepIndex(publishJob, /update:verify-feed/)
  assert.ok(payload >= 0 && verify > payload, '下载校验必须排在安装包上传之后')
  assert.ok(manifest > verify, '清单必须排在下载校验之后')
  assert.ok(feed > manifest, '端到端复核必须排在清单发布之后')

  // 清单只能由那一步动。别的步骤顺手 cp 一次 latest.yml，上面那道顺序就形同虚设。
  // 每个平台的每份清单（Linux 两个架构各一份）都受这条约束。
  const touchingManifest = publishJob.steps.filter((step) => {
    const script = String(step.run || '')
    return /aws s3 cp/.test(script) && /latest(?:-[a-z0-9-]+)?\.yml/.test(script)
  })
  assert.equal(touchingManifest.length, 1)
  assert.match(String(touchingManifest[0].name), /Publish the update manifests/)
  // 备份与覆盖两圈都要列全 update-release-utils.cjs 登记的清单，漏一个就是那个平台
  // 没有备份可退、或者新清单根本没发出去。
  const loops = String(touchingManifest[0].run).split(MANIFEST_LOOP).length - 1
  assert.equal(loops, 2, `清单那一步的两圈都必须是「${MANIFEST_LOOP}」`)
})

test('every platform gets its published feed re-verified end to end', () => {
  // 只复核 Windows 那一半的话，一次传坏的 latest-mac.yml 要等客户点更新才暴露。
  // 0.2.27 起 Windows、macOS 两个站各一份，各复核各的目录；Linux 只有星芒站那套。
  const feeds = publishJob.steps.filter((step) => /update:verify-feed/.test(String(step.run || '')))
  assert.deepEqual(
    feeds.map((step) => String(step.run).trim()),
    [
      'npm run update:verify-feed -- --platform=windows --site=xm',
      'npm run update:verify-feed -- --platform=windows --site=api',
      'npm run update:verify-feed -- --platform=macos --site=xm',
      'npm run update:verify-feed -- --platform=macos --site=xm --developer-id',
      'npm run update:verify-feed -- --platform=macos --site=api',
      'npm run update:verify-feed -- --platform=linux --site=xm',
    ],
  )
  assert.equal(feeds[3].if, "${{ steps.feed.outputs.developer_id == 'true' }}")
  for (const [index, platform, site] of [[0, 'windows', 'xm'], [1, 'windows', 'api'], [2, 'macos', 'xm'], [4, 'macos', 'api']]) {
    assert.equal(feeds[index].if, `\${{ needs.${platform}-build.result == 'success' && needs.release-tag.outputs.${site} == 'true' }}`)
  }
  // Linux 只在开关打开、这次真的发了 Linux 时复核；关着时线上没有 Linux 清单，复核
  // 必然 404。
  assert.equal(feeds[5].if, "${{ vars.XINGMANG_PUBLISH_LINUX == 'true' && needs.linux-build.result == 'success' && needs.release-tag.outputs.xm == 'true' }}")
})

test('uploading is gated on the release environment, which is where the owner approves', () => {
  // RELEASING.md 要求「上传文件、修改 R2 或切换线上 latest.yml 必须获得产品所有者
  // 针对当前版本的明确发布授权」。这条工作流把那道授权实现为 release 环境的
  // required reviewers：批准的就是这一次运行、这一个版本。少了这一行，凭据会对
  // 任意分支可见，而 workflow_dispatch 允许指定任意 ref。
  assert.equal(publishJob.environment, 'release')
  assert.equal(publishJob.permissions.contents, 'write')
  assert.equal(workflow.permissions.contents, 'read')
  assert.deepEqual(Object.keys(workflow.permissions), ['contents'])
})

test('the workflow reads exactly the secrets the owner was told to create', () => {
  assert.deepEqual(referencedSecretNames(), RELEASE_SECRET_NAMES)
})

test('COS synchronization runs as its own job after an approved publish and keeps its credentials in one opt-in step', () => {
  // 0.2.15 的 709 MB 往 COS 上海传了一个多小时，塞在 60 分钟的 publish 里传不完。
  // 单独成作业才有足够的时间，失败了也能只重跑它，不用再批一次、不再碰 R2。
  const cosJob = workflow.jobs['cos-sync']
  assert.equal(stepIndex(publishJob, /Tencent COS|sync-manager-release-cos/), -1)
  assert.deepEqual(cosJob.needs, ['publish', 'windows-build', 'macos-build', 'linux-build'])
  // 只认 publish 成功：那一下 Approve 放行的就是这一版。
  const runs = (publish, vars = { XINGMANG_COS_SYNC_ENABLED: 'true' }) => evaluateCondition(cosJob.if, {
    needs: { publish, 'windows-build': 'success', 'macos-build': 'skipped' },
    vars,
  })
  assert.equal(runs('success'), true)
  for (const result of ['failure', 'skipped', 'cancelled']) assert.equal(runs(result), false, result)
  for (const vars of [{}, { XINGMANG_COS_SYNC_ENABLED: 'false' }, { XINGMANG_COS_SYNC_ENABLED: '' }]) {
    assert.equal(runs('success', vars), false, JSON.stringify(vars))
  }
  // 挂 cos-sync 而不是 release：不多一次批准，也拿不到 R2 和证书。
  assert.equal(cosJob.environment, 'cos-sync')
  assert.equal(cosJob.permissions, undefined)
  assert.doesNotMatch(YAML.stringify(cosJob), /aws s3|R2_|XINGMANG_MAC_SIGNING|CSC_NAME|gh release/)
  // 和手动导入共用一个组（两边都写 xingmang/latest.json），不进 update-feed。
  assert.deepEqual(cosJob.concurrency, { group: 'cos-manager-publish', 'cancel-in-progress': false })
  // GitHub 托管的作业最长 6 小时。
  assert.ok(cosJob['timeout-minutes'] >= 300 && cosJob['timeout-minutes'] < 360, String(cosJob['timeout-minutes']))
  // COS 作业自己核对站点，下载时还要核对各平台结果，产物名称和目录必须与 publish 完全一致。
  const downloads = (job) => job.steps.filter((step) => /actions\/download-artifact@/.test(String(step.uses || '')))
  const [publishWindows, publishMacos, publishDeveloper, publishLinux] = downloads(publishJob)
  const [cosWindows, cosMacos, cosDeveloper, cosLinux, ...extra] = downloads(cosJob)
  assert.deepEqual(extra, [])
  assert.match(cosJob.if, /needs\.publish\.outputs\.xm == 'true'/)
  assert.deepEqual(cosWindows, { ...publishWindows, if: publishWindows.if.replace(" && needs.release-tag.outputs.xm == 'true'", '') })
  assert.deepEqual(cosMacos, { ...publishMacos, if: "${{ needs.macos-build.result == 'success' && needs.publish.outputs.developer_id == 'false' }}" })
  assert.deepEqual(cosDeveloper, {
    ...publishDeveloper,
    if: "${{ needs.macos-build.result == 'success' && needs.publish.outputs.developer_id == 'true' }}",
    with: { ...publishDeveloper.with, path: 'release-artifacts' },
  })
  // Linux 要看仓库开关，cos-sync 却可能排队几个小时、重跑时几天后才开始，那时开关可能
  // 已经打开：照开关下载，就会把这次没发的 Linux 包同步出去。所以照 publish 当时实际
  // 下没下来决定。
  assert.deepEqual(cosLinux.with, publishLinux.with)
  assert.equal(publishLinux.id, 'linux-artifacts')
  assert.equal(publishJob.outputs.linux, "${{ steps.linux-artifacts.outcome == 'success' }}")
  assert.equal(cosLinux.if, "${{ needs.publish.outputs.linux == 'true' }}")
  assert.doesNotMatch(YAML.stringify(cosJob), /XINGMANG_PUBLISH_LINUX/)
  assert.equal(cosJob.env.PACKAGE_VERSION, publishJob.env.PACKAGE_VERSION)
  const index = stepIndex(cosJob, /Synchronize the successful release to Tencent COS/)
  assert.ok(index > Math.max(...downloads(cosJob).map((step) => cosJob.steps.indexOf(step))))
  assert.equal(cosJob.steps[index].if, undefined)
  assert.equal(cosJob.steps[index].run, 'node scripts/sync-manager-release-cos.cjs --directory release-artifacts --version "$PACKAGE_VERSION"')
  assert.deepEqual(cosJob.steps[index].env, {
    EXPECTED_MAC_SHA256: '${{ needs.publish.outputs.xm_developer_id_sha256 }}',
    COS_BUCKET: "${{ vars.COS_BUCKET || 'xingmang-downloads-1342302199' }}",
    COS_REGION: "${{ vars.COS_REGION || 'ap-shanghai' }}",
    COS_SECRET_ID: '${{ secrets.COS_SECRET_ID }}',
    COS_SECRET_KEY: '${{ secrets.COS_SECRET_KEY }}',
    XINGMANG_COS_MULTIPART_ENABLED: "${{ vars.XINGMANG_COS_MULTIPART_ENABLED || 'false' }}",
    XINGMANG_COS_MULTIPART_CONCURRENCY: "${{ vars.XINGMANG_COS_MULTIPART_CONCURRENCY || '8' }}",
    XINGMANG_COS_ACCELERATE: "${{ vars.XINGMANG_COS_ACCELERATE || 'false' }}",
  })
  const historyJob = workflow.jobs['cos-sync-api']
  const historyIndex = stepIndex(historyJob, /Synchronize the history site set to Tencent COS/)
  const readers = allJobs.flatMap((job) => job.steps)
    .filter((step) => /secrets\.COS_SECRET_(?:ID|KEY)/.test(YAML.stringify(step)))
  assert.deepEqual(readers, [cosJob.steps[index], historyJob.steps[historyIndex]])
  for (const job of [cosJob, historyJob, publishJob]) {
    assert.equal(job.env.COS_SECRET_ID, undefined)
    assert.equal(job.env.COS_SECRET_KEY, undefined)
  }
  assert.equal(workflow.on.release, undefined)
})

test('the history site set reaches COS in its own job, directory and index, exactly as publish shipped it', () => {
  // 0.2.27 起每版出两套包、安装文件同名：历史站那套传进 xingmang/api/、写 xingmang/api/latest.json，
  // 教程站 docs-sub 读那一份。跟 cos-sync 同时跑，一套慢了、断了不拖另一套，也各自单独重跑。
  const cosJob = workflow.jobs['cos-sync']
  const historyJob = workflow.jobs['cos-sync-api']
  assert.deepEqual(historyJob.needs, cosJob.needs)
  const runs = (publish, builds, vars = { XINGMANG_COS_SYNC_ENABLED: 'true' }) => evaluateCondition(historyJob.if, {
    needs: { publish, ...builds },
    vars,
  })
  const both = { 'windows-build': 'success', 'macos-build': 'success', 'linux-build': 'skipped' }
  assert.equal(runs('success', both), true)
  assert.equal(runs('success', { ...both, 'macos-build': 'skipped' }), true)
  assert.equal(runs('success', { ...both, 'windows-build': 'skipped' }), true)
  // 历史站那套没有 Linux：只发 Linux 时没有东西可传。
  assert.equal(runs('success', { 'windows-build': 'skipped', 'macos-build': 'skipped', 'linux-build': 'success' }), false)
  for (const result of ['failure', 'skipped', 'cancelled']) assert.equal(runs(result, both), false, result)
  for (const vars of [{}, { XINGMANG_COS_SYNC_ENABLED: 'false' }]) assert.equal(runs('success', both, vars), false, JSON.stringify(vars))
  assert.equal(historyJob.environment, 'cos-sync')
  assert.equal(historyJob.permissions, undefined)
  assert.doesNotMatch(YAML.stringify(historyJob), /aws s3|R2_|XINGMANG_MAC_SIGNING|CSC_NAME|gh release|XINGMANG_PUBLISH_LINUX/)
  // 自己一个并发组：手动导入只写星芒站那份清单，跟它没有要排队的东西。
  assert.deepEqual(historyJob.concurrency, { group: 'cos-manager-publish-api', 'cancel-in-progress': false })
  assert.notEqual(historyJob.concurrency.group, cosJob.concurrency.group)
  assert.equal(historyJob['timeout-minutes'], cosJob['timeout-minutes'])
  assert.equal(historyJob.env.PACKAGE_VERSION, cosJob.env.PACKAGE_VERSION)
  // 下的就是 publish 传、逐字节复核过的那两份历史站产物，不多不少。
  const downloads = (job) => job.steps.filter((step) => /actions\/download-artifact@/.test(String(step.uses || '')))
  const publishHistory = downloads(publishJob).filter((step) => step.with.path === 'release-artifacts-api')
  assert.equal(publishHistory.length, 2)
  assert.match(historyJob.if, /needs\.publish\.outputs\.api == 'true'/)
  assert.deepEqual(downloads(historyJob), publishHistory.map(step => ({
    ...step, if: step.if.replace(" && needs.release-tag.outputs.api == 'true'", ''),
  })))
  const index = stepIndex(historyJob, /Synchronize the history site set to Tencent COS/)
  assert.ok(index > Math.max(...downloads(historyJob).map((step) => historyJob.steps.indexOf(step))))
  assert.equal(historyJob.steps[index].if, undefined)
  assert.equal(historyJob.steps[index].run,
    'node scripts/sync-manager-release-cos.cjs --directory release-artifacts-api --version "$PACKAGE_VERSION" --site api')
  const cosIndex = stepIndex(cosJob, /Synchronize the successful release to Tencent COS/)
  const { EXPECTED_MAC_SHA256, ...shared } = cosJob.steps[cosIndex].env
  assert.equal(EXPECTED_MAC_SHA256, '${{ needs.publish.outputs.xm_developer_id_sha256 }}')
  assert.deepEqual(historyJob.steps[index].env, shared)
  // 星芒站那份照旧不带 --site：同一个脚本缺省就是星芒站，docs-new 读的那份清单一点不变。
  assert.doesNotMatch(cosJob.steps[cosIndex].run, /--site/)
})

test('provenance is attested for exactly what an approved publish shipped, by a job that installs nothing', () => {
  // G21：出处证明排在 publish 之后，只证明真发出去的那一批；失败了客户照常更新，单独重跑它就行。
  const attestJob = workflow.jobs.attest
  const cosJob = workflow.jobs['cos-sync']
  assert.deepEqual(attestJob.needs, ['publish', 'windows-build', 'macos-build', 'linux-build'])
  const runs = (publish) => evaluateCondition(attestJob.if, {
    needs: { publish, 'windows-build': 'success', 'macos-build': 'skipped', 'linux-build': 'skipped' },
  })
  assert.equal(runs('success'), true)
  for (const result of ['failure', 'skipped', 'cancelled']) assert.equal(runs(result), false, result)
  // 不挂环境、不读 secret：挂 release 每次发版就要多批一次，读得到 secret 它就不只能签证明了。
  assert.equal(attestJob.environment, undefined)
  assert.doesNotMatch(YAML.stringify(attestJob), /secrets\.|aws s3|gh release/)
  assert.deepEqual(attestJob.permissions, { contents: 'read', 'id-token': 'write', attestations: 'write' })
  // 签证明的身份令牌只有它拿得到。publish 要 npm ci，放在那里任何一个第三方包都能拿它冒签。
  const minters = Object.entries(workflow.jobs)
    .filter(([, job]) => job.permissions?.['id-token'] !== undefined || job.permissions?.attestations !== undefined)
    .map(([id]) => id)
  assert.deepEqual(minters, ['attest'])
  // 不装依赖、不跑仓库里的脚本：只有下载产物、列文件和 GitHub 官方的 attest。
  for (const step of attestJob.steps) {
    if (step.uses) assert.match(step.uses, /^actions\/(?:download-artifact|attest)@[0-9a-f]{40}$/, step.uses)
    for (const line of commandLines(step.run)) assert.doesNotMatch(line, /^\s*(?:npm|npx|yarn|pnpm|corepack|node)\b/, line)
  }
  // 星芒站那套下哪几个平台的产物和 cos-sync 一字不差，也就和 publish 实际发的一致：Linux 照 publish
  // 当时实际下没下，不看开关。历史站那套（0.2.27 起）和 publish 下的那两份一字不差，排在后面。
  const downloads = (job) => job.steps.filter((step) => /actions\/download-artifact@/.test(String(step.uses || '')))
  const publishHistory = downloads(publishJob).filter((step) => step.with.path === 'release-artifacts-api')
  assert.equal(publishHistory.length, 2)
  const [windows, macos, developer, linux] = downloads(cosJob)
  const xm = [windows, macos].map(step => ({
    ...step, if: step.if.replace(" && needs.publish.outputs.developer_id == 'false'", '').replace(' }}', " && needs.publish.outputs.xm == 'true' }}"),
  }))
  const api = publishHistory.map(step => ({
    ...step, if: step.if.replace('needs.release-tag.outputs.api', 'needs.publish.outputs.api'),
  }))
  assert.deepEqual(downloads(attestJob), [...xm, linux, ...api, {
    ...developer, if: "${{ needs.publish.outputs.developer_id == 'true' }}",
    with: { ...developer.with, path: 'release-artifacts-developer-id' },
  }])
  assert.doesNotMatch(YAML.stringify(attestJob), /XINGMANG_PUBLISH_LINUX/)
  // 签的是 publish 上传、逐字节复核过的那组安装包（blockmap 只是增量下载的索引，不签）。两套包的文件
  // 同名，分两份证明签。
  const attests = attestJob.steps.filter((step) => /^actions\/attest@/.test(String(step.uses || '')))
  assert.equal(attests.length, 3)
  for (const attest of attests) {
    assert.ok(attestJob.steps.indexOf(attest) > Math.max(...downloads(attestJob).map((step) => attestJob.steps.indexOf(step))))
  }
  const subjectsOf = (step) => String(step.with['subject-path']).trim().split('\n').map((line) => line.trim())
  const upload = publishJob.steps.find((step) => /Upload the installers and their blockmaps/.test(step.name || ''))
  const uploaded = /for file in ([^;]+); do/.exec(upload.run)[1].trim().split(/\s+/)
    .filter((pattern) => !pattern.endsWith('.blockmap'))
    .map((pattern) => pattern.replace(/^"\$dir"\//, ''))
  assert.deepEqual(uploaded, ['*Setup.exe', '*.dmg', '*.zip', '*.deb'])
  const subjects = subjectsOf(attests[0])
  assert.deepEqual(subjects, uploaded.map((pattern) => `release-artifacts/${pattern}`))
  assert.equal(attests[0].if, "${{ needs.publish.outputs.xm == 'true' }}")
  // 历史站那套没有 Linux；只发 Linux 时没有它。
  const historySubjects = subjectsOf(attests[1])
  assert.deepEqual(historySubjects, uploaded.filter((pattern) => pattern !== '*.deb').map((pattern) => `release-artifacts-api/${pattern}`))
  assert.equal(attests[1].if, "${{ needs.publish.outputs.api == 'true' && (needs.windows-build.result == 'success' || needs.macos-build.result == 'success') }}")
  const listing = attestJob.steps.find((step) => /List what gets a provenance attestation/.test(step.name || ''))
  assert.ok(attestJob.steps.indexOf(listing) < attestJob.steps.indexOf(attests[0]))
  const listed = String(listing.run).split('\n').map((line) => line.trim())
  assert.ok(listed.includes(`files=(${subjects.join(' ')})`))
  assert.ok(listed.includes(`api_files=(${historySubjects.join(' ')})`))
  assert.equal(attests[2].if, "${{ needs.publish.outputs.developer_id == 'true' }}")
  const developerSubjects = subjectsOf(attests[2])
  assert.deepEqual(developerSubjects, uploaded.filter(pattern => pattern === '*.dmg' || pattern === '*.zip')
    .map(pattern => `release-artifacts-developer-id/${pattern}`))
  assert.ok(listed.includes(`developer_files=(${developerSubjects.join(' ')})`))
  // 只签证明，不碰仓库：写不了 tag 和 Release，也不进写更新目录的并发组。
  assert.equal(attestJob.permissions.contents, 'read')
  assert.equal(attestJob.concurrency, undefined)
  // GitHub 托管的签名服务慢也就几十秒，不该占着机器等上一个小时。
  assert.ok(attestJob['timeout-minutes'] <= 15, String(attestJob['timeout-minutes']))
})

test('source maps reach Sentry only for what an approved publish shipped, from a job that holds nothing else', () => {
  // G06：对照表随出包作业各自留一份，发版通过以后由单独的作业传给 Sentry。
  const sentryJob = workflow.jobs['sentry-sourcemaps']
  const attestJob = workflow.jobs.attest
  assert.deepEqual(sentryJob.needs, ['publish', 'windows-build', 'macos-build', 'linux-build'])
  assert.equal(sentryJob.if, attestJob.if.replace(' }}', " && needs.publish.outputs.xm == 'true' }}"))
  // 令牌在 sentry 环境（只放 main、不设批准），不在 release：不多一次批准，也拿不到 R2、证书和签名私钥。
  assert.equal(sentryJob.environment, 'sentry')
  assert.deepEqual(sentryJob.permissions, { contents: 'read' })
  const text = YAML.stringify(sentryJob)
  assert.deepEqual([...new Set([...text.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]))], ['SENTRY_AUTH_TOKEN'])
  assert.doesNotMatch(text, /npm (?:ci|install)|npx |aws s3|gh release|R2_|XINGMANG_MAC_SIGNING/)
  assert.equal(sentryJob.concurrency, undefined)
  assert.ok(sentryJob['timeout-minutes'] <= 30, String(sentryJob['timeout-minutes']))
  for (const step of sentryJob.steps) {
    if (step.uses) assert.match(step.uses, /^actions\/(?:checkout|setup-node|download-artifact)@[0-9a-f]{40}$/, step.uses)
    if (/actions\/checkout@/.test(String(step.uses || ''))) assert.equal(step.with['persist-credentials'], false)
  }
  // 令牌没放进去时整个作业只提醒、不变红；放进去以后每一步都要跑。
  const token = sentryJob.steps[0]
  assert.equal(token.id, 'token')
  assert.match(token.run, /::warning::/)
  assert.doesNotMatch(token.run, /echo "\$SENTRY_AUTH_TOKEN|exit 1/)
  for (const step of sentryJob.steps.slice(1)) assert.match(String(step.if), /steps\.token\.outputs\.configured == 'true'/)

  // 下哪几份照 publish 实际发了什么：Windows / macOS 看出包结果，Linux 看 publish 当时下没下，两种芯片各一份。
  const downloads = sentryJob.steps.filter((step) => /actions\/download-artifact@/.test(String(step.uses || '')))
  assert.deepEqual(downloads.map((step) => [step.with.name, step.with.path]), [
    ['sourcemaps-windows-${{ needs.windows-build.outputs.version }}', 'sourcemaps/windows'],
    ['sourcemaps-macos-${{ needs.macos-build.outputs.version }}', 'sourcemaps/macos'],
    ['sourcemaps-linux-x64-${{ needs.linux-build.outputs.version }}', 'sourcemaps/linux-x64'],
    ['sourcemaps-linux-arm64-${{ needs.linux-build.outputs.version }}', 'sourcemaps/linux-arm64'],
  ])
  assert.match(downloads[0].if, /needs\.windows-build\.result == 'success'/)
  assert.match(downloads[1].if, /needs\.macos-build\.result == 'success'/)
  for (const step of downloads.slice(2)) assert.match(step.if, /needs\.publish\.outputs\.linux == 'true'/)
  assert.doesNotMatch(text, /XINGMANG_PUBLISH_LINUX/)
  // 下载目录的名字就是上传脚本认的那几种（每种对应哪些 dist 在脚本里）。
  const { BUILDS } = require('./sentry-sourcemaps.cjs')
  assert.deepEqual(downloads.map((step) => step.with.path.replace('sourcemaps/', '')).sort(), [...BUILDS.keys()].sort())

  // 每个出包作业都把自己编译出来的那份对照表单独存一个 artifact，名字和上面下载的一致；不混进安装包那个。
  const uploadsOf = (job) => job.steps.filter((step) => /actions\/upload-artifact@/.test(String(step.uses || '')))
  for (const [job, name] of [
    [windowsJob, 'sourcemaps-windows-${{ steps.metadata.outputs.version }}'],
    [macosJob, 'sourcemaps-macos-${{ steps.metadata.outputs.version }}'],
    [linuxBuildJob, 'sourcemaps-linux-${{ matrix.arch }}-${{ steps.metadata.outputs.version }}'],
  ]) {
    const maps = uploadsOf(job).filter((step) => step.with.path === 'dist-sourcemaps/')
    assert.deepEqual(maps.map((step) => step.with.name), [name])
    assert.equal(maps[0].with['if-no-files-found'], 'error')
    for (const step of uploadsOf(job)) {
      if (step !== maps[0]) assert.doesNotMatch(String(step.with.path), /sourcemaps|\.map\b/)
    }
  }

  // sentry-cli 按版本和 SHA-256 钉死，先核对再给执行权限；令牌只交给上传那一步。
  const install = sentryJob.steps.find((step) => /Install the pinned sentry-cli/.test(step.name || ''))
  assert.match(sentryJob.env.SENTRY_CLI_SHA256, /^[0-9a-f]{64}$/)
  assert.match(sentryJob.env.SENTRY_CLI_VERSION, /^\d+\.\d+\.\d+$/)
  const lines = commandLines(install.run)
  assert.ok(lines.findIndex((line) => /sha256sum --check --strict/.test(line)) < lines.findIndex((line) => /chmod \+x/.test(line)))
  assert.match(install.run, /https:\/\/github\.com\/getsentry\/sentry-cli\/releases\/download\/\$SENTRY_CLI_VERSION\//)
  assert.equal(install.env, undefined)
  const upload = sentryJob.steps.at(-1)
  assert.equal(upload.run, 'node scripts/sentry-sourcemaps.cjs --directory sourcemaps --version "$PACKAGE_VERSION" --cli "$RUNNER_TEMP/sentry-cli" --summary "$GITHUB_STEP_SUMMARY"')
  assert.deepEqual(upload.env, { SENTRY_AUTH_TOKEN: '${{ secrets.SENTRY_AUTH_TOKEN }}' })
  assert.ok(sentryJob.steps.indexOf(upload) > sentryJob.steps.indexOf(install))
  assert.equal(sentryJob.env.PACKAGE_VERSION, publishJob.env.PACKAGE_VERSION)
})

test('the Windows packages are scanned by the built-in Microsoft Defender before publish can run', () => {
  // D96 / AV-11：出包到上传之间原来没有任何杀毒扫描，而出包机器的 Defender 出厂排除了整个
  // C:\ 和 D:\，打包冒烟看不出报不报毒。扫描放在 windows-build 里：它不成功，publish 就不跑。
  const scans = windowsJob.steps.filter((step) => /MpCmdRun\.exe/.test(String(step.run || '')))
  assert.equal(scans.length, 1)
  const scan = scans[0]
  const scanIndex = windowsJob.steps.indexOf(scan)
  assert.ok(scanIndex > stepIndex(windowsJob, /npm run release:build:unsigned/))
  // 排在上传 artifact 之后：报毒时被报的那个包还能从这次运行里下下来交给微软复核。
  assert.ok(scanIndex > stepIndex(windowsJob, /Upload the release artifacts for the publish job/))
  assert.equal(scan.shell, 'pwsh')
  // 报毒必须能让作业失败，continue-on-error 会把这一步变成摆设。
  assert.equal(scan['continue-on-error'], undefined)
  assert.equal(scan.if, undefined)
  assert.equal(scan.env.RELEASE_VERSION, '${{ steps.metadata.outputs.version }}')

  const script = String(scan.run)
  // 扫客户下的那个 Setup.exe，和装好以后的全部文件（elevate.exe、mihomo.exe 都在 win-unpacked 里）。
  assert.match(script, /'\*Setup\.exe'/)
  assert.match(script, /'win-unpacked'/)
  // 自定义扫描 + -DisableRemediation：只报告、不动文件，不理排除目录，拆开压缩包。每次扫描都这样。
  const scanCalls = script.match(/-Scan -ScanType 3 -File [^"\n]*"[^\n]*/g) || []
  assert.equal(scanCalls.length, 2)
  for (const call of scanCalls) assert.match(call, /-DisableRemediation/)
  assert.match(script, /Remove-MpPreference -ExclusionPath/)
  assert.match(script, /'-SignatureUpdate'/)

  // 对照样本必须是真的 EICAR 测试文件，又不能原样写在仓库里（不然谁的杀毒都会把这个工作流文件当毒）。
  const reversed = script.match(/\$reversed = '([^']+)'/)
  assert.ok(reversed, 'the EICAR control must stay in the script')
  const eicar = [...reversed[1]].reverse().join('')
  assert.equal(
    require('node:crypto').createHash('sha256').update(eicar, 'ascii').digest('hex'),
    '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f',
  )
  assert.equal(source.includes(eicar), false)
  // 对照样本报出来（退出码 2）以后才扫真的包；对照没报出来只算「没扫成」，不挡发版。
  const controlCheck = script.indexOf('$check.Code -ne 2')
  assert.ok(controlCheck > 0)
  assert.ok(controlCheck < script.indexOf('foreach ($target in $targets)'))

  // 只有报毒（退出码 2）让这一步失败；起不来、超时都走 Skip-Scan，它以 exit 0 结束。
  const failures = [...script.matchAll(/exit 1\b/g)].map((match) => match.index)
  assert.equal(failures.length, 2)
  assert.ok(failures[0] < script.indexOf('$targets ='), 'the first failure is the missing-package guard')
  assert.ok(failures[1] > script.indexOf('if ($flagged.Count -gt 0)'))
  const skip = script.slice(script.indexOf('function Skip-Scan'), script.indexOf('function Invoke-Defender'))
  assert.match(skip, /::warning /)
  assert.match(skip, /exit 0/)
  // 每次调用 Defender 的时限加起来比这一步的上限短，卡住的那次按「没扫成」处理，不会撞上限变失败。
  const limits = [...script.matchAll(/^\s*\$\w+ = Invoke-Defender .* (\d+)$/gm)].map((match) => Number(match[1]))
  assert.deepEqual(limits, [10, 5, 15])
  const worstCase = limits[0] + limits[1] + limits[2] * scanCalls.length
  assert.ok(worstCase < scan['timeout-minutes'], `${worstCase} < ${scan['timeout-minutes']}`)
  // 在线多引擎扫描要把安装包传给第三方，D96 定了不加。
  assert.doesNotMatch(source, /virustotal/i)
})

test('the Windows build job holds no credentials at all', () => {
  // Windows 那一份是无签名发布，出包不需要任何 secret。少一个作业能读到凭据，
  // 「谁能读到证书和 R2 密钥」这个问题就少一个答案。
  assert.equal(windowsJob.environment, undefined)
  assert.equal(windowsJob.permissions, undefined)
  assert.doesNotMatch(YAML.stringify(windowsJob), /secrets\./)
})

test('the Linux jobs hold no credentials and need no approval', () => {
  // Linux 不签名，出包与测试都用不到任何 secret；挂上 release 环境就会平白多出一次
  // 只有产品所有者能点的批准，而且是在他还没决定发 Linux 的时候。
  for (const job of [linuxChecksJob, linuxBrowserJob, linuxBuildJob]) {
    assert.equal(job.environment, undefined)
    assert.equal(job.permissions, undefined)
    assert.doesNotMatch(YAML.stringify(job), /secrets\./)
  }
})

test('the macOS build job reads the signing identity and nothing else', () => {
  // 它必须读 .p12，所以也挂 release 环境、也停下来等一次批准；但 R2 凭据与它无关。
  assert.equal(macosJob.environment, 'release')
  assert.equal(macosJob.permissions, undefined)
  const macosSecrets = new Set(
    [...YAML.stringify(macosJob).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]),
  )
  assert.deepEqual([...macosSecrets].sort(), [
    'CSC_NAME',
    'XINGMANG_MAC_DEVELOPER_ID_P12_BASE64',
    'XINGMANG_MAC_DEVELOPER_ID_P12_PASSWORD',
    'XINGMANG_MAC_DEVELOPER_ID_TEAM_ID',
    'XINGMANG_MAC_NOTARY_ISSUER_ID',
    'XINGMANG_MAC_NOTARY_KEY_BASE64',
    'XINGMANG_MAC_NOTARY_KEY_ID',
    'XINGMANG_MAC_SIGNING_P12_BASE64',
    'XINGMANG_MAC_SIGNING_P12_PASSWORD',
    'XINGMANG_MAC_SIGNING_SHA256',
  ])
})

test('the macOS signing keychain is always torn down, even when the build fails', () => {
  // 用户 keychain 搜索列表是全局状态，私钥落在 runner 磁盘上。构建失败或作业取消
  // 时跳过撤销，等于把签名私钥留给这台 runner 上后续的一切。
  const importIndex = stepIndex(macosJob, /macos-release-keychain\.cjs --import/)
  const buildIndex = stepIndex(macosJob, /dist:mac:free/)
  const releaseIndex = stepIndex(macosJob, /macos-release-keychain\.cjs --release/)
  assert.ok(importIndex >= 0 && importIndex < buildIndex, '导入必须排在构建之前')
  assert.ok(releaseIndex > buildIndex, '撤销必须排在构建之后')
  assert.equal(macosJob.steps[releaseIndex].if, '${{ always() }}')
})

test('the macOS packages are signed with the published identity, never an ephemeral one', () => {
  // 一次性身份签出来的包进了更新源，老用户的机器不认它会拒绝更新，新装用户拿到的
  // 又是一个没人认得的发布者。package-for-testing 才是那条路径。
  // 两套包（0.2.27 起）都是：同一张已发布的证书。
  const builds = macosJob.steps.filter((step) => /dist:mac:free/.test(String(step.run || '')))
  assert.equal(builds.length, 2)
  for (const build of builds) {
    assert.doesNotMatch(String(build.run), /--ci-temporary-signing/)
    assert.match(String(build.run), /--acceleration-arm64/)
    assert.match(String(build.run), /--acceleration-x64/)
    assert.equal(build.env.CSC_NAME, '${{ secrets.CSC_NAME }}')
    assert.equal(build.env.XINGMANG_MAC_SIGNING_SHA256, '${{ secrets.XINGMANG_MAC_SIGNING_SHA256 }}')
  }
  assert.equal(builds[0].run, builds[1].run)
  // 排练开关把台账对账的对象换成一张一次性证书。它在 PR 上是必要的，在这条工作流
  // 里出现就等于把「换证书会断掉全部已装 Mac 客户的自动更新」那道核对拆掉。
  // createRehearsalSigningLedger 已经拒绝真指纹，这一条挡的是别的写法。
  assert.doesNotMatch(JSON.stringify(workflow), /--rehearsal-identity/)
})

test('the real release never marks its packages as test packages (R4)', () => {
  // 正式包被标成测试包，客户的崩溃报告就全记在 Sentry 的 testing 环境下，按 production
  // 看的人一条也看不到。这个标记只属于 package-for-testing。
  assert.doesNotMatch(source, /XINGMANG_TESTING_BUILD/)
})

test('no dispatch input, secret or step output is substituted into a shell script', () => {
  // P-26：run 块里的 ${{ ... }} 是在 shell 解析之前做的文本替换。取值里的一个单引号
  // 就能闭合字符串并执行后面的内容 —— 在这条工作流里，那是持有发布凭据的那台机器。
  for (const job of allJobs) {
    for (const step of job.steps) {
      const script = String(step.run || '')
      if (!script) continue
      assert.doesNotMatch(script, /\$\{\{/, `${step.name || step.uses}：把取值绑进 env: 再读`)
    }
  }
})

test('the secrets are only ever bound, never echoed', () => {
  // 一次 echo 就把凭据写进了任何有仓库读权限的人都能看的运行日志里。
  for (const job of [macosJob, publishJob]) {
    for (const step of job.steps) {
      const script = String(step.run || '')
      assert.doesNotMatch(
        script,
        /echo\s+"?\$(AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|R2_ACCOUNT_ID|XINGMANG_MAC_SIGNING_P12_BASE64|XINGMANG_MAC_SIGNING_P12_PASSWORD|XINGMANG_UPDATE_SIGNING_KEY)/,
        step.name,
      )
    }
  }
})

test('every third-party action is pinned to a full commit id', () => {
  for (const step of allJobs.flatMap((job) => job.steps)) {
    if (!step.uses) continue
    assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} 必须钉到完整提交号`)
  }
})

test('the build goes through the same release gate as a local release, with the lines carried', () => {
  const build = windowsJob.steps.find((step) => /release:build/.test(String(step.run || '')))
  assert.equal(String(build.run).trim(), 'npm run release:build:unsigned')
  assert.equal(build.env.XINGMANG_ACCELERATION_BUNDLE_DIR, '${{ runner.temp }}\\acceleration-win32-x64')
  const windowsPrepare = windowsJob.steps.filter((step) => /prepare-acceleration-bundle\.cjs/.test(String(step.run || '')))
  assert.equal(windowsPrepare.length, 1)
  // Mac 两个架构各要一份：资源清单里记着架构，内核也是按架构的 Mach-O。
  const macosPrepare = macosJob.steps.find((step) => /prepare-acceleration-bundle\.cjs/.test(String(step.run || '')))
  assert.match(String(macosPrepare.run), /--target darwin-arm64/)
  assert.match(String(macosPrepare.run), /--target darwin-x64/)
})

// 出包范围由同一提交的站点表决定，流程不提供分站开关。
test('Windows builds one set per selected site and checks which site each set belongs to', () => {
  assert.equal(windowsJob.strategy['fail-fast'], true)
  assert.equal(windowsJob.strategy.matrix, '${{ fromJSON(needs.release-tag.outputs.windows_matrix) }}')
  assert.deepEqual(JSON.parse(buildReleasePlan('0.2.28', 'both').windows_matrix).include, [
    { site: 'xm', artifact: 'windows-release' },
    { site: 'api', artifact: 'windows-release-api' },
  ])
  const index = (pattern) => stepIndex(windowsJob, pattern)
  const build = windowsJob.steps[index(/release:build:unsigned/)]
  assert.equal(build.env.XINGMANG_PACKAGE_SITE, '${{ matrix.site }}')
  const confirm = windowsJob.steps[index(/Confirm the package belongs to the site this leg builds for/)]
  assert.deepEqual(confirm.env, { PACKAGE_SITE: '${{ matrix.site }}', PACKAGE_VERSION: '${{ steps.metadata.outputs.version }}' })
  assert.equal(confirm.run, 'node scripts/verify-package-site.cjs --site "$env:PACKAGE_SITE" --version "$env:PACKAGE_VERSION" --resources "release-$env:PACKAGE_VERSION/win-unpacked/resources"')
  const uploads = windowsJob.steps.filter((step) => /actions\/upload-artifact@/.test(String(step.uses || '')))
  const release = uploads.find((step) => /release-\$\{\{ steps\.metadata\.outputs\.version \}\}\/latest\.yml/.test(String(step.with.path)))
  assert.equal(release.with.name, '${{ matrix.artifact }}-${{ steps.metadata.outputs.version }}')
  assert.ok(index(/release:build:unsigned/) < windowsJob.steps.indexOf(confirm) && windowsJob.steps.indexOf(confirm) < windowsJob.steps.indexOf(release))
  // 两套编出来的 JS 一模一样，对照表只从星芒站那条腿传一份（Sentry 下载的名字不带站）。
  const maps = uploads.find((step) => step.with.path === 'dist-sourcemaps/')
  assert.equal(maps.if, "${{ matrix.site == 'xm' }}")
  // 两站的产物各进各的目录。
  const downloads = publishJob.steps.filter((step) => /actions\/download-artifact@/.test(String(step.uses || '')) && /windows-build/.test(String(step.if)))
  assert.deepEqual(downloads.map((step) => [step.with.name, step.with.path]), [
    ['windows-release-${{ needs.windows-build.outputs.version }}', 'release-artifacts'],
    ['windows-release-api-${{ needs.windows-build.outputs.version }}', 'release-artifacts-api'],
  ])
})

test('macOS builds the history-site set after the xm set, launches it too and checks both sets', () => {
  const commands = macosJob.steps.map((step) => String(step.run || ''))
  const builds = macosJob.steps.filter((step) => /npm run dist:mac:free/.test(String(step.run || '')))
  assert.equal(builds[0].env.XINGMANG_PACKAGE_SITE, undefined)
  assert.equal(builds[0].env.XINGMANG_OUTPUT_DIR, undefined)
  assert.equal(builds[1].env.XINGMANG_PACKAGE_SITE, 'api')
  assert.equal(builds[1].env.XINGMANG_OUTPUT_DIR, 'release-free-api-${{ steps.metadata.outputs.version }}')
  const { XINGMANG_PACKAGE_SITE, XINGMANG_OUTPUT_DIR, ...historyEnv } = builds[1].env
  assert.deepEqual(historyEnv, builds[0].env)
  const second = macosJob.steps.indexOf(builds[1])
  const hostLaunch = commands.indexOf('node e2e/macos-launch-smoke.mjs "release-free-api-$PACKAGE_VERSION"')
  const intelLaunch = commands.indexOf('node e2e/macos-launch-smoke.mjs "release-free-api-$PACKAGE_VERSION" --arch x64')
  const xmIntelLaunch = commands.indexOf('node e2e/macos-launch-smoke.mjs "release-free-$PACKAGE_VERSION" --arch x64')
  const confirm = stepIndex(macosJob, /Confirm each set of macOS packages belongs to its own site/)
  const revoke = commands.findIndex((command) => command.includes('macos-release-keychain.cjs --release'))
  const uploads = macosJob.steps.filter((step) => /actions\/upload-artifact@/.test(String(step.uses || '')))
  const historyUpload = uploads.find((step) => step.with.name === 'macos-release-api-${{ steps.metadata.outputs.version }}')
  // 星芒站那套启动完才出第二套；第二套也两种芯片都启动过，再拆开核对两套各是哪个站的，最后才上传。
  assert.ok(xmIntelLaunch < second && second < hostLaunch && hostLaunch < intelLaunch && intelLaunch < confirm)
  assert.ok(confirm < revoke)
  for (const upload of uploads) assert.ok(confirm < macosJob.steps.indexOf(upload), upload.with.name)
  assert.equal(macosJob.steps[confirm].env.SITES, '${{ needs.release-tag.outputs.sites }}')
  assert.match(commands[confirm], /for site in \$SITES; do/)
  for (const step of macosJob.steps) {
    if (step === macosJob.steps[confirm]) continue
    const command = String(step.run || '')
    if (!/dist:mac:free|macos-launch-smoke|SHA256SUMS/.test(command) && !/upload-artifact/.test(step.uses)) continue
    const site = /developer-id-/.test(command + step.with?.name) ? 'developer_id'
      : step.env?.XINGMANG_PACKAGE_SITE === 'api' || /-api-/.test(command + step.with?.name) ? 'api' : 'xm'
    assert.equal(step.if, `\${{ needs.release-tag.outputs.${site} == 'true' }}`, step.name)
  }
  assert.match(commands[confirm], /node scripts\/verify-package-site\.cjs --site "\$site" --version "\$PACKAGE_VERSION" --resources "\$app\/Contents\/Resources"/)
  for (const index of [second, hostLaunch, intelLaunch]) assert.ok(macosJob.steps[index]['timeout-minutes'] > 0)
  assert.deepEqual(String(historyUpload.with.path).trim().split('\n').map((line) => line.trim()), [
    'release-free-api-${{ steps.metadata.outputs.version }}/*.dmg',
    'release-free-api-${{ steps.metadata.outputs.version }}/*.zip',
    'release-free-api-${{ steps.metadata.outputs.version }}/*.blockmap',
    'release-free-api-${{ steps.metadata.outputs.version }}/latest-mac.yml',
  ])
  // 作业总时长装得下两次出包。
  assert.ok(macosJob['timeout-minutes'] >= builds[1]['timeout-minutes'] * 2, String(macosJob['timeout-minutes']))
  const downloads = publishJob.steps.filter((step) => /actions\/download-artifact@/.test(String(step.uses || '')) && /macos-build/.test(String(step.if)))
  assert.deepEqual(downloads.map((step) => [step.with.name, step.with.path]), [
    ['macos-release-${{ needs.macos-build.outputs.version }}', 'release-artifacts'],
    ['macos-developer-id-${{ needs.macos-build.outputs.version }}', 'release-artifacts-developer-id'],
    ['macos-release-api-${{ needs.macos-build.outputs.version }}', 'release-artifacts-api'],
  ])
})

test('the history-site upload prefix is the directory history-site packages update from', () => {
  // 两处各写一份，对不上就是传上去的东西客户读不到；发版时那一步也会核（Resolve the address…）。
  const { resolveUpdateUrlForVersion } = require('./update-release-utils.cjs')
  const version = require('../package.json').version
  assert.equal(new URL(resolveUpdateUrlForVersion(version, 'api')).pathname, `/${publishJob.env.API_OBJECT_PREFIX}/`)
  assert.equal(new URL(resolveUpdateUrlForVersion(version)).pathname, `/${publishJob.env.OBJECT_PREFIX}/`)
  const feed = publishJob.steps.find((step) => step.id === 'feed')
  assert.equal(feed.env.SITES, '${{ needs.release-tag.outputs.sites }}')
  assert.equal(feed.env.PLATFORMS, '${{ inputs.platforms }}')
  for (const step of publishJob.steps) {
    if (step !== feed && /\$SITES/.test(String(step.run || ''))) {
      assert.equal(step.env.SITES, '${{ steps.feed.outputs.sites }}', step.name)
      assert.ok(publishJob.steps.indexOf(feed) < publishJob.steps.indexOf(step))
    }
  }
})

test('the Linux debs go through their own release gate, one native runner per architecture', () => {
  const build = linuxBuildJob.steps.find((step) => /release:package:linux/.test(String(step.run || '')))
  assert.equal(String(build.run).trim(), 'npm run release:package:linux -- --arch "$PACKAGE_ARCH"')
  assert.equal(linuxBuildJob.env.PACKAGE_ARCH, '${{ matrix.arch }}')
  // 两个测试作业都过了才出包：任何一片失败或超时，linux-build 就跳过。
  assert.deepEqual(linuxBuildJob.needs, ['linux-checks', 'linux-renderer-v2-browser', 'vendor-orca-build'])
  // x64 机器装不了 arm64 的包，模拟器里起 Electron 也说明不了真机。
  assert.deepEqual(linuxBuildJob.strategy.matrix.include, [
    { arch: 'x64', runner: 'ubuntu-24.04' },
    { arch: 'arm64', runner: 'ubuntu-24.04-arm' },
  ])
  assert.equal(linuxBuildJob.strategy['fail-fast'], false)
  // 第一版 Linux 不带加速：没有 Linux 的加速内核，出包门禁也会把这个变量清掉。
  assert.doesNotMatch(YAML.stringify(linuxBuildJob), /acceleration/i)
  // release:build:unsigned 里会跑的那几套测试，Linux 在 linux-checks 里跑一遍；
  // test:v2:browser 拆在它和 linux-renderer-v2-browser 之间，下一条测试核对两边合起来是整条。
  const checks = linuxChecksJob.steps.map((step) => String(step.run || '').trim())
  for (const command of ['npm run typecheck', 'npm test', 'npm run test:v2:browser:e2e', 'npm run test:ui']) {
    assert.ok(checks.includes(command), `linux-checks must run ${command}`)
  }
  // 出货渲染层和画布的单测 npm test 已经跑过（ci-workflow-config.test.cjs 钉住），再跑就是第二遍。
  for (const repeat of ['npm run test:v2', 'npm run test:v2:vitest', 'npm run test:canvas']) {
    assert.equal(checks.includes(repeat), false, `linux-checks must not run ${repeat} after npm test`)
  }
})

test('the Linux release checks run the whole of test:v2:browser, split across two jobs that run side by side', () => {
  // 11-02 Linux 补发那次（运行 41408530433），这些套件串在 linux-checks 一个作业里用了
  // 42.2 分钟，上限 45，其中 test:v2:browser 一条 24 分钟。开着 Linux 时它一超时，选
  // 「全部平台」的整次发版都发不出去。拆开只是换个地方跑，一个套件都不能少。
  const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts
  const suites = (script) => scripts[script].split(/\s+/).filter((token) => /\.mjs$/.test(token))
  const checks = linuxChecksJob.steps.map((step) => String(step.run || '').trim())
  const shardCommands = linuxBrowserJob.strategy.matrix.include.map((entry) => `npm run ${entry.script}`)

  // 整条 test:v2:browser 哪里都不再整跑，否则夹具那半要跑两遍、作业又变回原来那么长。
  for (const whole of ['npm run test:v2:browser', 'npm run test:v2:browser:fixture']) {
    assert.equal(checks.includes(whole), false, `linux-checks must not also run ${whole} whole`)
    assert.equal(shardCommands.includes(whole), false, `linux-renderer-v2-browser must not also run ${whole} whole`)
  }

  // 夹具那半用的是 PR 上 quality.yml 的 linux-renderer-v2-browser 那几片原样的命令：每一片
  // 派一次，编号从 1 起不缺号。各片怎么分文件、合起来是不是整条夹具，ci-workflow-config.test.cjs
  // 已经按同一组脚本核过。
  const linuxShares = Object.keys(scripts)
    .filter((name) => /^test:v2:browser:fixture:linux:\d+$/.test(name))
    .sort((left, right) => Number(left.split(':').at(-1)) - Number(right.split(':').at(-1)))
  assert.ok(linuxShares.length >= 2)
  assert.deepEqual(shardCommands, linuxShares.map((name) => `npm run ${name}`))
  assert.deepEqual(linuxBrowserJob.strategy.matrix.include.map((entry) => entry.shard), linuxShares.map((_, index) => index + 1))
  const quality = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'quality.yml'), 'utf8'))
  // PR 上同一个矩阵还跑 npm test 的浏览器那半（test:browser 的几份）；发版时它随 linux-checks 的 npm test 整跑。
  assert.deepEqual(shardCommands, quality.jobs['linux-renderer-v2-browser'].strategy.matrix.include
    .map((entry) => entry.command)
    .filter((command) => !command.startsWith('npm run test:browser:')))
  const run = linuxBrowserJob.steps.find((step) => step.env?.FIXTURE_SCRIPT)
  assert.equal(run.env.FIXTURE_SCRIPT, '${{ matrix.script }}')
  assert.equal(String(run.run).trim(), 'npm run "$FIXTURE_SCRIPT"')
  // 一片红了另一片照样跑完，红在哪一片一次看全；linux-build 等的是整个矩阵，挡发版不受影响。
  assert.equal(linuxBrowserJob.strategy['fail-fast'], false)

  // 两边实际派出去的合起来正好是整条 test:v2:browser：e2e 那半在 linux-checks，夹具那半在各片。
  const dispatched = [...checks, ...shardCommands]
    .filter((command) => command.startsWith('npm run test:v2:browser'))
    .map((command) => command.slice('npm run '.length))
  const covered = new Set(dispatched.flatMap((script) => suites(script)))
  assert.deepEqual([...covered].sort(), [...new Set(suites('test:v2:browser'))].sort())

  // 和 linux-checks 一样：这次选了 Linux 才跑、在 tag 占好之后跑、跑在同一种机器上、浏览器
  // 的系统库先装好、apt 那一步有自己的上限。
  assert.equal(linuxBrowserJob.if, linuxChecksJob.if)
  assert.equal(linuxBrowserJob.needs, 'release-tag')
  assert.equal(linuxBrowserJob['runs-on'], linuxChecksJob['runs-on'])
  const deps = stepIndex(linuxBrowserJob, /scripts\/ci-install-chromium-deps\.sh/)
  const browser = stepIndex(linuxBrowserJob, /playwright install chromium/)
  assert.ok(browser >= 0 && deps > browser && deps < linuxBrowserJob.steps.indexOf(run))
  const checksDeps = linuxChecksJob.steps[stepIndex(linuxChecksJob, /scripts\/ci-install-chromium-deps\.sh/)]
  assert.equal(linuxBrowserJob.steps[deps]['timeout-minutes'], checksDeps['timeout-minutes'])
})

test('the Linux release checks have room to finish before their caps', () => {
  // 拆开以后 linux-checks 约 22 分钟（typecheck 1.2、npm test 14.5、test:v2:browser:e2e 3.5、
  // test:ui 1.8），每一片夹具约 10 分钟。上限要盖住 apt 那一步最坏吃满的时间，再留出测试往后
  // 的增长：只按今天的用时卡死，过几周又会贴着上限。
  const aptCap = (job) => job.steps[stepIndex(job, /scripts\/ci-install-chromium-deps\.sh/)]['timeout-minutes']
  assert.ok(linuxChecksJob['timeout-minutes'] >= 22 + aptCap(linuxChecksJob) + 20, String(linuxChecksJob['timeout-minutes']))
  assert.ok(linuxBrowserJob['timeout-minutes'] >= 10 + aptCap(linuxBrowserJob) + 15, String(linuxBrowserJob['timeout-minutes']))
  // 也别大到真卡住时白等太久：比 windows-build 的上限短，选「全部平台」时卡住的 Linux 不会
  // 比 Windows 还晚报出来。
  for (const job of [linuxChecksJob, linuxBrowserJob]) {
    assert.ok(job['timeout-minutes'] < windowsJob['timeout-minutes'], String(job['timeout-minutes']))
  }
})

test('a Linux deb is installed, launched and removed like a customer would before it is uploaded', () => {
  const install = stepIndex(linuxBuildJob, /apt-get install/)
  const smoke = stepIndex(linuxBuildJob, /linux-deb-smoke\.mjs/)
  const hardening = stepIndex(linuxBuildJob, /packaged-hardening-smoke\.mjs/)
  const removal = stepIndex(linuxBuildJob, /apt-get remove/)
  const upload = linuxBuildJob.steps.findIndex((step) => /upload-artifact/.test(String(step.uses || '')))
  const build = stepIndex(linuxBuildJob, /release:package:linux/)
  assert.ok(build >= 0 && install > build && smoke > install && hardening > install && removal > hardening && upload > removal)
  // 上传的名字和 publish 作业下载时用的通配符必须对得上，否则开关打开了也下不到包。
  const uploaded = linuxBuildJob.steps[upload].with
  assert.equal(uploaded.name, 'linux-release-${{ matrix.arch }}-${{ steps.metadata.outputs.version }}')
  assert.match(uploaded.path, /\*\.deb/)
  assert.match(uploaded.path, /latest-linux\*\.yml/)
  const download = publishJob.steps.find((step) => /download-artifact/.test(String(step.uses || '')) && step.with?.pattern)
  assert.equal(download.with.pattern, 'linux-release-*-${{ needs.linux-build.outputs.version }}')
  assert.equal(download.with['merge-multiple'], true)
})

test('both jobs compile the main process before staging the acceleration bundles', () => {
  // prepare-acceleration-bundle.cjs 用的是主进程里那套安全读写与内核校验，没有
  // dist-electron 就在第一秒报「请先编译主进程」。2026-09-20 的首次正式发布就红在
  // 这里：Windows 那半条有这一步，照抄到 macOS 时漏了，而两个出包作业的步骤不一样，
  // 光看一边看不出来。
  for (const job of buildJobs) {
    const compile = stepIndex(job, /tsconfig\.electron\.json|npm run compile/)
    const prepare = stepIndex(job, /prepare-acceleration-bundle\.cjs/)
    assert.ok(compile >= 0, `${job.steps[0].uses}：缺少编译主进程这一步`)
    assert.ok(compile < prepare, '编译主进程必须排在准备加速资源之前')
  }
})

test('the requested version must match package.json before anything is built', () => {
  // 误发一个版本号的代价是线上 latest.yml 指向一个不存在或不该发的产物。
  for (const job of [...buildJobs, linuxBuildJob]) {
    const confirm = stepIndex(job, /Confirm the requested version/)
    const build = stepIndex(job, /release:build|dist:mac:free|release:package:linux/)
    assert.ok(confirm >= 0 && confirm < build)
  }
  const checksConfirm = stepIndex(linuxChecksJob, /Confirm the requested version/)
  assert.ok(checksConfirm >= 0 && checksConfirm < stepIndex(linuxChecksJob, /npm ci/))
  assert.equal(workflow.on.workflow_dispatch.inputs.confirm_version.required, true)
})

test('a single-platform publish does not silently skip the publish job', () => {
  // 被跳过的 needs 默认会把依赖它的作业也跳过，表现是「跑完了但什么都没发」。
  assert.deepEqual(publishJob.needs, ['release-tag', 'windows-build', 'macos-build', 'linux-checks', 'linux-renderer-v2-browser', 'linux-build'])
  assert.match(String(publishJob.if), /!cancelled\(\)/)
  assert.match(String(publishJob.if), /needs\.release-tag\.result == 'success'/)
  // 只挡 failure 会放过超时（cancelled），见「every platform the run asked for …」那条。
  assert.doesNotMatch(String(publishJob.if), /result != 'failure'/)
  assert.match(String(publishJob.if), /== 'success'/)
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.platforms.options, ['all', 'both', 'windows', 'macos', 'linux'])
  assert.equal(workflow.on.workflow_dispatch.inputs.platforms.default, 'all')
})

// 把作业与步骤上的 if 表达式按 GitHub 的规则算出来：needs 没跑就是 skipped，仓库变量
// 没建就是空串，字符串比较不分大小写。只认这几种写法，出现别的标识符就报错，免得
// 表达式改了而这里悄悄算错。
function evaluateCondition(expression, { inputs = {}, needs = {}, vars = {}, sites = ['xm', 'api'] }) {
  const body = String(expression).trim().replace(/^\$\{\{/, '').replace(/\}\}$/, '')
  const literal = (value) => typeof value === 'boolean' ? String(value) : JSON.stringify(String(value ?? '').toLowerCase())
  const javascript = body
    .replace(/!cancelled\(\)/g, 'true')
    .replace(/needs\.(?:release-tag|publish)\.outputs\.(xm|api)/g, (_, site) => literal(String(sites.includes(site))))
    .replace(/needs\.([a-z-]+)\.result/g, (_, id) => literal(needs[id] ?? 'skipped'))
    .replace(/vars\.([A-Za-z0-9_]+)/g, (_, name) => literal(vars[name]))
    .replace(/inputs\.([a-z_]+)/g, (_, name) => literal(inputs[name]))
    .replace(/'([^']*)'/g, (_, text) => JSON.stringify(text.toLowerCase()))
  const leftover = javascript.replace(/"[^"]*"/g, '').replace(/\b(?:true|false)\b/g, '')
  assert.match(leftover, /^[\s()&|!=]*$/, `认不出的表达式：${body}`)
  return Function(`return (${javascript})`)()
}

test('the approval, artifact downloads, mirrors and attestations honor the exact site selection', () => {
  const needs = { 'release-tag': 'success', 'windows-build': 'success', 'macos-build': 'success', publish: 'success' }
  const vars = { XINGMANG_COS_SYNC_ENABLED: 'true', XINGMANG_PUBLISH_LINUX: 'true' }
  const inputs = { platforms: 'all', archive_only: false }
  const attest = workflow.jobs.attest
  for (const sites of [['xm'], ['api'], ['xm', 'api']]) {
    const enabled = (step) => evaluateCondition(step.if, { inputs, needs, vars, sites })
    assert.equal(enabled(linuxChecksJob), sites.includes('xm'))
    assert.equal(enabled(linuxBrowserJob), sites.includes('xm'))
    // 只发历史站时没有 Linux。发星芒站时，开关开着就必须等 Linux。
    assert.equal(enabled(publishJob), !sites.includes('xm'))
    assert.equal(enabled(workflow.jobs['sentry-sourcemaps']), sites.includes('xm'))
    for (const site of ['xm', 'api']) {
      const suffix = site === 'xm' ? '' : '-api'
      const directory = 'release-artifacts' + suffix
      assert.equal(publishJob.outputs[site], '${{ needs.release-tag.outputs.' + site + ' }}')
      assert.equal(enabled(workflow.jobs['cos-sync' + suffix]), sites.includes(site))
      const downloads = [publishJob, attest].flatMap(job => job.steps.filter(step =>
        step.with?.path === directory && /^(?:windows|macos)-release/.test(step.with?.name)))
      const proof = attest.steps.filter(step => step.with?.['subject-path']?.startsWith(directory + '/'))
      assert.equal(downloads.length, 4)
      assert.equal(proof.length, 1)
      for (const step of [...downloads, ...proof]) assert.equal(enabled(step), sites.includes(site), step.if)
    }
  }
})

test('archive-only dispatch skips every publication step and every public follow-up job', () => {
  const needs = { 'release-tag': 'success', 'windows-build': 'success', 'macos-build': 'success' }
  const vars = { XINGMANG_COS_SYNC_ENABLED: 'true', XINGMANG_PUBLISH_LINUX: 'true' }
  const inputs = { platforms: 'both', archive_only: true }
  const publishing = evaluateCondition(publishJob.if, { inputs, needs, vars })
  assert.equal(publishing, false, '存档时不能进入正式发布作业')
  const option = workflow.on.workflow_dispatch.inputs.archive_only
  assert.equal(option.type, 'boolean')
  assert.equal(option.default, false)
  const archive = workflow.jobs.archive
  assert.deepEqual(archive.needs, ['release-tag', 'windows-build', 'macos-build'])
  assert.equal(archive.environment, 'release')
  assert.deepEqual(archive.permissions, { contents: 'read' })
  assert.deepEqual(archive.concurrency, publishJob.concurrency)
  const guardIndex = stepIndex(publishJob, /Refuse to overwrite a version/)
  const stamp = publishJob.steps.find(step => step.run === 'node scripts/publish-batch.cjs stamp')
  assert.equal(stamp.if, "${{ !startsWith(env.PACKAGE_VERSION, '0.') }}")
  const preparation = publishJob.steps.slice(0, guardIndex + 1).filter(step =>
    step !== stamp && step.id !== 'linux-artifacts' && !step.name?.startsWith('Sign the Linux') && !step.name?.startsWith('List what'))
  assert.deepEqual(archive.steps.slice(0, -1), preparation)
  const save = archive.steps.at(-1)
  assert.equal(save.run, 'node scripts/release-archive.cjs')
  assert.equal(save.env.XM_MAC_SHA256, '${{ steps.mac-verified.outputs.xm_mac_sha256 }}')
  assert.equal(save.env.API_MAC_SHA256, '${{ steps.mac-verified.outputs.api_mac_sha256 }}')
  assert.ok(!Object.hasOwn(save.env, 'XINGMANG_UPDATE_SIGNING_KEY'))
  assert.equal(evaluateCondition(archive.if, { inputs, needs }), true)
  const normal = { ...inputs, archive_only: option.default }
  assert.equal(evaluateCondition(archive.if, { inputs: normal, needs }), false)
  assert.equal(evaluateCondition(publishJob.if, { inputs: normal, needs, vars }), true)
  for (const platforms of ['windows', 'macos', 'all', 'linux']) {
    assert.equal(evaluateCondition(archive.if, { inputs: { ...inputs, platforms }, needs }), false)
  }
  for (const label of [
    'Stamp the release batch', 'Bind the rollout', 'Freeze the rollback record', 'Retain the rollback record', 'Publish the frozen batch',
    'Decide how far', 'Sign the release guard', 'Upload the rollout', 'Publish the update manifests',
    'Re-verify the published', 'Re-verify the publisher', 'Tag the commit that shipped',
  ]) {
    assert.ok(publishJob.steps.some(step => step.name?.startsWith(label)), label)
    assert.ok(!archive.steps.some(step => step.name?.startsWith(label)), label)
  }
  for (const id of ['cos-sync', 'cos-sync-api', 'attest', 'sentry-sourcemaps']) {
    assert.equal(evaluateCondition(workflow.jobs[id].if, {
      inputs, needs: { ...needs, publish: 'skipped', archive: 'success' }, vars,
    }), false, id)
  }
})

test('each platform choice builds exactly its own jobs', () => {
  // 原来的写法是「不是 macos 就出 Windows」；多一个 linux 选项后，只选 linux 也会把
  // Windows 和 Mac 一起出一遍，Mac 那一半还要等一次批准。
  const expected = {
    all: ['windows-build', 'macos-build', 'linux-checks', 'linux-renderer-v2-browser'],
    // 加 Linux 之前的默认值：照老习惯选它，还是原来的 Windows 与 macOS，不碰 Linux。
    both: ['windows-build', 'macos-build'],
    windows: ['windows-build'],
    macos: ['macos-build'],
    linux: ['linux-checks', 'linux-renderer-v2-browser'],
  }
  for (const platforms of workflow.on.workflow_dispatch.inputs.platforms.options) {
    const started = Object.entries(workflow.jobs)
      .filter(([, job]) => job.if && [].concat(job.needs || []).includes('release-tag'))
      .filter(([, job]) => evaluateCondition(job.if, { inputs: { platforms } }))
      .map(([id]) => id)
    assert.deepEqual(started, expected[platforms], platforms)
  }
  // linux-build 没有自己的 if：linux-checks 或 linux-renderer-v2-browser 被跳过或失败，它就跟着跳过。
  assert.equal(linuxBuildJob.if, undefined)
})

test('every platform the run asked for has to build before anything is published', () => {
  // #1090 第 1 项：作业超过自己的 timeout-minutes 结束时是 cancelled，不是 failure。只挡
  // failure 的话，Windows 超时这一版就悄悄只发 Mac，Windows 客户收不到更新，反过来也一样。
  const publishes = (platforms, needs, vars = {}) => evaluateCondition(publishJob.if, {
    needs: { 'release-tag': 'success', ...needs },
    vars,
    inputs: { platforms },
  })
  assert.equal(publishes('both', { 'windows-build': 'cancelled', 'macos-build': 'success' }), false)
  assert.equal(publishes('both', { 'windows-build': 'success', 'macos-build': 'cancelled' }), false)
  assert.equal(publishes('windows', { 'windows-build': 'cancelled' }), false)
  assert.equal(publishes('macos', { 'macos-build': 'cancelled' }), false)

  // 哪个选项选了哪个平台，照各出包作业自己的 if 算：两边各写一份，改了一边对不上就红。
  const on = { XINGMANG_PUBLISH_LINUX: 'true' }
  for (const platforms of workflow.on.workflow_dispatch.inputs.platforms.options) {
    const selected = ['windows-build', 'macos-build']
      .filter((id) => evaluateCondition(workflow.jobs[id].if, { inputs: { platforms } }))
    const linuxSelected = evaluateCondition(linuxChecksJob.if, { inputs: { platforms } })
    const allBuilt = {
      ...Object.fromEntries(selected.map((id) => [id, 'success'])),
      ...(linuxSelected ? { 'linux-checks': 'success', 'linux-build': 'success' } : {}),
    }
    for (const vars of [{}, on]) {
      const label = `${platforms}，开关 ${JSON.stringify(vars)}`
      // 没选的平台本来就是 skipped，不算没出包；Linux 开关关着时只选 linux 什么都不发。
      assert.equal(publishes(platforms, allBuilt, vars), selected.length > 0 || (linuxSelected && vars === on), label)
      for (const id of selected) {
        for (const result of ['failure', 'cancelled']) {
          assert.equal(publishes(platforms, { ...allBuilt, [id]: result }, vars), false, `${label}：${id} ${result}`)
        }
      }
    }
  }
})

test('Linux only reaches customers once the repository switch is on', () => {
  // tag 占好（release-tag 成功）是发布的前提，下面单独有一条测它；这里只看平台。
  const publishes = (needs, vars = {}, platforms = 'all') => evaluateCondition(publishJob.if, {
    needs: { 'release-tag': 'success', ...needs },
    vars,
    inputs: { platforms },
  })
  const ok = { 'windows-build': 'success', 'macos-build': 'success' }
  const linuxOk = { 'linux-checks': 'success', 'linux-build': 'success' }
  const linuxBuildRed = { 'linux-checks': 'success', 'linux-build': 'failure' }
  const linuxChecksRed = { 'linux-checks': 'failure', 'linux-build': 'skipped' }
  // 夹具那两片里有一片红了，linux-build 同样跳过。
  const linuxBrowserRed = { 'linux-checks': 'success', 'linux-renderer-v2-browser': 'failure', 'linux-build': 'skipped' }
  // 作业超过自己的 timeout-minutes 结束时是 cancelled，不是 failure。
  const linuxChecksTimedOut = { 'linux-checks': 'cancelled', 'linux-build': 'skipped' }
  const linuxBuildTimedOut = { 'linux-checks': 'success', 'linux-build': 'cancelled' }
  const linuxBrowserTimedOut = { 'linux-checks': 'success', 'linux-renderer-v2-browser': 'cancelled', 'linux-build': 'skipped' }
  const on = { XINGMANG_PUBLISH_LINUX: 'true' }

  for (const vars of [{}, { XINGMANG_PUBLISH_LINUX: 'false' }, { XINGMANG_PUBLISH_LINUX: '' }]) {
    const label = JSON.stringify(vars)
    // 开关关着：Linux 红了也不挡 Windows / macOS。
    assert.equal(publishes({ ...ok, ...linuxOk }, vars), true, label)
    assert.equal(publishes({ ...ok, ...linuxBuildRed }, vars), true, label)
    assert.equal(publishes({ ...ok, ...linuxChecksRed }, vars), true, label)
    assert.equal(publishes({ ...ok, ...linuxChecksTimedOut }, vars), true, label)
    assert.equal(publishes({ ...ok, ...linuxBrowserRed }, vars), true, label)
    assert.equal(publishes({ ...ok, ...linuxBrowserTimedOut }, vars), true, label)
    // 只选了 linux：整个发布作业跳过，连批准都不会要。
    assert.equal(publishes(linuxOk, vars, 'linux'), false, label)
  }

  // 开关打开：Linux 和别的平台一样，红了就不发。linux-checks 失败时 linux-build 是
  // skipped 而不是 failure，这一种也必须挡住。
  assert.equal(publishes({ ...ok, ...linuxOk }, on), true)
  assert.equal(publishes({ ...ok, ...linuxBuildRed }, on), false)
  assert.equal(publishes({ ...ok, ...linuxChecksRed }, on), false)
  // 超时也一样挡住：只挡 failure 的话，Windows / macOS 会悄悄不带 Linux 发出去。
  assert.equal(publishes({ ...ok, ...linuxChecksTimedOut }, on), false)
  assert.equal(publishes({ ...ok, ...linuxBuildTimedOut }, on), false)
  assert.equal(publishes({ ...ok, ...linuxBrowserRed }, on), false)
  assert.equal(publishes({ ...ok, ...linuxBrowserTimedOut }, on), false)
  assert.equal(publishes(linuxBrowserRed, on, 'linux'), false)
  assert.equal(publishes(linuxOk, on, 'linux'), true)
  assert.equal(publishes(linuxChecksRed, on, 'linux'), false)
  assert.equal(publishes(linuxBuildTimedOut, on, 'linux'), false)
  // 只发 Windows 或 macOS（含老的 both）时 Linux 几个作业都是 skipped，不算失败。
  assert.equal(publishes(ok, on, 'both'), true)
  assert.equal(publishes(ok, {}, 'both'), true)
  assert.equal(publishes({ 'windows-build': 'success' }, on, 'windows'), true)
  assert.equal(publishes({ 'macos-build': 'success' }, on, 'macos'), true)
  // GitHub 比较字符串不分大小写，文档照这个写：TRUE 也算打开。
  assert.equal(publishes({ ...ok, ...linuxBuildRed }, { XINGMANG_PUBLISH_LINUX: 'TRUE' }), false)
  // 原有的规则不变：任何一个 Windows / macOS 出包失败都不发。
  assert.equal(publishes({ 'windows-build': 'failure', 'macos-build': 'success', ...linuxOk }, on), false)
  assert.equal(publishes({ 'windows-build': 'success', 'macos-build': 'failure' }, {}), false)

  // 关着时 Linux 的包连下载都不下载，下面的护栏、上传、清单、Release 附件就都碰不到它。
  const download = publishJob.steps.find((step) => /download-artifact/.test(String(step.uses || '')) && step.with?.pattern)
  assert.equal(evaluateCondition(download.if, { needs: linuxOk }), false)
  assert.equal(evaluateCondition(download.if, { needs: linuxOk, vars: on }), true)
  assert.equal(evaluateCondition(download.if, { needs: { 'linux-checks': 'success', 'linux-build': 'skipped' }, vars: on }), false)
  // 开关是仓库变量而不是代码里的常量：只有能改仓库设置的人能打开，线程合进来的代码
  // 打不开它。
  assert.doesNotMatch(source, /XINGMANG_PUBLISH_LINUX\s*:/)
})

test('two publishes cannot run at once', () => {
  // 同版本两套不同哈希的产物，而 latest.yml 里只能有一份 SHA-512。
  assert.equal(workflow.concurrency.group, 'publish-release')
  assert.equal(workflow.concurrency['cancel-in-progress'], false)
})

test('every job that writes the update feed shares one concurrency group', () => {
  // #492：发布、回滚、维护开关都是「读线上 → 算新内容 → 写回去」。并发组不同的话，
  // 回滚刚把清单换回旧版，发布又把新版盖上去，撤回名单里却还写着它。这里扫全部
  // 工作流而不是点名三个作业，以后新加一条往 R2 写东西的工作流也逃不掉。
  const workflowsDir = path.join(root, '.github', 'workflows')
  const writers = []
  for (const file of fs.readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const parsed = YAML.parse(fs.readFileSync(path.join(workflowsDir, file), 'utf8'))
    for (const [id, job] of Object.entries(parsed.jobs || {})) {
      if (!(job.steps || []).some((step) => /\baws s3\b/.test(String(step.run || '')))) continue
      writers.push(`${file}#${id}`)
      assert.equal(job.concurrency?.group, 'update-feed', `${file}#${id} must join the update-feed group`)
      assert.equal(job.concurrency?.['cancel-in-progress'], false, `${file}#${id} must never cancel a write in progress`)
      // 组挂在作业上。工作流级再挂一个同名组，publish-release 出包的一个多小时里
      // 就会一直挡着维护开关。
      assert.notEqual(parsed.concurrency?.group, 'update-feed', `${file} must hold the group per job`)
    }
  }
  assert.deepEqual(writers, ['acceleration-nodes.yml#publish', 'publish-release.yml#publish', 'rollback-release.yml#rollback', 'service-status.yml#publish'])
})

// tag 在触发时就占上（0.2.14 的收尾两次都是 HTTP 403）：作业用的 GITHUB_TOKEN 拿不到
// workflows 权限，出包之后 main 只要合进一个改 .github/workflows 的提交，GitHub 就不让
// 它在出包的 commit 上建 tag，建 Release 时传的 target_commitish 也一样被拒，原因见
// scripts/release-tag-plan.cjs 开头。占 tag 的是第一个作业 release-tag，先判断、再动手，
// 出包作业都等它。
const { ReleaseTagPlanError, planReleaseTag } = require('./release-tag-plan.cjs')

const tagJob = workflow.jobs['release-tag']
const planStep = tagJob.steps.find((step) => step.id === 'plan')
const notesStep = tagJob.steps.find((step) => step.id === 'release-notes')
const reserveStep = tagJob.steps.find((step) => /Reserve the release tag/.test(step.name || ''))
const SHIPPED = 'a'.repeat(40)
const EARLIER = 'b'.repeat(40)
// 附注 tag 的 ref 指向 tag 对象而不是 commit，要再解一层。
const TAG_OBJECT_SHA = 'f'.repeat(40)

// 注释行不算：注释里会说明为什么不用某种写法。
function commandLines(script) {
  return String(script || '').split('\n').filter((line) => line.trim() && !/^\s*#/.test(line))
}

test('the release tag is reserved before anything is built', () => {
  // 出包作业不等它的话，tag 要到一个多小时之后才建，又回到 0.2.14 的样子。
  assert.equal(tagJob.needs, undefined)
  assert.equal(workflow.jobs['vendor-orca-build'].needs, 'release-tag')
  for (const job of [windowsJob, macosJob]) {
    assert.deepEqual(job.needs, ['release-tag', 'vendor-orca-build'])
    assert.doesNotMatch(String(job.if), /always\(\)|failure\(\)|cancelled\(\)/)
  }
  for (const job of [linuxChecksJob, linuxBrowserJob]) {
    assert.equal(job.needs, 'release-tag')
    // if 里写了 always() 之类，占 tag 失败了照样出包。
    assert.doesNotMatch(String(job.if), /always\(\)|failure\(\)|cancelled\(\)/)
  }
  // 不设 if：被跳过会把后面的作业全部带着跳过，表现是「什么都没出」。
  assert.equal(tagJob.if, undefined)
  // 先判断、再动手，判断失败时动手那一步不跑。
  assert.ok(tagJob.steps.indexOf(planStep) >= 0 && tagJob.steps.indexOf(reserveStep) > tagJob.steps.indexOf(planStep))
  for (const step of [planStep, reserveStep]) {
    assert.equal(step.if, undefined)
    assert.equal(step['continue-on-error'], undefined)
  }
  // tag 没占好时收尾那一步不能跑起来，那样它又要自己去建 tag。
  const publishes = (reserved) => evaluateCondition(publishJob.if, {
    needs: { 'release-tag': reserved, 'windows-build': 'success', 'macos-build': 'success' },
    inputs: { platforms: 'both' },
  })
  assert.equal(publishes('success'), true)
  for (const reserved of ['failure', 'skipped', 'cancelled']) assert.equal(publishes(reserved), false, reserved)
})

test('even a macOS-only publish checks the release notes before reserving the tag', () => {
  const check = tagJob.steps.indexOf(notesStep)
  assert.ok(check > tagJob.steps.indexOf(planStep) && check < tagJob.steps.indexOf(reserveStep))
  assert.equal(notesStep.if, "${{ steps.plan.outputs.action != 'none' }}")
  assert.equal(notesStep['continue-on-error'], undefined)
  assert.equal(evaluateCondition(publishJob.if, {
    inputs: { platforms: 'macos' },
    needs: { 'release-tag': 'failure', 'windows-build': 'skipped', 'macos-build': 'success' },
  }), false)
})

test('only the tag job and the approved publish job can write to the repository', () => {
  const writers = Object.entries(workflow.jobs)
    .filter(([, job]) => job.permissions?.contents === 'write')
    .map(([id]) => id)
  assert.deepEqual(writers, ['release-tag', 'publish'])
  assert.deepEqual(tagJob.permissions, { contents: 'write' })
  assert.equal(tagJob.environment, undefined)
  assert.doesNotMatch(YAML.stringify(tagJob), /secrets\./)
})

test('the tag job installs nothing, so no third-party code ever holds its write token', () => {
  // 批准之前就拿着写权限的只有它。装了依赖，任何一个包的安装脚本、被 require 到的代码
  // 都拿得到这个令牌，所以它只跑 gh、curl 和仓库里不依赖第三方包的脚本；下面跑判断那一步
  // 时也不给它 node_modules。
  for (const step of tagJob.steps) {
    for (const line of commandLines(step.run)) assert.doesNotMatch(line, /^\s*(?:npm|npx|yarn|pnpm|corepack)\b/, line)
    if (/actions\/setup-node@/.test(String(step.uses || ''))) assert.equal(step.with?.cache, undefined)
    if (/actions\/checkout@/.test(String(step.uses || ''))) assert.equal(step.with?.['persist-credentials'], false)
  }
  for (const line of commandLines(reserveStep.run)) {
    assert.doesNotMatch(line, /^\s*(?:node|git)\b/, line)
    // 不用 PATCH 改 ref：那等于推一次从旧提交到新提交的更新，两次触发之间合进过改
    // 工作流的提交就会被拒。
    assert.doesNotMatch(line, /--method PATCH|force=/, line)
  }
  for (const line of commandLines(planStep.run)) assert.doesNotMatch(line, /--method|^\s*git\b|gh release/, line)
  // 线上每一份清单都要看：漏一个平台，那个平台已经发过这一版也会被当成没发过。
  assert.ok(String(planStep.run).includes(MANIFEST_LOOP), `判断那一步要列全清单：「${MANIFEST_LOOP}」`)
})

test('the tag plan creates, keeps or moves the tag only while the version has never shipped', () => {
  const plan = (options) => planReleaseTag({ version: '0.2.15', shippedSha: SHIPPED, ...options })
  const older = {
    'latest.yml': manifestText('0.2.14', 'windows'),
    'latest-mac.yml': manifestText('0.2.14', 'mac', 'XingMang-AI-Manager-0.2.14-arm64-mac.zip'),
  }
  assert.deepEqual(plan({}), { action: 'create' })
  assert.deepEqual(plan({ liveManifests: older, statusText: JSON.stringify({ badVersions: ['0.2.10'] }) }), { action: 'create' })
  // 重跑，或者同一个提交上补发另一个平台：Release 和线上清单都已经是这一版也照样留着。
  assert.deepEqual(plan({ tagTarget: SHIPPED, releaseExists: true, liveManifests: { 'latest.yml': manifestText('0.2.15', 'windows') } }), { action: 'keep' })
  // 上一次触发占了 tag、没发出去就取消，合进修复后重新触发（「补进来重出包」）。
  assert.deepEqual(plan({ tagTarget: EARLIER, liveManifests: older }), { action: 'move', from: EARLIER })
  // 这个作业不装 yaml，带引号、带注释也认得。光有版本号不能确认平台。
  const quoted = older['latest.yml'].replace('version: 0.2.14', "version: '0.2.14' # 上一版")
  assert.deepEqual(plan({ tagTarget: EARLIER, liveManifests: { 'latest.yml': quoted } }), { action: 'move', from: EARLIER })
  assert.throws(() => plan({ tagTarget: EARLIER, liveManifests: { 'latest.yml': "version: '0.2.14' # 上一版\nfiles: []\n" } }), /读回来看不懂/)
  assert.throws(() => plan({ tagTarget: EARLIER, liveManifests: { 'latest.yml': older['latest-mac.yml'] } }), /读回来看不懂/)
})

test('the tag plan refuses a version that already shipped or was withdrawn', () => {
  const plan = (options) => planReleaseTag({ version: '0.2.15', shippedSha: SHIPPED, ...options })
  // GitHub 上已经有这一版的 Release：tag 指着当初发的那个提交，绝不挪。
  assert.throws(() => plan({ tagTarget: EARLIER, releaseExists: true }), /v0\.2\.15 已经从 bbbbbbb 发过/)
  // 没有 Release 却已经上过更新源（收尾那一步失败过）：一样不挪。
  assert.throws(
    () => plan({ tagTarget: EARLIER, liveManifests: { 'latest-mac.yml': manifestText('0.2.15', 'mac', 'XingMang-AI-Manager-0.2.15-arm64-mac.zip') } }),
    /v0\.2\.15 已经从 bbbbbbb 上过更新源/,
  )
  // 线上是这一版却没有 tag：说不清当初是从哪个提交发的，建在这次的提交上可能就建错了。
  assert.throws(() => plan({ liveManifests: { 'latest.yml': manifestText('0.2.15', 'windows') } }), /仓库里却没有 v0\.2\.15/)
  assert.throws(
    () => plan({ liveManifests: { 'latest-linux-arm64.yml': manifestText('0.2.16', 'deb', 'xingmang-ai-manager_0.2.16_arm64.deb') } }),
    /更高的 0\.2\.16/,
  )
  // #548：撤回过的版本。
  assert.throws(() => plan({ statusText: JSON.stringify({ badVersions: ['v0.2.15'] }) }), /0\.2\.15 已经被撤回/)
  assert.throws(() => plan({ tagTarget: EARLIER, statusText: JSON.stringify({ badVersions: ['0.2.15'] }) }), /已经被撤回/)
  // tag 就在这次的提交上也一样：撤回过的、线上已经更高的版本，同一个提交也不能再发。
  assert.throws(() => plan({ tagTarget: SHIPPED, statusText: JSON.stringify({ badVersions: ['0.2.15'] }) }), /已经被撤回/)
  assert.throws(() => plan({ tagTarget: SHIPPED, liveManifests: { 'latest.yml': manifestText('0.2.16', 'windows') } }), /更高的 0\.2\.16/)
  // 查不清的一律当成「不能动」，不当成「没有」。
  assert.throws(() => plan({ liveManifests: { 'latest.yml': '<!doctype html><html></html>' } }), /latest\.yml 读回来看不懂/)
  // 没有 version 那一行、有两行、只在缩进里出现、或者不是版本号，都算看不懂。
  for (const text of ['files: []\n', 'version: 0.2.14\nversion: 0.2.15\n', 'files:\n  - version: 0.2.15\n', 'version: 0.2.x\n']) {
    assert.throws(() => plan({ liveManifests: { 'latest.yml': text } }), /latest\.yml 读回来看不懂/, JSON.stringify(text))
  }
  assert.throws(() => plan({ statusText: '<!doctype html><html></html>' }), /service-status\.json 读回来看不懂/)
  assert.throws(() => plan({ statusText: JSON.stringify({ badVersions: '0.2.15' }) }), /撤回名单格式不对/)
  const malformed = [
    { version: '0.2' },
    { version: '0.2.15\naction=move' },
    { shippedSha: 'main' },
    { tagTarget: 'refs/heads/main' },
    { tagTarget: `${EARLIER}\n` },
  ]
  for (const options of malformed) assert.throws(() => plan(options), ReleaseTagPlanError, JSON.stringify(options))
})

// 下面把工作流里的那几段 `run` 真的跑起来，所以要一个 POSIX shell 和能当可执行文件用的
// 打桩脚本。这几个作业都 runs-on: ubuntu-latest，这些脚本永远不会在 Windows 上执行，
// 所以 Windows 分片上跳过的是「跑不起来的环境」，不是「在 Windows 上不成立的断言」——
// Linux 与 macOS 分片照跑，覆盖没有减少。
const SHELL_PATH = '/bin/bash'
const shellUnavailable = process.platform === 'win32' || !fs.existsSync(SHELL_PATH)
const posixOnly = { skip: shellUnavailable && `需要 ${SHELL_PATH}，这几个作业只在 ubuntu-latest 上跑` }

function readOutputs(file) {
  const outputs = {}
  if (!fs.existsSync(file)) return outputs
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const separator = line.indexOf('=')
    if (separator > 0) outputs[line.slice(0, separator)] = line.slice(separator + 1)
  }
  return outputs
}

// 判断那一步在没有 node_modules 的地方跑：这个作业不装依赖，脚本哪天在顶层 require 了
// 第三方包，要到发布那天才会在这一步炸掉。复制一份 scripts 而不是链接过去：Node 顺着
// 链接的真实路径往上找，还是会找到仓库里的 node_modules。
let scriptsWithoutDependencies = null
test.after(() => {
  if (scriptsWithoutDependencies) fs.rmSync(path.dirname(scriptsWithoutDependencies), { recursive: true, force: true })
})

function copyScriptsWithoutDependencies() {
  if (!scriptsWithoutDependencies) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-scripts-'))
    fs.cpSync(path.join(root, 'scripts'), path.join(directory, 'scripts'), { recursive: true })
    scriptsWithoutDependencies = path.join(directory, 'scripts')
  }
  return scriptsWithoutDependencies
}

// 判断那一步：gh 桩按 matching-refs / git/tags / releases 回话，curl 桩从一个本地「更新
// 目录」取文件，取不到时和真的服务器一样把 404 页面写进输出文件。两个列表接口都分页：
// 不带 --paginate 只回第一页，而要找的那一项总排在后面。
function runPlanStep({
  version = '0.2.15',
  confirm = version,
  platforms = 'all',
  sites = platforms === 'linux' ? 'xm' : 'xm api',
  publishLinux = '',
  // 默认不挂代码里的 Linux 暂停，下面这些用例测的是开关本身；暂停另有一条用例。
  linuxHold = '',
  ref = 'refs/heads/main',
  tagSha = null,
  annotated = false,
  lookupFails = false,
  releases = [],
  olderReleases = 0,
  releasesFail = false,
  live = {},
  liveCodes = {},
  // 历史站目录（0.2.27 起）里线上的文件。
  historyLive = sites === 'xm' ? {
    'latest.yml': manifestText('0.2.14', 'windows'),
    'latest-mac.yml': manifestText('0.2.14', 'mac', 'XingMang-AI-Manager-0.2.14-arm64-mac.zip'),
    'service-status.json': '{}',
  } : {},
  fragments = [],
} = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-plan-'))
  const binDirectory = path.join(workspace, 'bin')
  const served = path.join(workspace, 'served')
  const historyServed = path.join(workspace, 'served-api')
  const changes = path.join(workspace, 'changes', 'unreleased')
  for (const directory of [binDirectory, served, historyServed, changes]) fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ version }))
  // 和仓库里一样，说明和模板一直在，它们不算分片。
  for (const name of ['README.md', 'TEMPLATE.md.example', ...fragments]) {
    fs.writeFileSync(path.join(changes, name), '## 开发\n\n- 条目。\n')
  }
  fs.symlinkSync(copyScriptsWithoutDependencies(), path.join(workspace, 'scripts'))
  for (const [name, text] of Object.entries(live)) fs.writeFileSync(path.join(served, name), text)
  for (const [name, text] of Object.entries(historyLive)) fs.writeFileSync(path.join(historyServed, name), text)
  const logPath = path.join(workspace, 'commands.log')
  const outputPath = path.join(workspace, 'github-output')
  // matching-refs 按前缀匹配：v0.2.150 也会被列出来，只能认完整的 ref 名。
  const firstRefPage = `printf 'refs/tags/v%s0 commit %s\\n' ${JSON.stringify(version)} ${JSON.stringify('c'.repeat(40))}`
  const laterRefPages = tagSha === null
    ? ':'
    : `printf 'refs/tags/v%s %s %s\\n' ${JSON.stringify(version)} ${annotated ? `tag ${JSON.stringify(TAG_OBJECT_SHA)}` : `commit ${JSON.stringify(tagSha)}`}`
  const [firstRelease, ...laterReleases] = releases
  const releasePage = (tags) => tags.map((tag) => `printf '%s\\n' ${JSON.stringify(tag)}`).join('; ') || ':'
  // olderReleases：再在后面几页补上这么多个老版本，列表就有几百 KB 长。
  const olderPages = olderReleases > 0 ? `; for index in $(seq 1 ${olderReleases}); do printf 'v0.0.%s\\n' "$index"; done` : ''
  const ghStub = `#!/bin/bash
printf 'gh %s\\n' "$*" >> ${JSON.stringify(logPath)}
paginate=''
case " $* " in *' --paginate '*) paginate=1 ;; esac
case "$*" in
  *'/git/matching-refs/tags/'*)
    ${lookupFails ? `echo 'gh: Server Error (HTTP 502)' >&2; exit 1` : `${firstRefPage}; if [ -n "$paginate" ]; then ${laterRefPages}; fi`} ;;
  *'/git/tags/'*) printf '%s\\n' ${JSON.stringify(tagSha || '')} ;;
  *'/releases'*)
    ${releasesFail ? `echo 'gh: Server Error (HTTP 502)' >&2; exit 1` : `${releasePage(firstRelease ? [firstRelease] : [])}; if [ -n "$paginate" ]; then ${releasePage(laterReleases)}${olderPages}; fi`} ;;
esac
exit 0
`
  // 最后一个参数是地址；liveCodes 里点了名的文件回那个状态码，其余按目录分站、按文件名去
  // served（历史站是 served-api）里找，没有就是 404。
  const forced = Object.entries(liveCodes)
    .map(([name, code]) => `  ${JSON.stringify(name)}) printf '<html>%s</html>' ${code} > "$output"; printf ${code}; exit 0 ;;`)
  const curlStub = `#!/bin/bash
printf 'curl %s\\n' "$*" >> ${JSON.stringify(logPath)}
output=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  shift
done
name=$(basename "$1")
case "$name" in
${forced.join('\n')}
esac
case "$1" in
  */xingmang-manager-api/*) directory=${JSON.stringify(historyServed)} ;;
  *) directory=${JSON.stringify(served)} ;;
esac
if [ -f "$directory/$name" ]; then
  cp "$directory/$name" "$output"
  printf 200
else
  printf '<!doctype html><html><body>404 Not Found</body></html>' > "$output"
  printf 404
fi
`
  for (const [name, body] of [['gh', ghStub], ['curl', curlStub]]) {
    const executable = path.join(binDirectory, name)
    fs.writeFileSync(executable, body)
    fs.chmodSync(executable, 0o755)
  }
  const result = spawnSync(SHELL_PATH, ['-c', planStep.run], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: `${binDirectory}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: workspace,
      RUNNER_TEMP: workspace,
      GITHUB_OUTPUT: outputPath,
      GITHUB_REPOSITORY: 'xufei5620/xingmang-ai-manager',
      GH_TOKEN: 'stub',
      CONFIRM_VERSION: confirm,
      PLATFORMS: platforms,
      SITES: sites,
      PUBLISH_LINUX: publishLinux,
      LINUX_PUBLISH_HOLD: linuxHold,
      DISPATCH_REF: ref,
      SHIPPED_SHA: SHIPPED,
    },
  })
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  const outputs = readOutputs(outputPath)
  fs.rmSync(workspace, { recursive: true, force: true })
  return { status: result.status, output: result.stdout + result.stderr, log, outputs }
}

test('a Linux-only run with Linux publishing off neither checks nor reserves a tag', posixOnly, () => {
  for (const publishLinux of ['', 'false']) {
    const run = runPlanStep({ platforms: 'linux', publishLinux })
    assert.equal(run.status, 0, run.output)
    assert.deepEqual(run.outputs, { action: 'none' })
    assert.equal(run.log, '')
  }
  // 开关照 GitHub 表达式的规矩不分大小写：TRUE 也算打开，这次要对外发，就得占 tag。
  const on = runPlanStep({ platforms: 'linux', publishLinux: 'TRUE' })
  assert.equal(on.status, 0, on.output)
  assert.deepEqual(on.outputs, { tag: 'v0.2.15', action: 'create' })
})

test('while Linux is held back in code, a run that would ship Linux stops before any tag is looked at', posixOnly, () => {
  // 仓库变量只有能改仓库设置的人能动，代码里的这道暂停只能把 Linux 关上：开关开着、这次又选了
  // Linux，就在占 tag、出包之前停下。2026-11-09 yoyo「Linux先不发」时在工作流里挂过一行，
  // Linux 首发前解除了；机制留着，要再挂时在工作流里写回一行理由就生效，这里拿一句假的理由测它。
  assert.match(planStep.run, /LINUX_PUBLISH_HOLD:-/)
  const hold = '测试用的暂停理由'
  for (const platforms of ['all', 'linux']) {
    for (const publishLinux of ['true', 'TRUE']) {
      const run = runPlanStep({ platforms, publishLinux, linuxHold: hold })
      const label = `${platforms}，开关 ${publishLinux}`
      assert.notEqual(run.status, 0, label)
      assert.ok(run.output.includes(`::error::Linux 暂停对外发（${hold}）`), `${label}\n${run.output}`)
      assert.ok(run.output.includes(`这次又选了 ${platforms}；什么都没动`), `${label}\n${run.output}`)
      assert.deepEqual(run.outputs, {}, label)
      assert.equal(run.log, '', label)
    }
  }
  // 不带 Linux 的发布照常占 tag：0.2.24 选 both 就只发 Windows 与 macOS。
  for (const platforms of ['both', 'windows', 'macos']) {
    const run = runPlanStep({ platforms, publishLinux: 'true', linuxHold: hold })
    assert.equal(run.status, 0, `${platforms}\n${run.output}`)
    assert.deepEqual(run.outputs, { tag: 'v0.2.15', action: 'create' }, platforms)
  }
  // 开关关着时 Linux 本来就不上传，选 all 照常发 Windows 与 macOS，只选 linux 照旧只出包。
  for (const publishLinux of ['', 'false']) {
    const all = runPlanStep({ platforms: 'all', publishLinux, linuxHold: hold })
    assert.equal(all.status, 0, all.output)
    assert.deepEqual(all.outputs, { tag: 'v0.2.15', action: 'create' })
    const linuxOnly = runPlanStep({ platforms: 'linux', publishLinux, linuxHold: hold })
    assert.equal(linuxOnly.status, 0, linuxOnly.output)
    assert.deepEqual(linuxOnly.outputs, { action: 'none' })
  }
})

test('the tag is reserved whenever the publish job could run', posixOnly, () => {
  // 判断那一步只在「这次什么都不对外发」时不占 tag。它和 publish 作业的 if 各写各的，
  // 对不上的话 publish 照样跑起来，收尾时才去建 tag，又回到 0.2.14 的样子。
  const results = (job, platforms) => (evaluateCondition(job.if, { inputs: { platforms } })
    ? ['success', 'failure', 'cancelled', 'skipped']
    : ['skipped'])
  for (const platforms of workflow.on.workflow_dispatch.inputs.platforms.options) {
    for (const publishLinux of ['', 'false', 'true', 'TRUE']) {
      let couldPublish = false
      for (const windows of results(windowsJob, platforms)) {
        for (const macos of results(macosJob, platforms)) {
          // linux-build 只在 linux-checks 跑了时才可能不是 skipped。
          for (const linux of results(linuxChecksJob, platforms)) {
            const needs = { 'release-tag': 'success', 'windows-build': windows, 'macos-build': macos, 'linux-build': linux }
            const vars = { XINGMANG_PUBLISH_LINUX: publishLinux }
            if (evaluateCondition(publishJob.if, { inputs: { platforms }, vars, needs })) couldPublish = true
          }
        }
      }
      const run = runPlanStep({ platforms, publishLinux })
      const label = `${platforms}，开关 ${JSON.stringify(publishLinux)}`
      assert.equal(run.status, 0, `${label}\n${run.output}`)
      assert.equal(run.outputs.action === 'none', !couldPublish, label)
    }
  }
})

test('a release is only dispatched from main, for the version package.json declares', posixOnly, () => {
  // release 环境只放行 main：从别处触发，Mac 出包和上传都会被环境拒掉，tag 却已经占在
  // 一个发不出去的提交上了。从这一版自己的 tag 触发也一样不行。
  // 热修分支只认 hotfix/<这次的版本号>：别的版本号的热修分支、名字多一截的都不行。
  for (const ref of [
    'refs/heads/claude/fix',
    'refs/tags/v0.2.14',
    'refs/tags/v0.2.15',
    'refs/heads/hotfix/0.2.14',
    'refs/heads/hotfix/0.2.15-extra',
    'refs/heads/hotfix/v0.2.15',
    'refs/heads/main-hotfix/0.2.15',
  ]) {
    const run = runPlanStep({ ref, tagSha: SHIPPED })
    assert.notEqual(run.status, 0, ref)
    assert.ok(run.output.includes(`::error::正式发布只能从 main（或热修分支 hotfix/0.2.15）触发，这次是 ${ref}`), run.output)
    assert.equal(run.log, '', ref)
  }
  // 产品所有者把 hotfix/<版本号> 加进 release 环境以后，从它触发和从 main 触发走同一套判断。
  const hotfix = runPlanStep({ ref: 'refs/heads/hotfix/0.2.15' })
  assert.equal(hotfix.status, 0, hotfix.output)
  assert.deepEqual(hotfix.outputs, { tag: 'v0.2.15', action: 'create' })
  // 填错版本号时，对得上分支名也不放行。
  const hotfixMismatch = runPlanStep({ ref: 'refs/heads/hotfix/0.2.16', confirm: '0.2.16' })
  assert.notEqual(hotfixMismatch.status, 0)
  assert.match(hotfixMismatch.output, /::error::版本不一致：package\.json 是 0\.2\.15，本次触发填的是 0\.2\.16/)
  assert.equal(hotfixMismatch.log, '')

  const mismatch = runPlanStep({ confirm: '0.2.16' })
  assert.notEqual(mismatch.status, 0)
  assert.match(mismatch.output, /::error::版本不一致：package\.json 是 0\.2\.15，本次触发填的是 0\.2\.16/)
  assert.equal(mismatch.log, '')
  // 下一步要把 tag 名拼进接口地址，版本号先按整串对一遍格式。
  const malformed = runPlanStep({ version: '0.2' })
  assert.notEqual(malformed.status, 0)
  assert.match(malformed.output, /::error::0\.2 不是有效的版本号/)
  assert.equal(malformed.log, '')
})

test('a release with change fragments left uncollected stops before any tag is looked at', posixOnly, () => {
  // #1086：定版时 changelog:collect 把分片全部汇总走。触发时还留着的分片，改动会进这次的
  // 包，客户看到的更新说明却一句不提，CHANGELOG 还会把它记到下一版。
  const run = runPlanStep({ fragments: ['p-10.md', 'key-name-username-group.md'] })
  assert.notEqual(run.status, 0)
  assert.match(run.output, /还有 2 个没汇总的分片：key-name-username-group\.md、p-10\.md/)
  assert.match(run.output, /::error::changes\/unreleased 里还有没汇总进这一版更新说明的分片/)
  assert.equal(run.log, '', '查 tag、读线上清单之前就停下')
  assert.deepEqual(run.outputs, {})

  // 只出 Linux 的包、不对外发的运行照常出包：main 上平时总有分片，那种运行不该被挡。
  const linuxOnly = runPlanStep({ platforms: 'linux', fragments: ['p-10.md'] })
  assert.equal(linuxOnly.status, 0, linuxOnly.output)
  assert.deepEqual(linuxOnly.outputs, { action: 'none' })
})

test('the first run of a new version plans to create its tag', posixOnly, () => {
  // Linux 两份清单线上没有：curl 桩和真的服务器一样把 404 页面写进文件，判断那一步要
  // 把它删掉，否则会被当成一份看不懂的清单。
  const run = runPlanStep({
    live: {
      'latest.yml': manifestText('0.2.14', 'windows'),
      'latest-mac.yml': manifestText('0.2.14', 'mac', 'XingMang-AI-Manager-0.2.14-arm64-mac.zip'),
      'service-status.json': JSON.stringify({ badVersions: ['0.2.10'] }),
    },
  })
  assert.equal(run.status, 0, run.output)
  assert.deepEqual(run.outputs, { tag: 'v0.2.15', action: 'create' })
  for (const manifest of UPDATE_MANIFEST_NAMES) assert.ok(run.log.includes(`/${manifest}\n`), `判断要读线上的 ${manifest}`)
  assert.doesNotMatch(run.log, /--method/)
})

test('a rerun on the commit the tag already points at keeps it unless the version was withdrawn or overtaken', posixOnly, () => {
  // 同一个提交上重跑、补发另一个平台：线上已经是这一版也照样留着。
  for (const annotated of [false, true]) {
    const run = runPlanStep({ tagSha: SHIPPED, annotated, live: { 'latest.yml': manifestText('0.2.15', 'windows') } })
    assert.equal(run.status, 0, run.output)
    assert.deepEqual(run.outputs, { tag: 'v0.2.15', action: 'keep' })
  }
  // 留着 tag 也要看线上：撤回过的、已经被更高版本盖过的，同一个提交也不能再出包，否则要
  // 等一个多小时、批过一次，到上传前那道关才停。
  const withdrawn = runPlanStep({ tagSha: SHIPPED, live: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.15'] }) } })
  assert.notEqual(withdrawn.status, 0)
  assert.match(withdrawn.output, /::error::0\.2\.15 已经被撤回/)
  const overtaken = runPlanStep({ tagSha: SHIPPED, live: { 'latest.yml': manifestText('0.2.16', 'windows') } })
  assert.notEqual(overtaken.status, 0)
  assert.match(overtaken.output, /::error::线上的 latest\.yml 已经是更高的 0\.2\.16/)
  for (const run of [withdrawn, overtaken]) assert.equal(run.outputs.action, undefined)
})

test('a tag left by a run that never shipped is planned to move to the commit being built', posixOnly, () => {
  // 只认完整的 tag 名：v0.2.150 的 Release 不算这一版的。
  const run = runPlanStep({ tagSha: EARLIER, releases: ['v0.2.150', 'v0.2.14'], live: { 'latest.yml': manifestText('0.2.14', 'windows') } })
  assert.equal(run.status, 0, run.output)
  assert.deepEqual(run.outputs, { tag: 'v0.2.15', action: 'move', from: EARLIER })
})

test('a version that already shipped is refused before anything is built', posixOnly, () => {
  // 原来要等一个多小时出完包、批过一次，到上传前那道关才发现。这一版的 Release 排在
  // 第二页：不带 --paginate 就看不见它，会被当成没发过、把 tag 挪走。
  const released = runPlanStep({ tagSha: EARLIER, releases: ['v0.2.150', 'v0.2.15'] })
  assert.notEqual(released.status, 0)
  assert.match(released.output, /::error::v0\.2\.15 已经从 bbbbbbb 发过/)

  const live = runPlanStep({ tagSha: EARLIER, live: { 'latest-mac.yml': manifestText('0.2.15', 'mac', 'XingMang-AI-Manager-0.2.15-arm64-mac.zip') } })
  assert.notEqual(live.status, 0)
  assert.match(live.output, /::error::v0\.2\.15 已经从 bbbbbbb 上过更新源/)

  const withdrawn = runPlanStep({ live: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.15'] }) } })
  assert.notEqual(withdrawn.status, 0)
  assert.match(withdrawn.output, /::error::0\.2\.15 已经被撤回/)
  for (const run of [released, live, withdrawn]) assert.equal(run.outputs.action, undefined)
})

test('a long Release list cannot hide the Release this version already has', posixOnly, () => {
  // 列表从新到旧排，这一版排在最前面。经管道喂给 grep -q 的话，它一找到就退出，后面
  // 还没写完的几百 KB 让 printf 被 SIGPIPE 打断，pipefail 下判断算「没有」，tag 就被挪走。
  const run = runPlanStep({ tagSha: EARLIER, releases: ['v0.2.15'], olderReleases: 50000 })
  assert.notEqual(run.status, 0)
  assert.match(run.output, /::error::v0\.2\.15 已经从 bbbbbbb 发过/)
  assert.equal(run.outputs.action, undefined)
})

test('anything the plan cannot read stops it instead of being read as nothing there', posixOnly, () => {
  const lookup = runPlanStep({ lookupFails: true })
  assert.notEqual(lookup.status, 0)
  assert.match(lookup.output, /::error::查不了 v0\.2\.15 是否已存在/)

  const releases = runPlanStep({ tagSha: EARLIER, releasesFail: true })
  assert.notEqual(releases.status, 0)
  assert.match(releases.output, /::error::查不了 v0\.2\.15 有没有 Release/)

  const manifest = runPlanStep({ liveCodes: { 'latest-mac.yml': 502 } })
  assert.notEqual(manifest.status, 0)
  assert.match(manifest.output, /::error::读取线上 latest-mac\.yml 失败（HTTP 502）/)

  const status = runPlanStep({ liveCodes: { 'service-status.json': 500 } })
  assert.notEqual(status.status, 0)
  assert.match(status.output, /::error::读取线上 service-status\.json 失败（HTTP 500）/)
  for (const run of [lookup, releases, manifest, status]) assert.equal(run.outputs.action, undefined)
})

// 0.2.27 起历史站那套有自己的目录：这一版只要在那边撤回过、已经更高或者已经是它，一样停在占 tag 之前。
test('the tag plan reads the history-site feed too and refuses what shipped or was withdrawn there', () => {
  const plan = (options) => planReleaseTag({ version: '0.2.26', shippedSha: SHIPPED, ...options })
  assert.deepEqual(plan({ apiLiveManifests: {}, apiStatusText: null }), { action: 'create' })
  assert.deepEqual(plan({ apiLiveManifests: { 'latest.yml': manifestText('0.2.25', 'api windows') } }), { action: 'create' })
  assert.throws(() => plan({ apiLiveManifests: {}, apiStatusText: JSON.stringify({ badVersions: ['0.2.26'] }) }), /0\.2\.26 已经在历史站被撤回/)
  assert.throws(() => plan({ apiLiveManifests: { 'latest-mac.yml': manifestText('0.2.27', 'api mac', 'XingMang-AI-Manager-0.2.27-arm64-mac.zip') } }), /历史站线上的 latest-mac\.yml 已经是更高的 0\.2\.27/)
  assert.throws(() => plan({ apiLiveManifests: { 'latest.yml': manifestText('0.2.26', 'api windows') } }), /历史站线上的 latest\.yml 已经是 0\.2\.26，仓库里却没有 v0\.2\.26/)
  assert.throws(() => plan({ apiLiveManifests: { 'latest.yml': '<!doctype html>' } }), /历史站线上的 latest\.yml 读回来看不懂/)
  assert.throws(() => plan({ apiLiveManifests: {}, apiStatusText: '<html>' }), /历史站线上的 service-status\.json 读回来看不懂/)
  // 同一个提交上重跑：两个站都已经是这一版也照样留着。
  assert.deepEqual(plan({ tagTarget: SHIPPED, apiLiveManifests: { 'latest.yml': manifestText('0.2.26', 'api windows') } }), { action: 'keep' })
  // 星芒站撤回的话还是原来那句。
  assert.throws(() => plan({ statusText: JSON.stringify({ badVersions: ['0.2.26'] }), apiLiveManifests: {} }), /0\.2\.26 已经被撤回/)
})

test('the tag plan step reads the history-site directory on a two-site Windows or macOS release', posixOnly, () => {
  const withdrawn = runPlanStep({ version: '0.2.26', platforms: 'all', historyLive: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.26'] }) } })
  assert.notEqual(withdrawn.status, 0)
  assert.match(withdrawn.output, /0\.2\.26 已经在历史站被撤回/)
  assert.match(withdrawn.log, /https:\/\/updatesnew\.shenfengwl\.fun\/xingmang-manager-api\/latest\.yml/)
  assert.doesNotMatch(withdrawn.log, /--method/)

  const first = runPlanStep({ version: '0.2.26', platforms: 'macos' })
  assert.equal(first.status, 0, first.output)
  assert.equal(first.outputs.action, 'create')
  assert.match(first.log, /xingmang-manager-api\/service-status\.json/)

  // 只出 Linux 也共用同一个 tag。历史站撤回过它时不能当新版本重新占用。
  const linux = runPlanStep({ version: '0.2.26', platforms: 'linux', publishLinux: 'true', historyLive: {
    'latest.yml': manifestText('0.2.25', 'windows'),
    'latest-mac.yml': manifestText('0.2.25', 'mac', 'XingMang-AI-Manager-0.2.25-arm64-mac.zip'),
    'service-status.json': JSON.stringify({ badVersions: ['0.2.26'] }),
  } })
  assert.notEqual(linux.status, 0, linux.output)
  assert.match(linux.output, /0\.2\.26 已经在历史站被撤回/)
  assert.match(linux.log, /xingmang-manager-api\/service-status\.json/)
  assert.doesNotMatch(linux.log, /--method/)
})

// 动手的那一步：gh 桩记着 tag 现在指向哪里（空串是没有），建、删都会改它，后面的查询
// 读到的就是改过之后的样子。raceTo：建 tag 被拒的同时，别处刚好把它建在了这个提交上。
function runReserveStep({
  action,
  tag = 'v0.2.15',
  confirm = '0.2.15',
  from = '',
  current = '',
  annotated = false,
  lookupFails = false,
  createFails = false,
  raceTo = '',
  deleteFails = false,
}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-reserve-'))
  const binDirectory = path.join(workspace, 'bin')
  fs.mkdirSync(binDirectory)
  const logPath = path.join(workspace, 'commands.log')
  const statePath = path.join(workspace, 'tag-target')
  fs.writeFileSync(statePath, current)
  const create = createFails
    ? `${raceTo ? `printf '%s' ${JSON.stringify(raceTo)} > "$state"; ` : ''}echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1`
    : `for argument in "$@"; do case "$argument" in sha=*) printf '%s' "\${argument#sha=}" > "$state" ;; esac; done; exit 0`
  const lookup = lookupFails
    ? `echo 'gh: Server Error (HTTP 502)' >&2; exit 1`
    : `printf 'refs/tags/%s0 commit %s\\n' "$TAG" ${JSON.stringify('c'.repeat(40))}
    target=$(cat "$state")
    if [ -n "$target" ]; then printf 'refs/tags/%s %s\\n' "$TAG" ${annotated ? `"tag ${TAG_OBJECT_SHA}"` : '"commit $target"'}; fi`
  const ghStub = `#!/bin/bash
printf 'gh %s\\n' "$*" >> ${JSON.stringify(logPath)}
state=${JSON.stringify(statePath)}
case "$*" in
  *'--method POST '*)
    ${create} ;;
  *'--method DELETE '*)
    ${deleteFails ? `echo 'gh: Not Found (HTTP 404)' >&2; exit 1` : `: > "$state"; exit 0`} ;;
  *'/git/matching-refs/tags/'*)
    ${lookup} ;;
  *'/git/tags/'*) cat "$state"; echo ;;
esac
exit 0
`
  const executable = path.join(binDirectory, 'gh')
  fs.writeFileSync(executable, ghStub)
  fs.chmodSync(executable, 0o755)
  const result = spawnSync(SHELL_PATH, ['-c', reserveStep.run], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: `${binDirectory}:/usr/bin:/bin`,
      HOME: workspace,
      GITHUB_REPOSITORY: 'xufei5620/xingmang-ai-manager',
      GH_TOKEN: 'stub',
      ACTION: action,
      TAG: tag,
      PLANNED_FROM: from,
      CONFIRM_VERSION: confirm,
      SHIPPED_SHA: SHIPPED,
    },
  })
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  const target = fs.readFileSync(statePath, 'utf8')
  fs.rmSync(workspace, { recursive: true, force: true })
  return { status: result.status, output: result.stdout + result.stderr, log, target }
}

const CREATE_TAG = `gh api --method POST repos/xufei5620/xingmang-ai-manager/git/refs -f ref=refs/tags/v0.2.15 -f sha=${SHIPPED} --silent`
const DELETE_TAG = 'gh api --method DELETE repos/xufei5620/xingmang-ai-manager/git/refs/tags/v0.2.15 --silent'

test('nothing is reserved when nothing will be published', posixOnly, () => {
  const run = runReserveStep({ action: 'none', tag: '' })
  assert.equal(run.status, 0, run.output)
  assert.equal(run.log, '')
})

test('the reservation refuses a malformed plan and never passes it to the API', posixOnly, () => {
  const cases = [
    [{ action: '' }, /看不懂上一步给的结论/],
    [{ action: 'delete' }, /看不懂上一步给的结论/],
    [{ action: 'create', tag: '' }, /tag 名字不对/],
    [{ action: 'create', tag: 'main' }, /tag 名字不对/],
    [{ action: 'create', tag: 'v0.2.15/../../heads/main' }, /tag 名字不对/],
    // grep 按行匹配，夹一个换行就能混过去；这里必须按整串对。
    [{ action: 'create', tag: 'v0.2.15\nmain' }, /tag 名字不对/],
    // 只动这一次要发的那个版本的 tag。
    [{ action: 'create', tag: 'v0.2.14' }, /tag 名字不对/],
    [{ action: 'move', from: '' }, /原来指向哪个提交不对/],
    [{ action: 'move', from: `${EARLIER}\nmain` }, /原来指向哪个提交不对/],
  ]
  for (const [options, message] of cases) {
    const run = runReserveStep(options)
    const label = JSON.stringify(options)
    assert.notEqual(run.status, 0, label)
    assert.match(run.output, message, label)
    assert.equal(run.log, '', label)
  }
})

test('create puts the tag on the commit being built, through the API', posixOnly, () => {
  // GITHUB_TOKEN 推不了新 ref（0.2.8 的 git push 就是这样红的），走 API。
  const run = runReserveStep({ action: 'create' })
  assert.equal(run.status, 0, run.output)
  assert.equal(run.target, SHIPPED)
  assert.ok(run.log.split('\n').includes(CREATE_TAG), run.log)
  // 判断之后、动手之前，别处刚好把它建在了这次的提交上：不再建。
  const again = runReserveStep({ action: 'create', current: SHIPPED })
  assert.equal(again.status, 0, again.output)
  assert.doesNotMatch(again.log, /--method/)
})

test('create stops when the tag appeared on another commit after the plan', posixOnly, () => {
  const run = runReserveStep({ action: 'create', current: EARLIER })
  assert.notEqual(run.status, 0)
  assert.match(run.output, /::error::v0\.2\.15 在检查之后被建在了 b{40} 上/)
  assert.doesNotMatch(run.log, /--method/)
  assert.equal(run.target, EARLIER)
})

test('a refused create tells the owner to dispatch again from the latest main', posixOnly, () => {
  // 触发到占 tag 之间通常只有一两分钟（排在前一次发布后面时要等它跑完），这期间 main 又
  // 合进改工作流的提交，GitHub 就不让这个令牌在这次的提交上建 tag。什么都还没发，重新
  // 触发就好。
  const refused = runReserveStep({ action: 'create', createFails: true })
  assert.notEqual(refused.status, 0)
  assert.match(refused.output, /::error::GitHub 不让在 a{40} 上建 v0\.2\.15/)
  assert.match(refused.output, /从最新的 main 重新触发/)
  assert.equal(refused.target, '')
  // 建不上是因为别处刚好建在了同一个提交上：照样算占好。
  const raced = runReserveStep({ action: 'create', createFails: true, raceTo: SHIPPED })
  assert.equal(raced.status, 0, raced.output)
  const lost = runReserveStep({ action: 'create', createFails: true, raceTo: EARLIER })
  assert.notEqual(lost.status, 0)
  assert.match(lost.output, /::error::GitHub 不让在 a{40} 上建 v0\.2\.15/)
})

test('keep only passes while the tag still points at the commit being built', posixOnly, () => {
  for (const annotated of [false, true]) {
    const run = runReserveStep({ action: 'keep', current: SHIPPED, annotated })
    assert.equal(run.status, 0, run.output)
    assert.doesNotMatch(run.log, /--method/)
    if (annotated) assert.match(run.log, /gh api repos\/.*\/git\/tags\/f{40}/)
  }
  for (const current of [EARLIER, '']) {
    const run = runReserveStep({ action: 'keep', current })
    assert.notEqual(run.status, 0, current)
    assert.match(run.output, /::error::v0\.2\.15 在检查之后变了/)
    assert.doesNotMatch(run.log, /--method/)
  }
})

test('move deletes the tag a cancelled run left and recreates it on the commit being built', posixOnly, () => {
  const run = runReserveStep({ action: 'move', from: EARLIER, current: EARLIER })
  assert.equal(run.status, 0, run.output)
  assert.equal(run.target, SHIPPED)
  const lines = run.log.split('\n')
  assert.ok(lines.indexOf(DELETE_TAG) >= 0 && lines.indexOf(CREATE_TAG) > lines.indexOf(DELETE_TAG), run.log)
  // 判断之后、动手之前，别处刚好把它挪到了这次的提交上：什么都不做。
  const done = runReserveStep({ action: 'move', from: EARLIER, current: SHIPPED })
  assert.equal(done.status, 0, done.output)
  assert.doesNotMatch(done.log, /--method/)
})

test('move leaves the tag alone when it changed since the plan or cannot be deleted', posixOnly, () => {
  const changed = runReserveStep({ action: 'move', from: EARLIER, current: 'c'.repeat(40) })
  assert.notEqual(changed.status, 0)
  assert.match(changed.output, /::error::v0\.2\.15 在检查之后变了（现在指向 c{40}）/)
  assert.doesNotMatch(changed.log, /--method/)
  assert.equal(changed.target, 'c'.repeat(40))
  // 判断时还在、这会儿不在了：有人在动它，不接着建。判断和动手在同一个作业里，重跑时
  // 一起重来，那时它会被判成「还没有」直接建。
  const vanished = runReserveStep({ action: 'move', from: EARLIER, current: '' })
  assert.notEqual(vanished.status, 0)
  assert.match(vanished.output, /::error::v0\.2\.15 在检查之后变了（现在指向 （没有））/)
  assert.doesNotMatch(vanished.log, /--method/)

  const stuck = runReserveStep({ action: 'move', from: EARLIER, current: EARLIER, deleteFails: true })
  assert.notEqual(stuck.status, 0)
  assert.match(stuck.output, /::error::删不掉还指向 b{40} 的旧 v0\.2\.15/)
  assert.doesNotMatch(stuck.log, /--method POST/)
  assert.equal(stuck.target, EARLIER)

  // 删掉之后建不上：那一版本来就没发出去过，从最新的 main 重新触发会直接建。
  const refused = runReserveStep({ action: 'move', from: EARLIER, current: EARLIER, createFails: true })
  assert.notEqual(refused.status, 0)
  assert.match(refused.output, /从最新的 main 重新触发/)
})

test('a failing lookup is never read as no tag when reserving', posixOnly, () => {
  for (const action of ['create', 'keep', 'move']) {
    const run = runReserveStep({ action, from: EARLIER, current: EARLIER, lookupFails: true })
    assert.notEqual(run.status, 0, action)
    assert.match(run.output, /::error::查不了 v0\.2\.15 现在指向哪里/, action)
    assert.doesNotMatch(run.log, /--method/, action)
  }
})

// 收尾那一步排在上传产物与覆盖更新清单**之后**。它失败时线上已经是新版本了，作业却
// 报红，而「究竟发出去没有」是发布现场最不该需要人去猜的一件事。platforms 选单个
// 平台时一个版本要分两次发，第二次跑到这里 tag 与 Release 都已经存在——原来的写法
// 会在那里直接炸。
function runTagStep({ existingTagSha = null, releaseExists = false, assets = true, annotated = false, lookupFails = false, createFails = false, releaseState = null, sites = 'xm' }) {
  // assets：true 是 Windows 与 Mac 各一个包，'linux' 是只有 Linux 两个架构的 deb。
  // releaseState：null 时查 Release 的接口什么都不回（和这一项加进来之前的桩一样），
  // 'unreadable' 时报 404（草稿就是这样），{ immutable, assets } 时回那个 Release 锁没锁、
  // 发布页上已经有哪些文件。
  const step = publishJob.steps.find((entry) => /Tag the commit that shipped/.test(entry.name || ''))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-tag-'))
  const binDirectory = path.join(workspace, 'bin')
  fs.mkdirSync(binDirectory)
  fs.mkdirSync(path.join(workspace, 'release-artifacts'))
  // 名字要照发行名来：assets 是 *Setup.exe / *.dmg 两个 glob，nullglob 下不匹配
  // 就是空数组，而空数组下 gh release upload 会报错——那正是要防的那一类收尾失败。
  if (assets === 'linux') {
    fs.writeFileSync(path.join(workspace, 'release-artifacts', 'xingmang-ai-manager_9.9.9_amd64.deb'), 'deb')
    fs.writeFileSync(path.join(workspace, 'release-artifacts', 'xingmang-ai-manager_9.9.9_arm64.deb'), 'deb')
    fs.writeFileSync(path.join(workspace, 'release-artifacts', 'latest-linux.yml'), 'manifest')
  } else if (assets) {
    fs.writeFileSync(path.join(workspace, 'release-artifacts', 'XingMang-AI-Manager-9.9.9-Setup.exe'), 'installer')
    fs.writeFileSync(path.join(workspace, 'release-artifacts', 'XingMang-AI-Manager-9.9.9-Apple-Silicon-arm64.dmg'), 'image')
  }
  const logPath = path.join(workspace, 'commands.log')
  const summaryPath = path.join(workspace, 'step-summary.md')

  // 打标走的是 gh，git 一次都不该被调到；留着这个桩就是为了在日志里抓到它。
  const gitStub = `#!/bin/bash
printf 'git %s\\n' "$*" >> ${JSON.stringify(logPath)}
exit 0
`
  // 0.1.x 那批 tag 是 git tag -a 推上去的附注 tag，ref 指向 tag 对象而不是 commit；
  // 现在建的是轻量 tag，ref 直接指向 commit。补发一个平台时两种都可能撞上，所以
  // 桩要能演出两种形状，解引用漏掉一层会让比对永远不相等、把补发判成版本号撞车。
  // matching-refs 按前缀匹配，v9.9.90 也会被列出来，只能认完整的 ref 名。
  const refLines = [`printf 'refs/tags/v9.9.90 commit %s\\n' ${JSON.stringify('c'.repeat(40))}`]
  if (existingTagSha !== null) {
    refLines.push(`printf 'refs/tags/v9.9.9 %s\\n' ${JSON.stringify(annotated ? `tag ${TAG_OBJECT_SHA}` : `commit ${existingTagSha}`)}`)
  }
  // 照工作流里那条 --jq 的输出来：第一行是 immutable，之后每行一个发布页上已有的文件名。
  let releaseLookup = ':'
  if (releaseState === 'unreadable') {
    releaseLookup = `echo 'gh: Not Found (HTTP 404)' >&2; exit 1`
  } else if (releaseState) {
    releaseLookup = [String(releaseState.immutable), ...releaseState.assets]
      .map((line) => `printf '%s\\n' ${JSON.stringify(line)}`).join('; ')
  }
  const ghStub = `#!/bin/bash
printf 'gh %s\\n' "$*" >> ${JSON.stringify(logPath)}
if [ "$1" = 'api' ]; then
  case "$*" in
    *'--method POST '*) exit ${createFails ? '1' : '0'} ;;
    *'/git/matching-refs/tags/'*) ${lookupFails ? `echo 'gh: Server Error (HTTP 502)' >&2; exit 1` : refLines.join('; ')} ;;
    *'/git/tags/'*) printf '%s\\n' ${JSON.stringify(existingTagSha || '')} ;;
    *'/releases/tags/'*) ${releaseLookup} ;;
  esac
  exit 0
fi
if [ "$1" = 'release' ] && [ "$2" = 'view' ]; then exit ${releaseExists ? '0' : '1'}; fi
exit 0
`
  const nodeStub = `#!/bin/bash
printf 'node %s\\n' "$*" >> ${JSON.stringify(logPath)}
: > "${'$'}{RUNNER_TEMP}/release-section.md"
exit 0
`
  for (const [name, body] of [['git', gitStub], ['gh', ghStub], ['node', nodeStub]]) {
    const executable = path.join(binDirectory, name)
    fs.writeFileSync(executable, body)
    fs.chmodSync(executable, 0o755)
  }

  const result = spawnSync(SHELL_PATH, ['-c', step.run], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: `${binDirectory}:/usr/bin:/bin`,
      HOME: workspace,
      RUNNER_TEMP: workspace,
      PACKAGE_VERSION: '9.9.9',
      SHIPPED_SHA: SHIPPED,
      SITES: sites,
      GH_TOKEN: 'stub',
      GITHUB_REPOSITORY: 'xufei5620/xingmang-ai-manager',
      GITHUB_STEP_SUMMARY: summaryPath,
    },
  })
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  const summary = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : ''
  fs.rmSync(workspace, { recursive: true, force: true })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, log, summary }
}

test('an api-only release still verifies its tag and never creates a public xm Release', posixOnly, () => {
  const run = runTagStep({ sites: 'api', existingTagSha: SHIPPED, assets: false })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.log, /matching-refs/)
  assert.doesNotMatch(run.log, /gh release/)
  assert.notEqual(runTagStep({ sites: 'api', existingTagSha: EARLIER }).status, 0)
})

test('the Release is created on the tag reserved at dispatch, without naming a commit', posixOnly, () => {
  // 0.2.8 的收尾停在 tag 和 Release 之间，补发时 tag 已经在了而 Release 还没有；现在 tag
  // 触发时就占好了，这就是正常的那一支，不能报红。
  const run = runTagStep({ existingTagSha: SHIPPED, releaseExists: false })

  assert.equal(run.status, 0, run.stderr)
  const create = run.log.split('\n').find((line) => line.startsWith('gh release create '))
  assert.match(create, /^gh release create v9\.9\.9 --verify-tag --title 9\.9\.9 --notes-file /)
  assert.match(create, /release-artifacts\/XingMang-AI-Manager-9\.9\.9-Setup\.exe/)
  // 0.2.14 两次 403 都是因为传了 --target：GitHub 按它指向的提交判断工作流文件，出包
  // 之后 main 改过工作流就拒绝。不传时按默认分支的最新提交判断，必然一致。
  assert.doesNotMatch(run.log, /--target|target_commitish/)
  assert.doesNotMatch(run.log, /--method|gh release upload/)
})

test('a reserved tag that went missing is recreated on the shipped commit through the API', posixOnly, () => {
  const run = runTagStep({ existingTagSha: null, releaseExists: false })

  assert.equal(run.status, 0, run.stderr)
  const lines = run.log.split('\n')
  const recreate = lines.indexOf(`gh api --method POST repos/xufei5620/xingmang-ai-manager/git/refs -f ref=refs/tags/v9.9.9 -f sha=${SHIPPED} --silent`)
  const release = lines.findIndex((line) => line.startsWith('gh release create v9.9.9 --verify-tag '))
  assert.ok(recreate >= 0 && release > recreate, run.log)
  // GITHUB_TOKEN 推不了新 ref（0.2.8 的 git push 就是这样红的）。
  assert.doesNotMatch(run.log, /^git /m)
  assert.doesNotMatch(run.log, /--target/)
})

test('a missing tag that cannot be recreated stops with the command to run by hand', posixOnly, () => {
  // 出包之后 main 改过工作流文件，这个令牌补建不了。更新源已经是新版本，只差发布页。
  const run = runTagStep({ existingTagSha: null, releaseExists: false, createFails: true })

  assert.notEqual(run.status, 0)
  const output = run.stdout + run.stderr
  assert.match(output, /::error::v9\.9\.9 不在了/)
  assert.ok(output.includes(`gh api --method POST repos/xufei5620/xingmang-ai-manager/git/refs -f ref=refs/tags/v9.9.9 -f sha=${SHIPPED}`), output)
  assert.doesNotMatch(run.log, /gh release (create|upload)/)
})

test('a failing tag lookup at the finish is never read as a missing tag', posixOnly, () => {
  const run = runTagStep({ lookupFails: true })

  assert.notEqual(run.status, 0)
  assert.match(run.stdout + run.stderr, /::error::查不了 v9\.9\.9 指向哪里/)
  assert.doesNotMatch(run.log, /--method|gh release/)
})

test('re-publishing the same version adds its assets instead of failing on the existing tag', posixOnly, () => {
  const run = runTagStep({ existingTagSha: SHIPPED, releaseExists: true })

  assert.equal(run.status, 0, run.stderr)
  // 先发 Windows、之后补发 macOS 是被支持的发布方式；第二次不该在收尾炸掉。
  assert.match(run.log, /gh release upload v9\.9\.9 .*--clobber/)
  // 正文不重写：发布者可能已经在上面补过话。
  assert.doesNotMatch(run.log, /gh release create/)
})

test('a Linux-only publish attaches both debs to the Release and nothing else', posixOnly, () => {
  const run = runTagStep({ existingTagSha: SHIPPED, releaseExists: true, assets: 'linux' })

  assert.equal(run.status, 0, run.stderr)
  const upload = run.log.split('\n').find((line) => /gh release upload/.test(line))
  assert.match(upload, /release-artifacts\/xingmang-ai-manager_9\.9\.9_amd64\.deb/)
  assert.match(upload, /release-artifacts\/xingmang-ai-manager_9\.9\.9_arm64\.deb/)
  // 清单是给自动更新读的，挂到 Release 页面上只会让人点错。
  assert.doesNotMatch(upload, /latest-linux/)
})

test('a locked Release keeps its files and the summary names what only reached the update feed', posixOnly, () => {
  // 先发 Windows、发布页锁住之后再补发 Mac：Mac 的包已经进了更新源，发布页挂不上去。
  const run = runTagStep({
    existingTagSha: SHIPPED,
    releaseExists: true,
    releaseState: { immutable: true, assets: ['XingMang-AI-Manager-9.9.9-Setup.exe'] },
  })

  // 锁住的 Release 一传就被拒，作业会在更新源都换好之后报红，那正是要防的收尾失败。
  assert.equal(run.status, 0, run.stderr)
  assert.doesNotMatch(run.log, /gh release (upload|create)/)
  assert.match(run.stdout, /::warning::v9\.9\.9 的发布页已经锁住，这次补发的 XingMang-AI-Manager-9\.9\.9-Apple-Silicon-arm64\.dmg 挂不上去/)
  assert.doesNotMatch(run.stdout, /::warning::.*Setup\.exe/)
  assert.match(run.summary, /^### 发布页已锁/m)
  assert.match(run.summary, /^- `XingMang-AI-Manager-9\.9\.9-Apple-Silicon-arm64\.dmg`$/m)
  assert.doesNotMatch(run.summary, /Setup\.exe/)
  assert.match(run.summary, /只能提升版本号再发/)
})

test('a locked Release that already has every file is left as it is without a warning', posixOnly, () => {
  // 同一次运行的发布作业被重跑：上一次已经把这两个包挂上去，然后才锁住的。
  const run = runTagStep({
    existingTagSha: SHIPPED,
    releaseExists: true,
    releaseState: { immutable: true, assets: ['XingMang-AI-Manager-9.9.9-Apple-Silicon-arm64.dmg', 'XingMang-AI-Manager-9.9.9-Setup.exe'] },
  })

  assert.equal(run.status, 0, run.stderr)
  assert.doesNotMatch(run.log, /gh release (upload|create)/)
  assert.doesNotMatch(run.stdout, /::warning::/)
  assert.match(run.stdout, /v9\.9\.9 的发布页已经锁住，这次的安装包发布页上都有同名的一份/)
  assert.equal(run.summary, '')
})

test('a Release that is not proven locked is uploaded to as before', posixOnly, () => {
  // 只有接口明说锁了才不传：没锁的被当成锁了，这一版的包会悄悄不上发布页。草稿查
  // releases/tags 是 404，接口不带 immutable 时 jq 给的是 null。
  for (const releaseState of [{ immutable: false, assets: [] }, { immutable: null, assets: [] }, 'unreadable']) {
    const run = runTagStep({ existingTagSha: SHIPPED, releaseExists: true, releaseState })

    assert.equal(run.status, 0, run.stderr)
    assert.match(run.log, /gh api repos\/xufei5620\/xingmang-ai-manager\/releases\/tags\/v9\.9\.9 /)
    assert.match(run.log, /gh release upload v9\.9\.9 .*--clobber/, JSON.stringify(releaseState))
    assert.doesNotMatch(run.stdout, /::warning::/)
    assert.equal(run.summary, '')
  }
})

test('an annotated tag from an older release is dereferenced before it is compared', posixOnly, () => {
  const run = runTagStep({ existingTagSha: SHIPPED, releaseExists: true, annotated: true })

  // 漏掉解引用那一层，比对的就是 tag 对象的 id，永远不等于出包的 commit，
  // 补发会被判成「同一个版本号发过两份不同的产物」而停掉。
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.log, /gh api repos\/.*\/git\/tags\/f{40}/)
  assert.match(run.log, /gh release upload v9\.9\.9 .*--clobber/)
})

test('a tag that already points somewhere else stops the job instead of being moved', posixOnly, () => {
  const run = runTagStep({ existingTagSha: EARLIER, releaseExists: true })

  // 同一个版本号发过两份不同的产物，这必须有人来看。
  assert.notEqual(run.status, 0)
  assert.match(run.stdout + run.stderr, /::error::v9\.9\.9 已存在且指向 b{40}/)
  assert.doesNotMatch(run.log, /--method|gh release (create|upload)/)
})

test('the finish never moves, deletes or retargets the release tag', () => {
  const step = publishJob.steps.find((entry) => /Tag the commit that shipped/.test(entry.name || ''))
  const commands = commandLines(step.run).join('\n')

  // 移动一个已发布的 tag 会让所有按 tag 取源码的人拿到和当初不同的东西。
  assert.doesNotMatch(commands, /git tag -f|--force|-d\s+"?v?\$|--method (?:DELETE|PATCH)/)
  assert.doesNotMatch(commands, /^\s*git push/m)
  // 也不指定 Release 挂哪个提交：见上面 0.2.14 那一条。
  assert.doesNotMatch(commands, /--target|target_commitish/)
})


// #493：往更新目录写任何东西之前先确认这一版可以发。
const { PublishGuardError, assertNotWithdrawn, assertSitesDiffer, assessPublish } = require('./publish-guard.cjs')

function manifestText(version, bytes, name = `XingMang-AI-Manager-${version}-Setup.exe`) {
  const sha512 = require('node:crypto').createHash('sha512').update(bytes).digest('base64')
  return YAML.stringify({ version, files: [{ url: name, sha512, size: Buffer.byteLength(bytes) }], path: name, sha512, releaseDate: '2026-09-24T00:00:00.000Z' })
}

// 上传与逐字节复核两步真的跑一遍：aws 桩把文件按「前缀/文件名」放进一个本地「桶」目录并记下类型，
// curl 桩按地址里的「目录/文件名」从那个目录取回。两步的通配符只要有一边漏了 deb，开关打开时就会出现
// 清单指向一个没传、或者传了没核过的安装包；两个站只要有一边传错目录，同名的安装文件就互相覆盖。
function runUploadAndVerify(artifacts, historyArtifacts = null, { corrupt = null } = {}) {
  const upload = publishJob.steps.find((entry) => /Upload the installers and their blockmaps/.test(entry.name || ''))
  const verify = publishJob.steps.find((entry) => /Verify the uploaded files are downloadable/.test(entry.name || ''))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-upload-'))
  const binDirectory = path.join(workspace, 'bin')
  const bucket = path.join(workspace, 'bucket')
  for (const directory of [binDirectory, bucket, path.join(workspace, 'release-artifacts')]) fs.mkdirSync(directory)
  for (const [name, text] of Object.entries(artifacts)) fs.writeFileSync(path.join(workspace, 'release-artifacts', name), text)
  if (historyArtifacts) {
    fs.mkdirSync(path.join(workspace, 'release-artifacts-api'))
    for (const [name, text] of Object.entries(historyArtifacts)) fs.writeFileSync(path.join(workspace, 'release-artifacts-api', name), text)
  }
  const logPath = path.join(workspace, 'uploads.log')
  const awsStub = `#!/bin/bash
type=''
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  if [ "\${args[$i]}" = '--content-type' ]; then type=\${args[$((i + 1))]}; fi
done
key=\${4#s3://*/}
mkdir -p ${JSON.stringify(bucket)}/"$(dirname "$key")"
cp "$3" ${JSON.stringify(bucket)}/"$key"
${corrupt ? `[ "$key" = ${JSON.stringify(corrupt)} ] && printf 'tampered' > ${JSON.stringify(bucket)}/"$key"` : ':'}
printf '%s %s\\n' "$key" "$type" >> ${JSON.stringify(logPath)}
`
  const curlStub = `#!/bin/bash
output=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  shift
done
key=\${1#https://*/}
[ -f ${JSON.stringify(bucket)}/"$key" ] || exit 22
cp ${JSON.stringify(bucket)}/"$key" "$output"
`
  for (const [name, body] of [['aws', awsStub], ['curl', curlStub]]) {
    const executable = path.join(binDirectory, name)
    fs.writeFileSync(executable, body)
    fs.chmodSync(executable, 0o755)
  }
  const env = {
    PATH: `${binDirectory}:/usr/bin:/bin`,
    HOME: workspace,
    RUNNER_TEMP: workspace,
    OBJECT_PREFIX: 'xingmang-manager',
    API_OBJECT_PREFIX: 'xingmang-manager-api',
    R2_ACCOUNT_ID: 'stub',
    R2_BUCKET: 'stub',
    PUBLIC_BASE: 'https://updates.example.test/xingmang-manager',
    API_PUBLIC_BASE: 'https://updates.example.test/xingmang-manager-api',
    SITES: historyArtifacts ? 'xm api' : 'xm',
  }
  const uploaded = spawnSync(SHELL_PATH, ['-c', upload.run], { cwd: workspace, encoding: 'utf8', env })
  const verified = spawnSync(SHELL_PATH, ['-c', verify.run], { cwd: workspace, encoding: 'utf8', env })
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  fs.rmSync(workspace, { recursive: true, force: true })
  return { uploaded, verified, log }
}

test('with Linux on, both debs are uploaded and checked byte for byte before any manifest', posixOnly, () => {
  const run = runUploadAndVerify({
    'XingMang-AI-Manager-0.2.11-Setup.exe': 'installer',
    'XingMang-AI-Manager-0.2.11-Setup.exe.blockmap': 'blockmap',
    'xingmang-ai-manager_0.2.11_amd64.deb': 'deb x64',
    'xingmang-ai-manager_0.2.11_arm64.deb': 'deb arm64',
    'latest.yml': 'manifest',
    'latest-linux.yml': 'manifest',
    'latest-linux-arm64.yml': 'manifest',
  })
  assert.equal(run.uploaded.status, 0, run.uploaded.stderr)
  assert.equal(run.verified.status, 0, run.verified.stdout + run.verified.stderr)
  assert.match(run.log, /^xingmang-manager\/xingmang-ai-manager_0\.2\.11_amd64\.deb application\/vnd\.debian\.binary-package$/m)
  assert.match(run.log, /^xingmang-manager\/xingmang-ai-manager_0\.2\.11_arm64\.deb application\/vnd\.debian\.binary-package$/m)
  // 清单不在这一步传：它们只能由最后那一步动。
  assert.doesNotMatch(run.log, /latest/)
  assert.match(run.verified.stdout, /已逐字节复核 4 个产物/)

  // 开关关着时产物里没有 Linux 的东西，这两步和加 Linux 之前一样：只传、只核 Windows
  // 与 macOS 的文件。
  const withoutLinux = runUploadAndVerify({
    'XingMang-AI-Manager-0.2.11-Setup.exe': 'installer',
    'XingMang-AI-Manager-0.2.11-Setup.exe.blockmap': 'blockmap',
    'XingMang-AI-Manager-0.2.11-Apple-Silicon-arm64.dmg': 'image',
    'XingMang-AI-Manager-0.2.11-Apple-Silicon-arm64.zip': 'zip',
    'latest.yml': 'manifest',
    'latest-mac.yml': 'manifest',
  })
  assert.equal(withoutLinux.uploaded.status, 0, withoutLinux.uploaded.stderr)
  assert.equal(withoutLinux.verified.status, 0, withoutLinux.verified.stdout + withoutLinux.verified.stderr)
  assert.deepEqual(withoutLinux.log.trim().split('\n').sort(), [
    'xingmang-manager/XingMang-AI-Manager-0.2.11-Apple-Silicon-arm64.dmg application/x-apple-diskimage',
    'xingmang-manager/XingMang-AI-Manager-0.2.11-Apple-Silicon-arm64.zip application/zip',
    'xingmang-manager/XingMang-AI-Manager-0.2.11-Setup.exe application/vnd.microsoft.portable-executable',
    'xingmang-manager/XingMang-AI-Manager-0.2.11-Setup.exe.blockmap application/octet-stream',
  ])
  assert.match(withoutLinux.verified.stdout, /已逐字节复核 4 个产物/)
})

test('the history-site set goes into its own directory and is checked byte for byte there', posixOnly, () => {
  const xm = {
    'XingMang-AI-Manager-0.2.26-Setup.exe': 'xm installer',
    'XingMang-AI-Manager-0.2.26-Setup.exe.blockmap': 'xm blockmap',
    'XingMang-AI-Manager-0.2.26-Apple-Silicon-arm64.zip': 'xm zip',
    'latest.yml': 'manifest',
    'latest-mac.yml': 'manifest',
  }
  const history = {
    'XingMang-AI-Manager-0.2.26-Setup.exe': 'api installer',
    'XingMang-AI-Manager-0.2.26-Setup.exe.blockmap': 'api blockmap',
    'XingMang-AI-Manager-0.2.26-Apple-Silicon-arm64.zip': 'api zip',
    'latest.yml': 'manifest',
    'latest-mac.yml': 'manifest',
  }
  const run = runUploadAndVerify(xm, history)
  assert.equal(run.uploaded.status, 0, run.uploaded.stderr)
  assert.equal(run.verified.status, 0, run.verified.stdout + run.verified.stderr)
  // 同名的文件各落各的目录，谁也没盖掉谁（逐字节复核比的就是各自的本地那份）。
  assert.deepEqual(run.log.trim().split('\n').filter((line) => /Setup\.exe /.test(line)), [
    'xingmang-manager/XingMang-AI-Manager-0.2.26-Setup.exe application/vnd.microsoft.portable-executable',
    'xingmang-manager-api/XingMang-AI-Manager-0.2.26-Setup.exe application/vnd.microsoft.portable-executable',
  ])
  assert.doesNotMatch(run.log, /latest/)
  assert.match(run.verified.stdout, /星芒站：已逐字节复核 3 个产物/)
  assert.match(run.verified.stdout, /历史站：已逐字节复核 3 个产物/)

  // 历史站目录里那份跟本地对不上：停在换清单之前，并说清是哪个站。
  const corrupted = runUploadAndVerify(xm, history, { corrupt: 'xingmang-manager-api/XingMang-AI-Manager-0.2.26-Apple-Silicon-arm64.zip' })
  assert.equal(corrupted.uploaded.status, 0, corrupted.uploaded.stderr)
  assert.notEqual(corrupted.verified.status, 0)
  assert.match(corrupted.verified.stdout, /::error::历史站的 XingMang-AI-Manager-0\.2\.26-Apple-Silicon-arm64\.zip 上传后的内容与本地产物不一致/)
})

test('the publish guard runs before the first upload', () => {
  const guard = stepIndex(publishJob, /Refuse to overwrite a version that already shipped/)
  const firstUpload = publishJob.steps.findIndex((step) => /aws s3 cp/.test(String(step.run || '')))
  assert.ok(guard >= 0 && firstUpload > guard, '同版本检查必须排在第一次上传之前')
})

test('the Windows manifest is signed before anything is checked or uploaded, and re-verified live', () => {
  // 签名要赶在同版本检查之前：检查比的就是这份要传上去的清单；也要赶在第一次上传
  // 之前，线上绝不能出现一份没签名的 Windows 清单——新客户端会全部拒装。
  const sign = stepIndex(publishJob, /update-manifest-signature\.cjs sign/)
  const guard = stepIndex(publishJob, /Refuse to overwrite a version that already shipped/)
  const firstUpload = publishJob.steps.findIndex((step) => /aws s3 cp/.test(String(step.run || '')))
  const manifest = stepIndex(publishJob, /Publish the update manifests/)
  const live = stepIndex(publishJob, /Re-verify the publisher signature on the live Windows manifest/)
  assert.ok(sign >= 0 && sign < guard && sign < firstUpload, '签名必须排在同版本检查与第一次上传之前')
  assert.ok(live > manifest, '线上清单的签名复核必须排在清单发布之后')
  const step = publishJob.steps[sign]
  assert.equal(step.if, "${{ needs.windows-build.result == 'success' }}")
  // 两个站的 latest.yml 都签（两套包内置同一把公钥），各按各的站签分站签名：0.2.27 起的客户端只认
  // 签着自己那一站的，写反了那一站的新客户端全体拒装。
  assert.match(String(step.run), /^\s*node scripts\/update-manifest-signature\.cjs sign --manifest "release-artifacts\/latest\.yml" --site xm$/m)
  assert.match(String(step.run), /^\s*node scripts\/update-manifest-signature\.cjs sign --manifest "release-artifacts-api\/latest\.yml" --site api$/m)
  assert.equal(String(step.run).match(/update-manifest-signature\.cjs sign /g).length, 2)
  const liveWindows = String(publishJob.steps[stepIndex(publishJob, /Re-verify the publisher signature on the live Windows manifest/)].run)
  assert.match(liveWindows, /update-manifest-signature\.cjs verify --manifest "\$RUNNER_TEMP\/live-signed-latest\.yml" --site xm$/m)
  assert.match(liveWindows, /update-manifest-signature\.cjs verify --manifest "\$RUNNER_TEMP\/live-signed-api-latest\.yml" --site api$/m)
  // 不能把 macOS 的条件混进 Windows 的步骤，各平台都可单独发布。
  assert.doesNotMatch(String(step.run), /latest-mac/)
  assert.deepEqual(Object.keys(step.env), ['SITES', 'XINGMANG_UPDATE_SIGNING_KEY'])
  // 签名私钥只给三种平台的签发步骤与状态文件的签发步骤。复核、同步不需要私钥。
  const macSign = publishJob.steps[stepIndex(publishJob, /Sign the macOS update manifests/)]
  const linuxSign = publishJob.steps[stepIndex(publishJob, /Sign the Linux update manifests/)]
  const statusSign = publishJob.steps[stepIndex(publishJob, /Sign the release guard before it goes up/)]
  const readers = publishJob.steps.filter((item) => /XINGMANG_UPDATE_SIGNING_KEY/.test(YAML.stringify(item)))
  assert.deepEqual(readers, [step, macSign, linuxSign, statusSign])
})

test('both macOS feeds are signed after artifact collection and checked before any upload, then verified again live', () => {
  const sign = stepIndex(publishJob, /Sign the macOS update manifests/)
  const verify = stepIndex(publishJob, /Verify the merged macOS update manifests/)
  const lastDownload = publishJob.steps.findLastIndex((step) => /actions\/download-artifact@/.test(step.uses || ''))
  const guard = stepIndex(publishJob, /Refuse to overwrite a version that already shipped/)
  const manifest = stepIndex(publishJob, /Publish the update manifests/)
  const live = stepIndex(publishJob, /Re-verify the publisher signatures on the live macOS manifests/)
  assert.ok(sign > lastDownload && verify > sign && verify < guard)
  assert.ok(live > manifest && manifest > guard)
  const signing = publishJob.steps[sign]
  assert.equal(signing.if, "${{ needs.macos-build.result == 'success' }}")
  assert.deepEqual(signing.env, { SITES: '${{ steps.feed.outputs.sites }}', DEVELOPER_ID: '${{ steps.feed.outputs.developer_id }}', XINGMANG_UPDATE_SIGNING_KEY: '${{ secrets.XINGMANG_UPDATE_SIGNING_KEY }}' })
  assert.match(signing.run, /set -euo pipefail/)
  assert.equal(publishJob.steps[verify].env.MACOS_BUILT, signing.if)
  assert.equal(publishJob.steps[live].if, signing.if)
  for (const [site, suffix] of [['xm', ''], ['api', '-api']]) {
    assert.ok(signing.run.includes(`sign --manifest "release-artifacts${suffix}/latest-mac.yml" --site ${site}`))
    const job = workflow.jobs[`cos-sync${suffix}`]
    const recover = stepIndex(job, /Read the signed macOS archive/)
    assert.ok(recover > 0 && recover < stepIndex(job, /sync-manager-release-cos\.cjs/))
    assert.equal(job.steps[recover].env.EXPECTED_SHA256, '${{ needs.publish.outputs.' + site + '_mac_sha256 }}')
    assert.match(job.steps[recover].run, new RegExp(`read-macos-manifest\\.sh ${site} archive`))
  }
  assert.match(publishJob.steps[verify].run, /update-manifest-signature\.cjs verify --manifest "\$dir\/latest-mac.yml" --site "\$site"/)
  assert.match(publishJob.steps[live].run, /read-macos-manifest\.sh "\$site" live/)
  assert.match(publishJob.steps[manifest].run, /read-macos-manifest\.sh "\$site" archive/)
})

test('both Linux manifests are signed before anything is checked or uploaded, and re-verified live', () => {
  // Linux 客户端从第一次对外发的那一版起缺签名就拒装（electron/bootstrap/updates.ts），
  // 线上绝不能出现一份没签名的 Linux 清单。
  const sign = stepIndex(publishJob, /Sign the Linux update manifests/)
  const download = publishJob.steps.findIndex((step) => step.id === 'linux-artifacts')
  const guard = stepIndex(publishJob, /Refuse to overwrite a version that already shipped/)
  const firstUpload = publishJob.steps.findIndex((step) => /aws s3 cp/.test(String(step.run || '')))
  const manifest = stepIndex(publishJob, /Publish the update manifests/)
  const live = stepIndex(publishJob, /Re-verify the publisher signature on the live Linux manifests/)
  assert.ok(download >= 0 && sign > download, 'Linux 的包下载进来之后才签')
  assert.ok(sign < guard && sign < firstUpload, '签名必须排在同版本检查与第一次上传之前')
  assert.ok(live > manifest, '线上清单的签名复核必须排在清单发布之后')
  const step = publishJob.steps[sign]
  // 跟着「Linux 的包有没有下载进来」走：开关关着时不下载，也就没有要签的。
  assert.equal(step.if, "${{ steps.linux-artifacts.outcome == 'success' }}")
  assert.deepEqual(Object.keys(step.env), ['XINGMANG_UPDATE_SIGNING_KEY'])
  const script = String(step.run)
  assert.match(script, /for manifest in latest-linux\.yml latest-linux-arm64\.yml; do/)
  // Linux 只出星芒站那套。
  assert.match(script, /update-manifest-signature\.cjs sign --manifest "release-artifacts\/\$manifest" --site xm$/m)
  assert.doesNotMatch(script, /latest-mac/)
  const check = publishJob.steps[live]
  assert.equal(check.if, "${{ vars.XINGMANG_PUBLISH_LINUX == 'true' && needs.linux-build.result == 'success' && needs.release-tag.outputs.xm == 'true' }}")
  assert.match(String(check.run), /for manifest in latest-linux\.yml latest-linux-arm64\.yml; do/)
  assert.match(String(check.run), /update-manifest-signature\.cjs verify --manifest "\$RUNNER_TEMP\/live-signed-\$manifest" --site xm$/m)
})

test('the Linux signing step signs whichever Linux manifests arrived and leaves the pair check to the guard', posixOnly, () => {
  const step = publishJob.steps.find((entry) => /Sign the Linux update manifests/.test(entry.name || ''))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-linux-sign-'))
  const scripts = path.join(workspace, 'scripts')
  const artifacts = path.join(workspace, 'release-artifacts')
  fs.mkdirSync(scripts)
  fs.mkdirSync(artifacts)
  const log = path.join(workspace, 'sign.log')
  // 签名本身由 update-manifest-signature.test.cjs 测；这里只看这一步把哪几份交给它。
  fs.writeFileSync(path.join(scripts, 'update-manifest-signature.cjs'), `require('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')\n`)
  function run() {
    fs.rmSync(log, { force: true })
    const result = spawnSync(SHELL_PATH, ['-c', step.run], {
      cwd: workspace,
      encoding: 'utf8',
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: workspace },
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []
  }
  try {
    fs.writeFileSync(path.join(artifacts, 'latest.yml'), 'windows')
    fs.writeFileSync(path.join(artifacts, 'latest-linux.yml'), 'x64')
    fs.writeFileSync(path.join(artifacts, 'latest-linux-arm64.yml'), 'arm64')
    assert.deepEqual(run(), [
      'sign --manifest release-artifacts/latest-linux.yml --site xm',
      'sign --manifest release-artifacts/latest-linux-arm64.yml --site xm',
    ])
    fs.rmSync(path.join(artifacts, 'latest-linux-arm64.yml'))
    assert.deepEqual(run(), ['sign --manifest release-artifacts/latest-linux.yml --site xm'])
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('the publish guard allows a first release, an upgrade and a rerun of the same build only', () => {
  const ours = manifestText('0.2.11', 'build A')
  assert.equal(assessPublish(ours, null, 'latest-mac.yml'), 'first')
  assert.equal(assessPublish(ours, manifestText('0.2.10', 'old'), 'latest-mac.yml'), 'upgrade')
  assert.equal(assessPublish(ours, ours, 'latest-mac.yml'), 'same')
  // 同一个版本号换一批字节：Mac 出包不可复现，重新出包就是这样。
  assert.throws(() => assessPublish(ours, manifestText('0.2.11', 'build B'), 'latest-mac.yml'), /不能换内容/)
  assert.throws(() => assessPublish(ours, manifestText('0.2.12', 'newer'), 'latest-mac.yml'), /更高的 0\.2\.12/)
  assert.throws(() => assessPublish(ours, '<!doctype html><html></html>', 'latest-mac.yml'), /HTML/)
  // Linux 两个架构的清单和别的平台走同一套规则；不认识的名字照样拒绝。
  const linux = manifestText('0.2.11', 'deb A', 'xingmang-ai-manager_0.2.11_amd64.deb')
  assert.equal(assessPublish(linux, null, 'latest-linux.yml'), 'first')
  assert.equal(assessPublish(linux, manifestText('0.2.10', 'deb old', 'xingmang-ai-manager_0.2.10_amd64.deb'), 'latest-linux.yml'), 'upgrade')
  assert.throws(() => assessPublish(linux, manifestText('0.2.11', 'deb B', 'xingmang-ai-manager_0.2.11_amd64.deb'), 'latest-linux.yml'), /不能换内容/)
  assert.equal(assessPublish(linux, null, 'latest-linux-arm64.yml'), 'first')
  assert.throws(() => assessPublish(linux, null, 'latest-linux-ia32.yml'), PublishGuardError)
})

// 两个站（0.2.27 起）：historyArtifacts 是历史站那套（release-artifacts-api），historyLive 是历史站目录
// 里线上的文件。不给 historyArtifacts 就是只发 Linux 那种只有星芒站的发布。
function runGuardStep({ existingTagSha = null, tagLookupFails = false, createFails = false, live = {}, artifacts, historyArtifacts = null, historyLive = {}, historyFeedDown = false, sites = historyArtifacts ? 'xm api' : 'xm' }) {
  const step = publishJob.steps.find((entry) => /Refuse to overwrite a version that already shipped/.test(entry.name || ''))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-guard-'))
  const binDirectory = path.join(workspace, 'bin')
  fs.mkdirSync(binDirectory)
  fs.mkdirSync(path.join(workspace, 'release-artifacts'))
  fs.symlinkSync(path.join(root, 'scripts'), path.join(workspace, 'scripts'))
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(workspace, 'node_modules'))
  for (const [name, text] of Object.entries(artifacts)) fs.writeFileSync(path.join(workspace, 'release-artifacts', name), text)
  if (historyArtifacts) {
    fs.mkdirSync(path.join(workspace, 'release-artifacts-api'))
    for (const [name, text] of Object.entries(historyArtifacts)) fs.writeFileSync(path.join(workspace, 'release-artifacts-api', name), text)
  }
  const liveDirectory = path.join(workspace, 'live')
  const historyLiveDirectory = path.join(workspace, 'live-api')
  fs.mkdirSync(liveDirectory)
  fs.mkdirSync(historyLiveDirectory)
  for (const [name, text] of Object.entries(live)) fs.writeFileSync(path.join(liveDirectory, name), text)
  for (const [name, text] of Object.entries(historyLive)) fs.writeFileSync(path.join(historyLiveDirectory, name), text)
  const logPath = path.join(workspace, 'commands.log')
  const ghStub = `#!/bin/bash
printf 'gh %s\\n' "$*" >> ${JSON.stringify(logPath)}
case "$*" in
  *'--method POST '*) ${createFails ? `echo 'gh: Resource not accessible by integration (HTTP 403)' >&2; exit 1` : 'exit 0'} ;;
  *'/git/matching-refs/tags/'*) ${tagLookupFails
    ? `echo 'gh: Server Error (HTTP 502)' >&2; exit 1`
    // 按前缀匹配：v0.2.110 也会被列出来，只能认完整的 ref 名。
    : `printf 'refs/tags/v0.2.110 commit %s\\n' ${JSON.stringify('c'.repeat(40))}${existingTagSha ? `; printf 'refs/tags/v0.2.11 commit %s\\n' ${JSON.stringify(existingTagSha)}` : ''}`} ;;
esac
exit 0
`
  // 最后一个参数是地址；按目录分站、按文件名去对应的 live 目录里找，没有就是 404。
  const curlStub = `#!/bin/bash
printf 'curl %s\\n' "$*" >> ${JSON.stringify(logPath)}
output=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  shift
done
case "$1" in
  */xingmang-manager-api/*) served=${JSON.stringify(historyLiveDirectory)} ;;
  */xingmang-manager/*) served=${JSON.stringify(liveDirectory)} ;;
  *) printf 500; exit 0 ;;
esac
name=$(basename "$1")
if [ -f "$served/$name" ]; then
  cp "$served/$name" "$output"
  printf 200
else
  printf 404
fi
`
  for (const [name, body] of [['gh', ghStub], ['curl', curlStub]]) {
    const executable = path.join(binDirectory, name)
    fs.writeFileSync(executable, body)
    fs.chmodSync(executable, 0o755)
  }
  const result = spawnSync(SHELL_PATH, ['-c', step.run], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: `${binDirectory}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: workspace,
      RUNNER_TEMP: workspace,
      PACKAGE_VERSION: '0.2.11',
      SHIPPED_SHA: 'a'.repeat(40),
      PUBLIC_BASE: 'https://updates.example.test/xingmang-manager',
      // 桩只认两个站的目录，别的一律回 500。
      API_PUBLIC_BASE: historyFeedDown ? 'https://updates.example.test/unreachable' : 'https://updates.example.test/xingmang-manager-api',
      SITES: sites,
      GH_TOKEN: 'stub',
      GITHUB_REPOSITORY: 'xufei5620/xingmang-ai-manager',
    },
  })
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  fs.rmSync(workspace, { recursive: true, force: true })
  return { status: result.status, output: result.stdout + result.stderr, log }
}

test('a macOS-only publish of a version that already shipped stops before any upload', posixOnly, () => {
  const ours = manifestText('0.2.11', 'mac build B', 'XingMang-AI-Manager-0.2.11-arm64-mac.zip')
  const shipped = manifestText('0.2.11', 'mac build A', 'XingMang-AI-Manager-0.2.11-arm64-mac.zip')

  // 版本号撞车：tag 已从别的 commit 发过。
  const otherCommit = runGuardStep({ existingTagSha: 'b'.repeat(40), artifacts: { 'latest-mac.yml': ours } })
  assert.notEqual(otherCommit.status, 0)
  assert.match(otherCommit.output, /::error::v0\.2\.11 已存在/)

  // 同一个 commit 重新出包，线上已是这个版本的另一批字节。
  const rebuilt = runGuardStep({ existingTagSha: 'a'.repeat(40), live: { 'latest-mac.yml': shipped }, artifacts: { 'latest-mac.yml': ours } })
  assert.notEqual(rebuilt.status, 0)
  assert.match(rebuilt.output, /不能换内容/)

  // 同一次出包的发布作业被重跑：一样的文件，放行。
  const rerun = runGuardStep({ existingTagSha: 'a'.repeat(40), live: { 'latest-mac.yml': ours }, artifacts: { 'latest-mac.yml': ours } })
  assert.equal(rerun.status, 0, rerun.output)
})

test('publishing macOS later for a version Windows already shipped from the same commit is allowed', posixOnly, () => {
  const ours = manifestText('0.2.11', 'mac build', 'XingMang-AI-Manager-0.2.11-arm64-mac.zip')
  const older = manifestText('0.2.10', 'old mac build', 'XingMang-AI-Manager-0.2.10-arm64-mac.zip')
  const run = runGuardStep({
    existingTagSha: 'a'.repeat(40),
    live: { 'latest.yml': manifestText('0.2.11', 'windows build'), 'latest-mac.yml': older },
    artifacts: { 'latest-mac.yml': ours },
  })
  assert.equal(run.status, 0, run.output)
  assert.match(run.output, /latest-mac\.yml：线上是旧版本，可以发/)
  const first = runGuardStep({ artifacts: { 'latest-mac.yml': ours } })
  assert.equal(first.status, 0, first.output)
  assert.match(first.output, /第一次发布/)
})

// #493 剩下的那半：查 tag 时只有「确实没有」才算没有，接口报错不能当成没有。
test('publishing Linux later for a version that already shipped elsewhere is allowed, both architectures at once', posixOnly, () => {
  const x64 = manifestText('0.2.11', 'deb x64', 'xingmang-ai-manager_0.2.11_amd64.deb')
  const arm64 = manifestText('0.2.11', 'deb arm64', 'xingmang-ai-manager_0.2.11_arm64.deb')
  const live = { 'latest.yml': manifestText('0.2.11', 'windows build') }

  // 开关打开以后在同一个 commit 上只发 linux：线上没有 Linux 清单，算第一次发布。
  const later = runGuardStep({ existingTagSha: 'a'.repeat(40), live, artifacts: { 'latest-linux.yml': x64, 'latest-linux-arm64.yml': arm64 } })
  assert.equal(later.status, 0, later.output)
  assert.match(later.output, /线上还没有 latest-linux\.yml，这是这个平台的第一次发布/)
  assert.match(later.output, /线上还没有 latest-linux-arm64\.yml，这是这个平台的第一次发布/)

  // 只到了一个架构：宁可停下，也不让一半的 Linux 客户看到新版本。
  const half = runGuardStep({ existingTagSha: 'a'.repeat(40), live, artifacts: { 'latest-linux.yml': x64 } })
  assert.notEqual(half.status, 0)
  assert.match(half.output, /::error::产物里只有一个架构的 Linux 更新清单/)
  assert.doesNotMatch(half.output, /可以发/)
})

test('a failing tag lookup stops the publish instead of being read as no tag', posixOnly, () => {
  const ours = manifestText('0.2.11', 'mac build', 'XingMang-AI-Manager-0.2.11-arm64-mac.zip')
  const run = runGuardStep({ tagLookupFails: true, live: { 'latest-mac.yml': manifestText('0.2.10', 'old') }, artifacts: { 'latest-mac.yml': ours } })
  assert.notEqual(run.status, 0)
  assert.match(run.output, /::error::查不了 v0\.2\.11 是否已存在/)
  assert.doesNotMatch(run.output, /可以发/)
})

test('a tag that went missing is recreated before the upload, or nothing is published', posixOnly, () => {
  // tag 一开始就由 release-tag 占好了，这会儿不在多半是有人删了。等传完、覆盖完清单再去
  // 补建，建不上时线上已经是新版本了，GitHub 上却没有 tag。
  const ours = manifestText('0.2.11', 'mac build', 'XingMang-AI-Manager-0.2.11-arm64-mac.zip')
  const live = { 'latest-mac.yml': manifestText('0.2.10', 'old mac build', 'XingMang-AI-Manager-0.2.10-arm64-mac.zip') }
  const createTag = `gh api --method POST repos/xufei5620/xingmang-ai-manager/git/refs -f ref=refs/tags/v0.2.11 -f sha=${SHIPPED} --silent`
  const recreated = runGuardStep({ live, artifacts: { 'latest-mac.yml': ours } })
  assert.equal(recreated.status, 0, recreated.output)
  assert.ok(recreated.log.split('\n').includes(createTag), recreated.log)
  assert.match(recreated.output, /v0\.2\.11 不在了，已补建在本次出包的 a{40} 上/)

  // 补建不了：这一步失败，后面的上传都不会跑。
  const refused = runGuardStep({ createFails: true, live, artifacts: { 'latest-mac.yml': ours } })
  assert.notEqual(refused.status, 0)
  assert.match(refused.output, /::error::v0\.2\.11 不在了，这个令牌也补建不了/)
  assert.match(refused.output, /线上什么都没改/)

  // 别的检查先停下的，不把别人删掉的 tag 又建回来。
  const withdrawn = runGuardStep({
    live: { ...live, 'service-status.json': JSON.stringify({ badVersions: ['0.2.11'] }) },
    artifacts: { 'latest-mac.yml': ours },
  })
  assert.notEqual(withdrawn.status, 0)
  assert.match(withdrawn.output, /0\.2\.11 已经被撤回/)
  assert.doesNotMatch(withdrawn.log, /--method/)

  // 正常情况：tag 在，指着这次的提交，不再建。
  const present = runGuardStep({ existingTagSha: SHIPPED, live, artifacts: { 'latest-mac.yml': ours } })
  assert.equal(present.status, 0, present.output)
  assert.doesNotMatch(present.log, /--method/)
  // 只会补建，不挪也不删。
  const step = publishJob.steps.find((entry) => /Refuse to overwrite a version that already shipped/.test(entry.name || ''))
  assert.doesNotMatch(commandLines(step.run).join('\n'), /--method (?:DELETE|PATCH)|--target|target_commitish|force=/)
})

test('the tag lookup never swallows errors from the GitHub API', () => {
  const step = publishJob.steps.find((entry) => /Refuse to overwrite a version that already shipped/.test(entry.name || ''))
  assert.doesNotMatch(String(step.run), /\|\|\s*true/)
  assert.doesNotMatch(String(step.run), /2>\s*\/dev\/null/)
})

// #548：回退之后重跑坏版本的发布，会把清单又指回它。
test('the publish guard refuses a version on the withdrawn list', () => {
  const ours = manifestText('0.2.11', 'build A')
  assert.doesNotThrow(() => assertNotWithdrawn(ours, null, 'latest.yml'))
  assert.doesNotThrow(() => assertNotWithdrawn(ours, JSON.stringify({ badVersions: ['0.2.9'] }), 'latest.yml'))
  assert.doesNotThrow(() => assertNotWithdrawn(ours, JSON.stringify({ maintenance: { active: false } }), 'latest.yml'))
  assert.throws(() => assertNotWithdrawn(ours, JSON.stringify({ badVersions: ['0.2.11'] }), 'latest.yml'), /0\.2\.11 已经被撤回/)
  assert.throws(() => assertNotWithdrawn(ours, JSON.stringify({ badVersions: ['v0.2.11'] }), 'latest.yml'), /已经被撤回/)
  // 看不懂的状态文件不能当成「没有撤回名单」。
  assert.throws(() => assertNotWithdrawn(ours, '<!doctype html><html></html>', 'latest.yml'), /看不懂/)
  assert.throws(() => assertNotWithdrawn(ours, JSON.stringify({ badVersions: '0.2.11' }), 'latest.yml'), /格式不对/)
  assert.throws(() => assertNotWithdrawn(ours, '{"error":"maintenance"}', 'latest.yml'), /看不懂/)
  assert.throws(() => assertNotWithdrawn(ours, '{"badVersions":["0.2.11"],"badVersions":[]}', 'latest.yml'), /看不懂/)
  assert.throws(() => assertNotWithdrawn(ours, '{"badVersions":["0.2.11\uFFFD"]}', 'latest.yml'), /格式不对|看不懂/)
})

test('re-running the publish of a withdrawn version after a rollback stops before any upload', posixOnly, () => {
  const bad = manifestText('0.2.11', 'windows build')
  const restored = manifestText('0.2.10', 'previous build')
  const status = JSON.stringify({ badVersions: ['0.2.11'] })
  const rerun = runGuardStep({ existingTagSha: 'a'.repeat(40), live: { 'latest.yml': restored, 'service-status.json': status }, artifacts: { 'latest.yml': bad } })
  assert.notEqual(rerun.status, 0)
  assert.match(rerun.output, /0\.2\.11 已经被撤回/)
  // 撤回名单里没有它时照常放行；状态文件不存在也照常放行。
  const clean = runGuardStep({ existingTagSha: 'a'.repeat(40), live: { 'latest.yml': restored, 'service-status.json': JSON.stringify({ badVersions: ['0.2.9'] }) }, artifacts: { 'latest.yml': bad } })
  assert.equal(clean.status, 0, clean.output)
  const noStatus = runGuardStep({ live: { 'latest.yml': restored }, artifacts: { 'latest.yml': bad } })
  assert.equal(noStatus.status, 0, noStatus.output)
  assert.match(noStatus.output, /没有撤回名单/)
})

// 0.2.27 起每版两套包（yoyo 2026-12-03 选「两包」）：两个站各读各的清单和撤回名单，另外两套之间互相比。
test('the two sets must be two different builds of the same version', () => {
  const xm = manifestText('0.2.26', 'xm build')
  assert.doesNotThrow(() => assertSitesDiffer(manifestText('0.2.26', 'api build'), xm, 'latest.yml'))
  // 出包那一步漏了开关：两套一个字节都不差。
  assert.throws(() => assertSitesDiffer(xm, xm, 'latest.yml'), /两套包出成了同一套/)
  assert.throws(() => assertSitesDiffer(manifestText('0.2.25', 'api build'), xm, 'latest.yml'), /两个站的 latest\.yml 版本不一样/)
  assert.throws(() => assertSitesDiffer(xm, xm, 'latest-linux-ia32.yml'), PublishGuardError)
  // --other-site 只给历史站那份；--site 拼错不能当成星芒站。
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-guard-cli-'))
  try {
    const local = path.join(workspace, 'latest.yml')
    fs.writeFileSync(local, xm)
    const guard = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'publish-guard.cjs'), '--local', local, '--name', 'latest.yml', ...args], { encoding: 'utf8' })
    assert.match(guard('--site', 'xm', '--other-site', local).stderr, /--other-site 只给历史站那份用/)
    assert.match(guard('--site', 'API').stderr, /不认识的站：API/)
    const labelled = guard('--site', 'api')
    assert.equal(labelled.status, 0, labelled.stderr)
    assert.match(labelled.stdout, /^历史站：线上还没有 latest\.yml/)
    assert.match(guard().stdout, /^线上还没有 latest\.yml/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('both sites are checked on their own feed before anything is uploaded', posixOnly, () => {
  const xmWindows = manifestText('0.2.26', 'xm windows')
  const xmMac = manifestText('0.2.26', 'xm mac', 'XingMang-AI-Manager-0.2.26-arm64-mac.zip')
  const apiWindows = manifestText('0.2.26', 'api windows')
  const apiMac = manifestText('0.2.26', 'api mac', 'XingMang-AI-Manager-0.2.26-arm64-mac.zip')
  const artifacts = { 'latest.yml': xmWindows, 'latest-mac.yml': xmMac }
  const historyArtifacts = { 'latest.yml': apiWindows, 'latest-mac.yml': apiMac }

  // 第一次发历史站：它的目录里什么都没有，算第一次发布；星芒站那边照常比线上的旧版本。
  const first = runGuardStep({
    existingTagSha: SHIPPED,
    live: { 'latest.yml': manifestText('0.2.25', 'old windows') },
    artifacts,
    historyArtifacts,
  })
  assert.equal(first.status, 0, first.output)
  assert.match(first.output, /星芒站：latest\.yml：线上是旧版本，可以发/)
  assert.match(first.output, /星芒站：线上还没有 latest-mac\.yml/)
  assert.match(first.output, /历史站：线上还没有 latest\.yml/)
  assert.match(first.output, /历史站线上还没有 service-status\.json，没有撤回名单/)
  // 历史站读的是它自己的目录。
  assert.match(first.log, /https:\/\/updates\.example\.test\/xingmang-manager-api\/latest\.yml/)
  assert.match(first.log, /https:\/\/updates\.example\.test\/xingmang-manager-api\/service-status\.json/)

  // 只在历史站撤回过这一版：照样停下，说清是哪个站。
  const withdrawn = runGuardStep({
    existingTagSha: SHIPPED,
    artifacts,
    historyArtifacts,
    historyLive: { 'service-status.json': JSON.stringify({ badVersions: ['0.2.26'] }) },
  })
  assert.notEqual(withdrawn.status, 0)
  assert.match(withdrawn.output, /历史站：.*0\.2\.26 已经被撤回/)

  // 历史站目录里已经是另一批 0.2.26：不能换内容。
  const replaced = runGuardStep({
    existingTagSha: SHIPPED,
    artifacts,
    historyArtifacts,
    historyLive: { 'latest.yml': manifestText('0.2.26', 'another api windows') },
  })
  assert.notEqual(replaced.status, 0)
  assert.match(replaced.output, /历史站：.*不能换内容/)

  // 历史站读不到（不是 404）：当成不能发。
  const unreadable = runGuardStep({ existingTagSha: SHIPPED, artifacts, historyArtifacts, historyFeedDown: true })
  assert.notEqual(unreadable.status, 0)
  assert.match(unreadable.output, /::error::读取历史站线上 service-status\.json 失败（HTTP 500）/)
})

test('a history-site set that is missing, extra or the xm set again stops before any upload', posixOnly, () => {
  const xmWindows = manifestText('0.2.26', 'xm windows')
  const xmMac = manifestText('0.2.26', 'xm mac', 'XingMang-AI-Manager-0.2.26-arm64-mac.zip')
  const artifacts = { 'latest.yml': xmWindows, 'latest-mac.yml': xmMac }

  // 两套一模一样：出包时漏了开关。tag 不在也不补建。
  const same = runGuardStep({ artifacts, historyArtifacts: artifacts })
  assert.notEqual(same.status, 0)
  assert.match(same.output, /::error::历史站：历史站的 XingMang-AI-Manager-0\.2\.26-Setup\.exe 和星芒站那套一个字节都不差/)
  assert.doesNotMatch(same.log, /--method/)

  // 历史站那套少了 Mac。
  const missing = runGuardStep({ artifacts, historyArtifacts: { 'latest.yml': manifestText('0.2.26', 'api windows') } })
  assert.notEqual(missing.status, 0)
  assert.match(missing.output, /::error::星芒站那套有 latest-mac\.yml、历史站那套没有/)
  assert.doesNotMatch(missing.output, /可以发|第一次发布/)

  // 历史站那套多出一份星芒站没有的。
  const extra = runGuardStep({
    artifacts: { 'latest.yml': xmWindows },
    historyArtifacts: { 'latest.yml': manifestText('0.2.26', 'api windows'), 'latest-mac.yml': manifestText('0.2.26', 'api mac', 'XingMang-AI-Manager-0.2.26-arm64-mac.zip') },
  })
  assert.notEqual(extra.status, 0)
  assert.match(extra.output, /::error::历史站那套有 latest-mac\.yml、星芒站那套没有/)

  // Linux 只发星芒站。
  const linux = runGuardStep({
    artifacts: { 'latest.yml': xmWindows },
    historyArtifacts: { 'latest.yml': manifestText('0.2.26', 'api windows'), 'latest-linux.yml': manifestText('0.2.26', 'deb', 'xingmang-ai-manager_0.2.26_amd64.deb') },
  })
  assert.notEqual(linux.status, 0)
  assert.match(linux.output, /::error::历史站那套里有 latest-linux\.yml，Linux 只发星芒站那套/)

  // 说好两个站、历史站那套却一份都没下来。
  const absent = runGuardStep({ artifacts, sites: 'xm api' })
  assert.notEqual(absent.status, 0)
  assert.match(absent.output, /::error::星芒站那套有 latest\.yml、历史站那套没有/)
})

// 发布的 macos-build 跑在 Apple 芯片上，原来那次启动冒烟只挑本机架构的 M 芯片版。
// 直到 0.2.19，Intel 版发出去之前一次都没被启动过（2026-10-17 查客户 Intel Mac
// 装不上时发现）。两份要发出去的包都得先启动过，而且都在上传 artifact 之前。
test('both macOS release packages are launched before they reach the publish job', () => {
  const commands = macosJob.steps.map((step) => String(step.run || ''))
  const hostIndex = commands.indexOf('node e2e/macos-launch-smoke.mjs "release-free-$PACKAGE_VERSION"')
  const rosettaIndex = commands.findIndex((command) => command.includes('--install-rosetta'))
  const intelIndex = commands.indexOf('node e2e/macos-launch-smoke.mjs "release-free-$PACKAGE_VERSION" --arch x64')
  const uploadIndex = macosJob.steps.findIndex((step) => String(step.uses || '').includes('upload-artifact'))
  const revokeIndex = commands.findIndex((command) => command.includes('macos-release-keychain.cjs --release'))

  assert.equal(macosJob['runs-on'], 'macos-15')
  assert.notEqual(hostIndex, -1)
  assert.notEqual(intelIndex, -1)
  assert.ok(hostIndex < rosettaIndex && rosettaIndex < intelIndex)
  assert.ok(intelIndex < uploadIndex)
  // 撤销 keychain 是 always() 的收尾，排在两次启动之后，不能被新加的步骤挤到前面去。
  assert.ok(intelIndex < revokeIndex)
  for (const index of [rosettaIndex, intelIndex]) {
    assert.ok(macosJob.steps[index]['timeout-minutes'] > 0)
    // 只装 Rosetta、只启动包：碰不到发布证书。
    assert.equal(/secrets\./.test(JSON.stringify(macosJob.steps[index])), false)
  }
})

// 分批放量是发版的一项输入（商业级差距报告 G02）：原来要人记着在触发之前先跑 service-status，
// 0.2.20、0.2.21 都忘了，等于全量发。现在由 publish 作业在换清单之前写好。
const decideRolloutStep = publishJob.steps.find((step) => step.id === 'rollout')
const signRolloutStep = publishJob.steps.find((step) => /Sign the release guard before it goes up/.test(step.name || ''))
const uploadRolloutStep = publishJob.steps.find((step) => /Upload the rollout before the manifests switch/.test(step.name || ''))
const { PRESERVE_SYMLINKS, createPinnedWorkspace, createTestSigner } = require('./service-status-signature.test-support.cjs')
const { inspectStatusSignature, signStatus } = require('./service-status-signature.cjs')
// 只跑分站和工作流结构检查时不需要创建签名材料。
let rolloutSigner
function getRolloutSigner() {
  return rolloutSigner ??= createTestSigner()
}

// 受控发布只在 Ubuntu 上跑。显式给出 Git Bash 也可以在 Windows 使用同一份离线夹具。
const macWorkflowBash = process.platform === 'win32' ? process.env.XINGMANG_TEST_GIT_BASH : SHELL_PATH

test('the release notes step refuses stale, unreleased or empty notes without installed packages', {
  skip: !macWorkflowBash && '需要 Bash，Windows 可指定 XINGMANG_TEST_GIT_BASH',
}, (t) => {
  assert.ok(notesStep?.run, '发布前必须有检查更新说明的步骤')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-release-notes-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  fs.cpSync(path.join(root, 'scripts'), path.join(cwd, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version: '1.0.0' }))
  function run(notes) {
    fs.writeFileSync(path.join(cwd, 'release-notes.md'), notes)
    const result = spawnSync(macWorkflowBash, ['-ec', 'node() { "$TEST_NODE" "$@"; }\n' + notesStep.run], {
      cwd, encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', TEST_NODE: process.execPath.replaceAll('\\', '/') },
    })
    assert.ifError(result.error)
    return result
  }
  const previous = '0.2.27\n\n- 上一版。\n'
  const matching = '\r\n1.0.0\r\n\r\n- 这一版。\r\n' + previous
  const valid = run(matching)
  assert.equal(valid.status, 0, valid.stderr)
  for (const source of [previous, '未发布\n' + matching, '1.0.0\n\n' + previous, '']) {
    const refused = run(source)
    assert.notEqual(refused.status, 0, source)
    assert.match(refused.stderr, /release-notes\.md|更新说明|这一节是空的/)
  }
})

test('a two-site macOS publish freezes the signed bytes and both mirrors use those exact archives', {
  skip: !macWorkflowBash && '需要 Bash，Windows 可指定 XINGMANG_TEST_GIT_BASH',
}, (t) => {
  const { createHash } = require('node:crypto')
  const { releaseArtifactNames } = require('./macos-artifact-names.cjs')
  const signer = createTestSigner()
  const workspace = createPinnedWorkspace('xingmang-publish-mac-', [signer.publicKey])
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const version = '0.2.28'
  const file = (...parts) => path.join(workspace, ...parts)
  const hash = (data, algorithm = 'sha256') => createHash(algorithm).update(data).digest(algorithm === 'sha256' ? 'hex' : 'base64')
  fs.writeFileSync(file('package.json'), JSON.stringify({ version }))
  const sites = [['xm', ''], ['api', '-api']]
  for (const [site, suffix] of sites) {
    const dir = file('release-artifacts' + suffix)
    fs.mkdirSync(dir)
    const files = ['arm64', 'x64'].map((arch) => {
      const url = releaseArtifactNames(version, arch).zip
      const payload = Buffer.from(site + arch)
      fs.writeFileSync(path.join(dir, url), payload)
      return { url, size: payload.length, sha512: hash(payload, 'sha512') }
    })
    fs.writeFileSync(path.join(dir, 'latest-mac.yml'), YAML.stringify({
      version, files, path: files[0].url, sha512: files[0].sha512, minimumSystemVersion: '22.0.0',
    }))
  }

  // 子脚本也在离线函数作用域内运行。curl 和 aws 只操作临时目录里的 bucket。
  const stubs = `
    set -euo pipefail
    bash() ( script=$1; shift; source "$script" )
    node() { "$TEST_NODE" "$@"; }
    curl() {
      local dst='' key
      while [ "$#" -gt 1 ]; do
        if [ "$1" = --output ]; then dst=$2; shift; fi
        shift
      done
      key=\${1#https://*/}
      if [ -f "bucket/$key" ]; then cp "bucket/$key" "$dst"; printf 200; else printf 404; fi
    }
    aws() {
      local operation=$2 key='' data='' condition=''
      if [ "$1 $2" = 's3 cp' ]; then
        key=\${4#s3://stub/}
        [[ "$key" != */manifests/* ]] || return 33
        cp "$3" "bucket/$key"
        return
      fi
      [ "$1" = s3api ] || return 34
      shift 2
      while [ "$#" -gt 1 ]; do
        case "$1" in --key) key=$2 ;; --body) data=$2 ;; --if-none-match) condition=$2 ;; esac
        shift 2
      done
      if [ "$operation" = get-object ]; then cp "bucket/$key" "$1"; return; fi
      [ "$operation" = put-object ] && [ "$condition" = '*' ] || return 35
      [ ! -e "bucket/$key" ] || return 36
      mkdir -p "bucket/$(dirname "$key")"
      cp "$data" "bucket/$key"
    }
  `
  const env = {
    PATH: '/usr/bin:/bin', TEST_NODE: process.execPath.replaceAll('\\', '/'), NODE_OPTIONS: PRESERVE_SYMLINKS.join(' '),
    HOME: workspace, RUNNER_TEMP: '.', GITHUB_OUTPUT: 'out', GITHUB_STEP_SUMMARY: 'summary',
    GITHUB_SHA: 'test', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', PACKAGE_VERSION: version,
    SITES: 'xm api', OBJECT_PREFIX: 'xingmang-manager', API_OBJECT_PREFIX: 'xingmang-manager-api',
    R2_ACCOUNT_ID: 'stub', R2_BUCKET: 'stub', PUBLIC_BASE: 'https://example.test/xingmang-manager',
    API_PUBLIC_BASE: 'https://example.test/xingmang-manager-api', MACOS_BUILT: 'true',
  }
  function run(pattern, extra = {}, job = publishJob, shouldPass = true) {
    const step = job.steps[stepIndex(job, pattern)]
    const result = spawnSync(macWorkflowBash, ['-c', stubs + '\n' + step.run], {
      cwd: workspace, encoding: 'utf8', env: { ...env, ...extra }, timeout: 60_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status === 0, shouldPass, result.stdout + result.stderr)
    return result.stdout + result.stderr
  }
  run(/Sign the macOS update manifests/, { XINGMANG_UPDATE_SIGNING_KEY: signer.privateKeyText })
  run(/Verify the merged macOS update manifests/, { MACOS_BUILT: 'false' }, publishJob, false)
  run(/Verify the merged macOS update manifests/)
  const output = fs.readFileSync(file('out'), 'utf8')
  for (const [site, suffix] of sites) {
    const digest = hash(fs.readFileSync(file('release-artifacts' + suffix, 'latest-mac.yml')))
    assert.ok(output.includes(site + '_mac_sha256=' + digest))
    env[site.toUpperCase() + '_MAC_SHA256'] = digest
  }
  const publish = /Publish the update manifests/
  const upload = /Upload the installers and their blockmaps/
  run(upload)
  run(upload)
  const intel = releaseArtifactNames(version, 'x64').zip
  const local = file('release-artifacts-api', intel)
  const original = fs.readFileSync(local)
  fs.appendFileSync(local, 'different')
  run(upload, {}, publishJob, false)
  assert.deepEqual(fs.readFileSync(file('bucket', 'xingmang-manager-api', intel)), original)
  fs.writeFileSync(local, original)
  run(publish)
  run(/Re-verify the publisher signatures on the live macOS manifests/)
  run(publish) // 同一发布重跑只能读回比对，不能覆盖归档。
  const archive = (suffix) => file('bucket', 'xingmang-manager' + suffix, 'manifests', version, 'latest-mac.yml')
  for (const [site, suffix] of sites) {
    const mirror = workflow.jobs['cos-sync' + suffix]
    const digest = env[site.toUpperCase() + '_MAC_SHA256']
    const dir = 'release-artifacts' + suffix
    assert.ok(mirror.steps.some((step) => step.with?.path === dir && step.with?.name?.startsWith('macos-release')))
    assert.ok(mirror.steps.some((step) => step.run?.includes('sync-manager-release-cos.cjs --directory ' + dir + ' ')))
    const dest = file(dir, 'latest-mac.yml')
    fs.writeFileSync(dest, 'unsigned')
    run(/Read the signed macOS archive/, { EXPECTED_SHA256: digest }, mirror)
    assert.deepEqual(fs.readFileSync(dest), fs.readFileSync(archive(suffix)))
    assert.ok(fs.readFileSync(file('summary'), 'utf8').includes(site + '_mac_sha256=' + digest))
  }
  // 归档只改一个空格，文件项签名仍然成立。完整字节摘要与冻结保护都要拒绝它。
  const target = archive('-api')
  fs.appendFileSync(target, '\n')
  const changed = fs.readFileSync(target)
  run(/Read the signed macOS archive/, { EXPECTED_SHA256: env.API_MAC_SHA256 }, workflow.jobs['cos-sync-api'], false)
  run(publish, {}, publishJob, false)
  assert.deepEqual(fs.readFileSync(target), changed)
})
test('archive-only checks both sites but never creates or moves a release tag', {
  skip: !macWorkflowBash && '需要 Bash，Windows 可指定 XINGMANG_TEST_GIT_BASH',
}, (t) => {
  const workspace = createPinnedWorkspace('xingmang-archive-plan-', [])
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))
  const version = '0.2.28'
  fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ version }))
  fs.mkdirSync(path.join(workspace, 'changes', 'unreleased'), { recursive: true })
  for (const [dir, bytes] of [['release-artifacts', 'one'], ['release-artifacts-api', 'two']]) {
    fs.mkdirSync(path.join(workspace, dir))
    fs.writeFileSync(path.join(workspace, dir, 'latest.yml'), manifestText(version, bytes))
  }
  const env = {
    PATH: '/usr/bin:/bin', HOME: workspace, RUNNER_TEMP: '.', GITHUB_OUTPUT: 'out', GITHUB_STEP_SUMMARY: 'summary',
    TEST_NODE: process.execPath.replaceAll('\\', '/'), NODE_OPTIONS: PRESERVE_SYMLINKS.join(' '),
    PLATFORMS: 'both', ARCHIVE_ONLY: 'true', PUBLISH_LINUX: 'true', CONFIRM_VERSION: version, PACKAGE_VERSION: version,
    DISPATCH_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'test/project', SHIPPED_SHA: SHIPPED, SITES: 'xm api',
    PUBLIC_BASE: 'https://example.test/xingmang-manager', API_PUBLIC_BASE: 'https://example.test/xingmang-manager-api',
    TAG_SHA: '', WITHDRAWN: 'no',
  }
  const offline = `
    node() { "$TEST_NODE" "$@"; }
    gh() {
      echo "$*" >> calls
      case "$*" in
        *--method*) return 1 ;;
        *matching-refs*) if [ -n "$TAG_SHA" ]; then echo "refs/tags/v$PACKAGE_VERSION commit $TAG_SHA"; fi ;;
      esac
    }
    curl() {
      echo "$*" >> calls
      if [[ "$*" == *xingmang-manager-api/service-status.json* && "$WITHDRAWN" == yes ]]; then
        while [ "$1" != --output ]; do shift; done
        echo '{"badVersions":["0.2.28"]}' > "$2"
        printf 200
      else
        printf 404
      fi
    }
  `
  function run(step, extra = {}, success = true) {
    const result = spawnSync(macWorkflowBash, ['-c', offline + '\n' + step.run], {
      cwd: workspace, encoding: 'utf8', env: { ...env, ...extra }, timeout: 30_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status === 0, success, result.stdout + result.stderr)
  }
  const guard = workflow.jobs.archive.steps.find(step => step.name?.startsWith('Refuse to overwrite'))
  assert.equal(guard.env.ARCHIVE_ONLY, '${{ inputs.archive_only }}')
  assert.equal(planStep.env.ARCHIVE_ONLY, guard.env.ARCHIVE_ONLY)
  for (const TAG_SHA of ['', SHIPPED]) {
    run(planStep, { TAG_SHA })
    const { action } = readOutputs(path.join(workspace, 'out'))
    assert.equal(action, 'none')
    run(reserveStep, { ACTION: action })
    run(guard, { TAG_SHA })
  }
  assert.match(fs.readFileSync(path.join(workspace, 'summary'), 'utf8'), /只存档/)
  assert.doesNotMatch(fs.readFileSync(path.join(workspace, 'calls'), 'utf8'), /--method/)
  run(planStep, { TAG_SHA: EARLIER }, false)
  run(planStep, { WITHDRAWN: 'yes' }, false)
  run(guard, { WITHDRAWN: 'yes' }, false)
  for (const PLATFORMS of ['all', 'linux', 'macos', 'windows']) run(planStep, { PLATFORMS }, false)
})

test('archive-only freezes both signed feeds and their versioned downloads for rollback', async (t) => {
  const { createHash } = require('node:crypto')
  const { gzipSync } = require('node:zlib')
  const { releaseArtifactNames, developerIdArtifactNames } = require('./macos-artifact-names.cjs')
  const { signManifestText, verifyManifestText } = require('./update-manifest-signature.cjs')
  const { verifyBackup } = require('./rollback-release.cjs')
  const { archiveRelease } = require('./release-archive.cjs')
  const version = '0.2.28'
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-archive-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const signer = createTestSigner()
  const pinnedKeys = [signer.publicKey]
  const env = {
    R2_ACCOUNT_ID: 'stub', R2_BUCKET: 'stub', RUNNER_TEMP: directory,
    GITHUB_SHA: SHIPPED, GITHUB_RUN_ID: '17', GITHUB_RUN_ATTEMPT: '1',
  }
  const bucket = new Map()
  const writes = []
  const downloads = []
  const manifests = []
  const feeds = [
    ['xm', '', 'xingmang-manager', 'XM_MAC_SHA256'],
    ['api', '-api', 'xingmang-manager-api', 'API_MAC_SHA256'],
    ['xm', '-developer-id', 'xingmang-manager/developer-id', 'XM_DEVELOPER_ID_SHA256'],
  ]
  for (const [site, suffix, prefix, digestKey] of feeds) {
    const dir = path.join(directory, 'release-artifacts' + suffix)
    fs.mkdirSync(dir)
    const developerId = suffix === '-developer-id'
    const names = developerId ? developerIdArtifactNames : releaseArtifactNames
    for (const name of ['latest.yml', 'latest-mac.yml', 'service-status.json']) bucket.set(prefix + '/' + name, 'live')
    for (const name of developerId ? ['latest-mac.yml'] : ['latest.yml', 'latest-mac.yml']) {
      const mac = name === 'latest-mac.yml'
      const dmgs = {}
      const urls = mac ? ['arm64', 'x64'].map(arch => {
        const { dmg, zip } = names(version, arch)
        const image = Buffer.from(prefix + dmg)
        fs.writeFileSync(path.join(dir, dmg), image)
        dmgs[dmg] = { size: image.length, sha256: createHash('sha256').update(image).digest('hex') }
        return zip
      }) : ['XingMang-AI-Manager-0.2.28-Setup.exe']
      const files = urls.map(url => {
        const data = Buffer.from(site + url)
        fs.writeFileSync(path.join(dir, url), data)
        fs.writeFileSync(path.join(dir, url + '.blockmap'), gzipSync(JSON.stringify({
          version: '2', files: [{ name: url, sizes: [data.length], checksums: ['YQ=='], offset: 0 }],
        })))
        return { url, size: data.length, sha512: createHash('sha512').update(data).digest('base64') }
      })
      const unsigned = YAML.stringify({
        version, files, path: files[0].url, sha512: files[0].sha512,
        ...(mac ? { minimumSystemVersion: '22.0.0' } : {}),
        ...(developerId ? { xingmangDeveloperIdSha1: 'AB'.repeat(20), xingmangDeveloperIdDmgs: dmgs } : {}),
      })
      const signed = signManifestText(unsigned, signer.privateKey, pinnedKeys, { site, name })
      fs.writeFileSync(path.join(dir, name), signed)
      if (mac) env[digestKey] = createHash('sha256').update(signed).digest('hex')
      manifests.push({ site, name, prefix, signed, digestKey, key: prefix + '/manifests/' + version + '/' + name })
    }
  }

  // 不启动外部程序。只有带首次创建条件的写入能进入临时桶。
  let readError
  let lostResponse
  let concurrent
  let stale
  let storageCalls = 0
  const archiveIds = new Map()
  function run(command, args) {
    storageCalls++
    const value = flag => args[args.indexOf(flag) + 1]
    if (command === 'curl') {
      const key = new URL(args.at(-1)).pathname.slice(1)
      downloads.push(key)
      fs.writeFileSync(value('--output'), stale === key ? 'stale' : bucket.get(key))
      return { status: 0, stdout: '200' }
    }
    assert.equal(command, 'aws')
    assert.equal(args[0], 's3api')
    const key = value('--key')
    if (args[1] === 'get-object') {
      if (readError === key) return { status: 1, stderr: 'AccessDenied' }
      if (!bucket.has(key)) return { status: 1, stderr: 'An error occurred (NoSuchKey) when calling the GetObject operation' }
      fs.writeFileSync(args.at(-1), bucket.get(key))
      return { status: 0, stdout: JSON.stringify({ Metadata: { 'object-id': archiveIds.get(key) } }) }
    }
    assert.equal(args[1], 'put-object')
    assert.equal(value('--if-none-match'), '*')
    assert.equal(bucket.has(key), false, key)
    if (key === concurrent) {
      bucket.set(key, 'another writer')
      return { status: 1, stderr: 'PreconditionFailed' }
    }
    writes.push(key)
    if (key.endsWith('.yml')) {
      assert.ok(args.includes('--metadata'), 'frozen manifests must carry the object identity in the conditional PUT')
      const id = value('--metadata').match(/^object-id=([\w-]+)$/)?.[1]
      assert.ok(id && ![...archiveIds.values()].includes(id))
      archiveIds.set(key, id)
    }
    bucket.set(key, fs.readFileSync(value('--body')))
    return { status: key === lostResponse ? 1 : 0 }
  }
  const archive = () => archiveRelease({ directory, version, env, pinnedKeys, run })
  const official = path.join(directory, 'release-artifacts-developer-id')
  const signedMac = manifests.at(-1)
  const approved = env.XM_DEVELOPER_ID_SHA256
  delete env.XM_DEVELOPER_ID_SHA256
  await assert.rejects(archive(), /清单与签发时不一致/)
  env.XM_DEVELOPER_ID_SHA256 = approved
  for (const name of fs.readdirSync(official)) {
    const file = path.join(official, name)
    fs.renameSync(file, file + '.missing')
    await assert.rejects(archive(), { code: 'ENOENT' })
    fs.renameSync(file + '.missing', file)
  }
  const intelDmg = path.join(official, developerIdArtifactNames(version, 'x64').dmg)
  const image = fs.readFileSync(intelDmg)
  fs.writeFileSync(intelDmg, Buffer.alloc(image.length))
  await assert.rejects(archive(), /\.dmg/)
  fs.writeFileSync(intelDmg, image)
  const officialFile = path.join(official, signedMac.name)
  for (const [swapped, reason] of [
    [manifests[1].signed, /安装包不一致/],
    [signedMac.signed.replace('xingmangSiteSignature:', 'missing:'), /没有分站签名/],
    [signedMac.signed.replace('AB'.repeat(20), 'ab'.repeat(20)), /证书指纹/],
    [signedMac.signed.replace('xingmangDeveloperIdDmgs:', 'missing:'), /DMG 记录/],
  ]) {
    fs.writeFileSync(officialFile, swapped)
    env.XM_DEVELOPER_ID_SHA256 = createHash('sha256').update(swapped).digest('hex')
    await assert.rejects(archive(), reason)
  }
  fs.writeFileSync(officialFile, signedMac.signed)
  env.XM_DEVELOPER_ID_SHA256 = approved
  const originalDigest = env.API_MAC_SHA256
  env.API_MAC_SHA256 = '0'.repeat(64)
  await assert.rejects(archive(), /Mac 清单与签发时不一致/)
  env.API_MAC_SHA256 = originalDigest
  const apiWindows = path.join(directory, 'release-artifacts-api', 'latest.yml')
  fs.writeFileSync(apiWindows, manifests[0].signed)
  await assert.rejects(archive(), /签的是星芒站那套包，不是历史站的/)
  fs.writeFileSync(apiWindows, manifests[2].signed)
  const intelMap = path.join(directory, 'release-artifacts-api', releaseArtifactNames(version, 'x64').blockmap)
  const savedMap = fs.readFileSync(intelMap)
  fs.writeFileSync(intelMap, 'invalid')
  await assert.rejects(archive(), /blockmap/)
  fs.writeFileSync(intelMap, savedMap)
  assert.equal(storageCalls, 0)
  assert.deepEqual(writes, [])
  lostResponse = manifests[0].key
  const summary = await archive()
  assert.equal(writes.length, 27)
  assert.deepEqual(writes.slice(-5).sort(), manifests.map(item => item.key).sort())
  const officialKeys = fs.readdirSync(official).map(name => name === signedMac.name ? signedMac.key : signedMac.prefix + '/' + name)
  assert.deepEqual(writes.filter(key => key.includes('/developer-id/')).sort(), officialKeys.sort())
  assert.ok(summary.includes('xm_developer_id_sha256=' + approved))
  const evidence = JSON.parse(summary.match(/^ROLLBACK_ARCHIVES=(.+)$/m)[1])
  for (const { key, signed } of manifests) {
    assert.deepEqual(evidence[key], { id: archiveIds.get(key), sha256: createHash('sha256').update(signed).digest('hex') })
  }
  assert.deepEqual(downloads.sort(), [...writes].sort())
  for (const [key, value] of bucket) {
    if (!writes.includes(key)) assert.equal(value, 'live', key)
  }
  // 用回退程序实际读取存档，下载只从按站区分的临时桶取。
  t.mock.method(globalThis, 'fetch', async url => {
    const key = new URL(url).pathname.slice(1)
    assert.ok(bucket.has(key), key)
    return Object.defineProperty(new Response(bucket.get(key)), 'url', { value: String(url) })
  })
  for (const { site, name, prefix, signed, key, digestKey } of manifests) {
    const file = path.join(directory, site + '-' + name)
    fs.writeFileSync(file, bucket.get(key))
    assert.equal(fs.readFileSync(file, 'utf8'), signed)
    verifyManifestText(signed, pinnedKeys, { site, name })
    assert.ok(summary.includes(key))
    assert.ok(summary.includes(digestKey.toLowerCase() + '=' + env[digestKey]))
    await verifyBackup({ file, name, expected: version, live: '1.0.0', baseUrl: 'https://example.test/' + prefix + '/' })
  }
  writes.length = 0
  await archive()
  assert.deepEqual(writes, [])
  const originalId = archiveIds.get(signedMac.key)
  archiveIds.delete(signedMac.key)
  await assert.rejects(archive(), /对象身份/)
  assert.deepEqual(writes, [])
  archiveIds.set(signedMac.key, originalId)
  // 正式版和自签版的 DMG 同名。补正式版时，只取它自己的那一份。
  const damaged = signedMac.prefix + '/' + path.basename(intelDmg)
  bucket.delete(damaged)
  concurrent = damaged
  await assert.rejects(archive(), /不一致/)
  assert.equal(bucket.get(damaged), 'another writer')
  assert.deepEqual(writes, [])
  concurrent = undefined
  bucket.delete(damaged)
  await archive()
  assert.deepEqual(writes, [damaged])
  assert.deepEqual(bucket.get(damaged), image)
  writes.length = 0
  const last = manifests.at(-1).key
  const first = downloads[0]
  const saved = bucket.get(first)
  bucket.delete(first)
  // 最后一份只有空白不同也必须在写第一件前发现。
  bucket.set(last, manifests.at(-1).signed + '\n')
  await assert.rejects(archive(), /不一致/)
  assert.deepEqual(writes, [])
  bucket.set(last, manifests.at(-1).signed)
  readError = last
  await assert.rejects(archive(), /读取/)
  assert.deepEqual(writes, [])
  readError = undefined
  await archive()
  assert.deepEqual(writes, [first])
  assert.deepEqual(bucket.get(first), saved)
  stale = last
  await assert.rejects(archive(), /不一致/)
  stale = undefined
  bucket.set(first, 'different')
  await assert.rejects(archive(), /不一致/)
  assert.equal(bucket.get(first), 'different')
})

const describeRolloutStep = tagJob.steps.find((step) => /Show the approver how far this release will reach/.test(step.name || ''))

test('the rollout is written by the publish job itself, after the installers check out and before the manifests switch', () => {
  const verify = stepIndex(publishJob, /Verify the uploaded files are downloadable/)
  const decide = publishJob.steps.indexOf(decideRolloutStep)
  const sign = publishJob.steps.indexOf(signRolloutStep)
  const upload = publishJob.steps.indexOf(uploadRolloutStep)
  const manifest = stepIndex(publishJob, /Publish the update manifests/)
  assert.ok(verify >= 0 && decide > verify, '安装包核对过了才动状态文件：前面停下时线上什么都没变')
  assert.ok(upload > decide && manifest > upload, '放量必须在换清单之前写好、核对过')
  // D85：撤回名单那几项签上发布者签名才传，签名只拿私钥、跟上传同一个条件。
  assert.ok(sign > decide && upload > sign, '算好、签上、再传')
  assert.equal(signRolloutStep.if, "${{ steps.rollout.outputs.write == 'true' }}")
  const batch = stepIndex(publishJob, /Publish the frozen batch/)
  assert.ok(batch > sign && batch < manifest)
  assert.equal(publishJob.steps[batch].if, "${{ !startsWith(env.PACKAGE_VERSION, '0.') }}")
  assert.deepEqual(Object.keys(signRolloutStep.env), ['SITES', 'XINGMANG_UPDATE_SIGNING_KEY'])
  assert.match(signRolloutStep.run, /for site in \$SITES; do/)
  assert.match(signRolloutStep.run, /xm\) file="\$RUNNER_TEMP\/rollout-status\.json"/)
  assert.match(signRolloutStep.run, /api\) file="\$RUNNER_TEMP\/rollout-status-api\.json"/)
  assert.match(signRolloutStep.run, /node scripts\/service-status-signature\.cjs sign --file "\$file"$/m)
  assert.equal(decideRolloutStep.env.ROLLOUT, '${{ inputs.rollout }}')
  assert.match(decideRolloutStep.run, /node scripts\/release-rollout\.cjs plan --version "\$PACKAGE_VERSION" --rollout "\$ROLLOUT" --site "\$site"/)
  // 只在算出来要改时才上传；上传的只有状态文件，传进各站自己的目录，传完核对客户读到的就是这一份。
  assert.equal(uploadRolloutStep.if, "${{ steps.rollout.outputs.write == 'true' && startsWith(env.PACKAGE_VERSION, '0.') }}")
  const uploads = commandLines(uploadRolloutStep.run).filter((line) => /aws s3 cp/.test(line))
  assert.equal(uploads.length, 1)
  assert.match(uploadRolloutStep.run, /"s3:\/\/\$R2_BUCKET\/\$prefix\/service-status\.json"/)
  assert.match(uploadRolloutStep.run, /cmp -s "\$RUNNER_TEMP\/rollout-status\$suffix\.json" "\$RUNNER_TEMP\/rollout-published\$suffix\.json"/)
  // 算的那一步只读：碰不到凭据，也不往线上写。
  assert.doesNotMatch(JSON.stringify(decideRolloutStep), /secrets\.|aws s3/)
})

test('the run page shows how far the release will reach before either approval', () => {
  const plan = tagJob.steps.indexOf(planStep)
  const describe = tagJob.steps.indexOf(describeRolloutStep)
  const reserve = tagJob.steps.indexOf(reserveStep)
  // 判断过这次真要对外发、tag 还没占时就写好；比例写错就停在占 tag 之前。
  assert.ok(plan >= 0 && describe > plan && reserve > describe)
  assert.equal(describeRolloutStep.if, "${{ steps.plan.outputs.action != 'none' }}")
  assert.equal(describeRolloutStep.env.ROLLOUT, '${{ inputs.rollout }}')
  assert.match(describeRolloutStep.run, /^node scripts\/release-rollout\.cjs describe /)
  assert.match(describeRolloutStep.run, /--summary "\$GITHUB_STEP_SUMMARY"/)
})

// 算放量、传状态文件两步真的跑一遍：curl 桩从一个本地「更新目录」取文件，aws 桩把文件写回那个目录
// （就像传上去马上读得到），并记下传了什么。
// 状态文件签名用测试那把钥匙（service-status-signature.test-support.cjs）：临时目录里只钉它的公钥。
// 两个站（0.2.27 起）：historyArtifacts 是历史站那套要发的清单名，historyLive 是历史站目录里线上的文件；
// served 下按前缀分目录，跟桶里一样。
function runRolloutSteps({ rollout = '20: 先推给两成电脑（平时都选这个）', artifacts = ['latest.yml', 'latest-mac.yml'], live = {}, historyArtifacts = null, historyLive = {}, statusCode = null, stale = false }) {
  const workspace = createPinnedWorkspace('xingmang-publish-rollout-', [getRolloutSigner().publicKey])
  const binDirectory = path.join(workspace, 'bin')
  const servedRoot = path.join(workspace, 'served')
  const served = path.join(servedRoot, 'xingmang-manager')
  const historyServed = path.join(servedRoot, 'xingmang-manager-api')
  for (const directory of [binDirectory, servedRoot, served, historyServed, path.join(workspace, 'release-artifacts')]) fs.mkdirSync(directory)
  for (const name of artifacts) fs.writeFileSync(path.join(workspace, 'release-artifacts', name), manifestText('0.2.23', name))
  for (const [name, text] of Object.entries(live)) fs.writeFileSync(path.join(served, name), text)
  if (historyArtifacts) {
    fs.mkdirSync(path.join(workspace, 'release-artifacts-api'))
    for (const name of historyArtifacts) fs.writeFileSync(path.join(workspace, 'release-artifacts-api', name), manifestText('0.2.23', `api ${name}`))
  }
  for (const [name, text] of Object.entries(historyLive)) fs.writeFileSync(path.join(historyServed, name), text)
  const logPath = path.join(workspace, 'commands.log')
  const outputPath = path.join(workspace, 'github-output')
  // 带 --write-out 的取法照真的 curl 打出状态码；不带的（--fail）取不到就以非 0 退出。
  const curlStub = `#!/bin/bash
output=''
writeout=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  if [ "$1" = '--write-out' ]; then writeout=1; shift; fi
  shift
done
key=\${1#https://*/}
name=$(basename "$key")
${statusCode ? `if [ "$name" = 'service-status.json' ]; then printf '<html>busy</html>' > "$output"; printf ${statusCode}; exit 0; fi` : ''}
if [ -f ${JSON.stringify(servedRoot)}/"$key" ]; then
  cp ${JSON.stringify(servedRoot)}/"$key" "$output"
  ${stale ? `[ "$name" = 'service-status.json' ] && printf '{"cached":true}' > "$output"` : ':'}
  if [ -n "$writeout" ]; then printf 200; fi
elif [ -n "$writeout" ]; then
  printf 404
else
  exit 22
fi
`
  const awsStub = `#!/bin/bash
printf 'aws %s\\n' "$*" >> ${JSON.stringify(logPath)}
cp "$3" ${JSON.stringify(servedRoot)}/"\${4#s3://*/}"
`
  for (const [name, body] of [['curl', curlStub], ['aws', awsStub]]) {
    const executable = path.join(binDirectory, name)
    fs.writeFileSync(executable, body)
    fs.chmodSync(executable, 0o755)
  }
  const env = {
    PATH: `${binDirectory}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: workspace,
    RUNNER_TEMP: workspace,
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: path.join(workspace, 'summary.md'),
    PACKAGE_VERSION: '0.2.23',
    OBJECT_PREFIX: 'xingmang-manager',
    API_OBJECT_PREFIX: 'xingmang-manager-api',
    R2_ACCOUNT_ID: 'stub',
    R2_BUCKET: 'stub',
    PUBLIC_BASE: 'https://updates.example.test/xingmang-manager',
    API_PUBLIC_BASE: 'https://updates.example.test/xingmang-manager-api',
    SITES: historyArtifacts ? 'xm api' : 'xm',
    ROLLOUT: rollout,
    NODE_OPTIONS: PRESERVE_SYMLINKS.join(' '),
  }
  const decided = spawnSync(SHELL_PATH, ['-c', decideRolloutStep.run], { cwd: workspace, encoding: 'utf8', env })
  const outputs = readOutputs(outputPath)
  const signed = decided.status === 0 && outputs.write === 'true'
    ? spawnSync(SHELL_PATH, ['-c', signRolloutStep.run], { cwd: workspace, encoding: 'utf8', env: { ...env, XINGMANG_UPDATE_SIGNING_KEY: getRolloutSigner().privateKeyText } })
    : null
  const uploaded = signed?.status === 0
    ? spawnSync(SHELL_PATH, ['-c', uploadRolloutStep.run], { cwd: workspace, encoding: 'utf8', env })
    : null
  function readStatus(directory) {
    const statusPath = path.join(directory, 'service-status.json')
    return fs.existsSync(statusPath) ? JSON.parse(fs.readFileSync(statusPath, 'utf8')) : null
  }
  const status = readStatus(served)
  const historyStatus = readStatus(historyServed)
  const summaryPath = path.join(workspace, 'summary.md')
  const summary = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : ''
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
  fs.rmSync(workspace, { recursive: true, force: true })
  return { decided, signed, uploaded, outputs, status, historyStatus, summary, log }
}

function signedForRollout(status) {
  return JSON.stringify(signStatus(status, getRolloutSigner().privateKey, [getRolloutSigner().publicKey]))
}

test('a first release writes two in ten into the live status file and keeps every other switch', posixOnly, () => {
  const run = runRolloutSteps({
    live: {
      'latest.yml': manifestText('0.2.22', 'windows'),
      'service-status.json': JSON.stringify({ badVersions: ['0.2.10'], minimumVersion: '0.2.22' }),
    },
  })
  assert.equal(run.decided.status, 0, run.decided.stdout + run.decided.stderr)
  assert.equal(run.outputs.write, 'true')
  assert.equal(run.signed.status, 0, run.signed.stdout + run.signed.stderr)
  assert.equal(run.uploaded.status, 0, run.uploaded.stdout + run.uploaded.stderr)
  assert.deepEqual(run.status.rollout, { version: '0.2.23', percent: 20 })
  assert.deepEqual(run.status.badVersions, ['0.2.10'])
  assert.equal(run.status.minimumVersion, '0.2.22')
  // 传上去的就是签过名的那一份（上传那步还核对了客户读到的跟它逐字节一样）。
  assert.equal(inspectStatusSignature(run.status, [getRolloutSigner().publicKey]), 'signed')
  assert.match(run.log, /^aws s3 cp \S+rollout-status\.json s3:\/\/stub\/xingmang-manager\/service-status\.json /m)
  assert.match(run.uploaded.stdout, /客户会用的地址已经读到新的分批放量/)

  // 线上还没有状态文件（404）：从空白开始写。
  const blank = runRolloutSteps({})
  assert.equal(blank.uploaded.status, 0, blank.uploaded.stdout + blank.uploaded.stderr)
  assert.deepEqual(blank.status.rollout, { version: '0.2.23', percent: 20 })
  assert.equal(inspectStatusSignature(blank.status, [getRolloutSigner().publicKey]), 'signed')
})

test('a release that leaves the rollout alone still signs a live status file that is not signed yet (D85)', posixOnly, () => {
  // 快修选 100、线上又没有放量：放量不用改。可线上那份还没签过的话，第一个验签名的版本一装上就不认撤回名单、
  // 最低版本，所以照原样重写一份、签上再传。
  const unsigned = { badVersions: ['0.2.10'], minimumVersion: '0.2.22', maintenance: { active: true } }
  const quickFix = runRolloutSteps({ rollout: '100', live: { 'latest.yml': manifestText('0.2.22', 'windows'), 'service-status.json': JSON.stringify(unsigned) } })
  assert.equal(quickFix.decided.status, 0, quickFix.decided.stdout + quickFix.decided.stderr)
  assert.equal(quickFix.outputs.write, 'true')
  assert.match(quickFix.decided.stdout, /还没有发布者签名，0\.2\.25 起的客户端不认它们。这次照原样重写一份、签上再传/)
  assert.equal(quickFix.uploaded.status, 0, quickFix.uploaded.stdout + quickFix.uploaded.stderr)
  assert.deepEqual(quickFix.status.badVersions, ['0.2.10'])
  assert.equal(quickFix.status.minimumVersion, '0.2.22')
  assert.deepEqual(quickFix.status.maintenance, { active: true })
  assert.equal(quickFix.status.rollout, undefined)
  assert.equal(inspectStatusSignature(quickFix.status, [getRolloutSigner().publicKey]), 'signed')

  // 已经签好的：照旧不动。
  const settled = runRolloutSteps({ rollout: '100', live: { 'latest.yml': manifestText('0.2.22', 'windows'), 'service-status.json': signedForRollout(unsigned) } })
  assert.equal(settled.decided.status, 0, settled.decided.stdout + settled.decided.stderr)
  assert.equal(settled.outputs.write, 'false')
  assert.equal(settled.uploaded, null)
})

test('a rerun leaves the rollout alone, and anything unreadable stops before the manifests', posixOnly, () => {
  const paused = signedForRollout({ rollout: { version: '0.2.23', percent: 0 } })
  const rerun = runRolloutSteps({ live: { 'latest.yml': manifestText('0.2.23', 'windows'), 'latest-mac.yml': manifestText('0.2.23', 'mac'), 'service-status.json': paused } })
  assert.equal(rerun.decided.status, 0, rerun.decided.stdout + rerun.decided.stderr)
  assert.equal(rerun.outputs.write, 'false')
  assert.equal(rerun.uploaded, null)
  assert.deepEqual(rerun.status, JSON.parse(paused))
  // 线上那份没签过名：放量照样不动，只是签上再传（停住的那 0 不会被放回两成）。
  const unsignedRerun = runRolloutSteps({ live: { 'latest.yml': manifestText('0.2.23', 'windows'), 'latest-mac.yml': manifestText('0.2.23', 'mac'), 'service-status.json': JSON.stringify({ rollout: { version: '0.2.23', percent: 0 } }) } })
  assert.equal(unsignedRerun.outputs.write, 'true')
  assert.equal(unsignedRerun.uploaded.status, 0, unsignedRerun.uploaded.stdout + unsignedRerun.uploaded.stderr)
  assert.deepEqual(unsignedRerun.status.rollout, { version: '0.2.23', percent: 0 })
  assert.equal(inspectStatusSignature(unsignedRerun.status, [getRolloutSigner().publicKey]), 'signed')

  const busy = runRolloutSteps({ statusCode: 503 })
  assert.notEqual(busy.decided.status, 0)
  assert.match(busy.decided.stdout, /::error::读取星芒站线上 service-status\.json 失败（HTTP 503）/)
  assert.equal(busy.log, '')

  // 传上去了，客户会用的地址读回来的却不是这一份（缓存）：停下，不往下换清单。
  const stale = runRolloutSteps({ stale: true, live: { 'service-status.json': signedForRollout({}) } })
  assert.equal(stale.decided.status, 0, stale.decided.stdout + stale.decided.stderr)
  assert.notEqual(stale.uploaded.status, 0)
  assert.match(stale.uploaded.stdout, /::error::星芒站的分批放量传上去了，但客户会用的地址读到的不是这一份/)
})

// 0.2.27 起两个站各有一份状态文件：同一个比例，按站各算、各签、各传进自己的目录。
test('each site gets its own rollout in its own status file, at the same share', posixOnly, () => {
  const run = runRolloutSteps({
    live: {
      'latest.yml': manifestText('0.2.22', 'windows'),
      'service-status.json': JSON.stringify({ badVersions: ['0.2.10'], minimumVersion: '0.2.22', maintenance: { active: true } }),
    },
    historyArtifacts: ['latest.yml', 'latest-mac.yml'],
  })
  assert.equal(run.decided.status, 0, run.decided.stdout + run.decided.stderr)
  assert.equal(run.outputs.write, 'true')
  assert.equal(run.signed.status, 0, run.signed.stdout + run.signed.stderr)
  assert.equal(run.uploaded.status, 0, run.uploaded.stdout + run.uploaded.stderr)
  assert.deepEqual(run.status.rollout, { version: '0.2.23', percent: 20 })
  assert.deepEqual(run.status.badVersions, ['0.2.10'])
  // 历史站目录里原来没有状态文件：照星芒站线上那份整份抄过来再写放量（历史站那套的
  // 维护提示、远程开关这些全按这一份）。
  assert.deepEqual(run.historyStatus.rollout, { version: '0.2.23', percent: 20 })
  assert.deepEqual(run.historyStatus.badVersions, ['0.2.10'])
  assert.equal(run.historyStatus.minimumVersion, '0.2.22')
  assert.deepEqual(run.historyStatus.maintenance, { active: true })
  assert.match(run.decided.stdout, /历史站线上还没有 service-status\.json，照星芒站线上那份抄一份/)
  assert.equal(inspectStatusSignature(run.status, [getRolloutSigner().publicKey]), 'signed')
  assert.equal(inspectStatusSignature(run.historyStatus, [getRolloutSigner().publicKey]), 'signed')
  assert.match(run.log, /^aws s3 cp \S+\/rollout-status\.json s3:\/\/stub\/xingmang-manager\/service-status\.json /m)
  assert.match(run.log, /^aws s3 cp \S+\/rollout-status-api\.json s3:\/\/stub\/xingmang-manager-api\/service-status\.json /m)
  assert.match(run.summary, /### 分批放量（星芒站那套包）/)
  assert.match(run.summary, /### 分批放量（历史站那套包）/)
  assert.match(run.uploaded.stdout, /历史站：客户会用的地址已经读到新的分批放量/)

  // 历史站已经有自己那份：只叠在它自己那份上。
  const own = runRolloutSteps({
    live: { 'latest.yml': manifestText('0.2.22', 'windows'), 'service-status.json': JSON.stringify({ badVersions: ['0.2.10'], minimumVersion: '0.2.22' }) },
    historyArtifacts: ['latest.yml'],
    historyLive: { 'service-status.json': signedForRollout({ badVersions: ['0.2.5'] }) },
  })
  assert.equal(own.uploaded.status, 0, own.uploaded.stdout + own.uploaded.stderr)
  assert.deepEqual(own.historyStatus.badVersions, ['0.2.5'])
  assert.equal(own.historyStatus.minimumVersion, undefined)

  // 快修选 100、星芒站那份已经签好不用动：历史站照样整份抄过去、签上再传，历史站目录里不能没有状态文件。
  const quickFix = runRolloutSteps({
    rollout: '100',
    live: { 'latest.yml': manifestText('0.2.22', 'windows'), 'service-status.json': signedForRollout({ badVersions: ['0.2.10'] }) },
    historyArtifacts: ['latest.yml'],
  })
  assert.equal(quickFix.outputs.write, 'true')
  assert.equal(quickFix.uploaded.status, 0, quickFix.uploaded.stdout + quickFix.uploaded.stderr)
  assert.deepEqual(quickFix.historyStatus.badVersions, ['0.2.10'])
  assert.equal(inspectStatusSignature(quickFix.historyStatus, [getRolloutSigner().publicKey]), 'signed')
  assert.match(quickFix.log, /xingmang-manager-api\/service-status\.json/)
  assert.doesNotMatch(quickFix.log, /s3:\/\/stub\/xingmang-manager\/service-status\.json/)
})

test('a site whose status file needs nothing is left alone while the other one is written', posixOnly, () => {
  // 星芒站这边是重跑（线上清单已是这一版、放量已经停在 0），历史站那边第一次发。
  const paused = signedForRollout({ rollout: { version: '0.2.23', percent: 0 } })
  const run = runRolloutSteps({
    live: { 'latest.yml': manifestText('0.2.23', 'windows'), 'latest-mac.yml': manifestText('0.2.23', 'mac'), 'service-status.json': paused },
    historyArtifacts: ['latest.yml', 'latest-mac.yml'],
  })
  assert.equal(run.decided.status, 0, run.decided.stdout + run.decided.stderr)
  assert.equal(run.outputs.write, 'true')
  assert.equal(run.uploaded.status, 0, run.uploaded.stdout + run.uploaded.stderr)
  assert.deepEqual(run.status, JSON.parse(paused))
  assert.deepEqual(run.historyStatus.rollout, { version: '0.2.23', percent: 20 })
  const uploads = run.log.trim().split('\n')
  assert.equal(uploads.length, 1, run.log)
  assert.match(uploads[0], /s3:\/\/stub\/xingmang-manager-api\/service-status\.json/)

  // 历史站读不到：两个站都停在换清单之前，星芒站也不传。
  const busy = runRolloutSteps({ historyArtifacts: ['latest.yml'], historyLive: {}, statusCode: 503 })
  assert.notEqual(busy.decided.status, 0)
  assert.equal(busy.log, '')
})

// 换清单那一步真的跑一遍（两个站）：aws 桩按先后记下每一次写，curl 桩按目录从「线上」取。两个站的
// 备份都做完才开始换；各站的备份、新清单都落在各自的目录。
function runManifestStep({ artifacts, historyArtifacts = null, live = {}, historyLive = {} }) {
  const step = publishJob.steps.find((entry) => /Publish the update manifests/.test(entry.name || ''))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-manifests-'))
  const binDirectory = path.join(workspace, 'bin')
  const servedRoot = path.join(workspace, 'served')
  fs.mkdirSync(binDirectory)
  fs.symlinkSync(path.join(root, 'scripts'), path.join(workspace, 'scripts'))
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(workspace, 'node_modules'))
  for (const [directory, files] of [['release-artifacts', artifacts], ['release-artifacts-api', historyArtifacts], ['served/xingmang-manager', live], ['served/xingmang-manager-api', historyLive]]) {
    if (files === null) continue
    fs.mkdirSync(path.join(workspace, directory), { recursive: true })
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(workspace, directory, name), text)
  }
  const logPath = path.join(workspace, 'writes.log')
  const curlStub = `#!/bin/bash
output=''
while [ "$#" -gt 1 ]; do
  if [ "$1" = '--output' ]; then output=$2; shift; fi
  shift
done
key=\${1#https://*/}
if [ -f ${JSON.stringify(servedRoot)}/"$key" ]; then cp ${JSON.stringify(servedRoot)}/"$key" "$output"; printf 200; else printf 404; fi
`
  const awsStub = `#!/bin/bash
printf '%s <- %s\\n' "\${4#s3://*/}" "$(head -c 200 "$3" | grep -m1 '^version:' || true)" >> ${JSON.stringify(logPath)}
`
  for (const [name, body] of [['curl', curlStub], ['aws', awsStub]]) {
    const executable = path.join(binDirectory, name)
    fs.writeFileSync(executable, body)
    fs.chmodSync(executable, 0o755)
  }
  const result = spawnSync(SHELL_PATH, ['-c', step.run], {
    cwd: workspace,
    encoding: 'utf8',
    env: {
      PATH: `${binDirectory}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: workspace,
      RUNNER_TEMP: workspace,
      PACKAGE_VERSION: '0.2.26',
      OBJECT_PREFIX: 'xingmang-manager',
      API_OBJECT_PREFIX: 'xingmang-manager-api',
      R2_ACCOUNT_ID: 'stub',
      R2_BUCKET: 'stub',
      PUBLIC_BASE: 'https://updates.example.test/xingmang-manager',
      API_PUBLIC_BASE: 'https://updates.example.test/xingmang-manager-api',
      SITES: historyArtifacts ? 'xm api' : 'xm',
    },
  })
  const writes = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n') : []
  fs.rmSync(workspace, { recursive: true, force: true })
  return { status: result.status, output: result.stdout + result.stderr, writes }
}

test('both sites are backed up before either site switches its manifests', posixOnly, () => {
  const run = runManifestStep({
    artifacts: { 'latest.yml': manifestText('0.2.26', 'xm windows') },
    historyArtifacts: { 'latest.yml': manifestText('0.2.26', 'api windows') },
    live: { 'latest.yml': manifestText('0.2.25', 'xm old') },
  })
  assert.equal(run.status, 0, run.output)
  assert.deepEqual(run.writes, [
    'xingmang-manager/manifests/0.2.25/latest.yml <- version: 0.2.25',
    'xingmang-manager/manifests/0.2.26/latest.yml <- version: 0.2.26',
    'xingmang-manager-api/manifests/0.2.26/latest.yml <- version: 0.2.26',
    'xingmang-manager/latest.yml <- version: 0.2.26',
    'xingmang-manager-api/latest.yml <- version: 0.2.26',
  ])
  assert.match(run.output, /已备份星芒站线上的 latest\.yml（0\.2\.25）/)
  assert.match(run.output, /历史站线上还没有 latest\.yml，这次不用备份/)

  // 历史站读不到旧清单：星芒站那边一份都不换。
  const workspaceBroken = runManifestStep({
    artifacts: { 'latest.yml': manifestText('0.2.26', 'xm windows') },
    historyArtifacts: { 'latest.yml': manifestText('0.2.26', 'api windows') },
    historyLive: { 'latest.yml': '<!doctype html><html></html>' },
  })
  assert.notEqual(workspaceBroken.status, 0)
  assert.ok(workspaceBroken.writes.every((line) => line.includes('/manifests/')), workspaceBroken.writes.join('\n'))
})

test('the publish job only goes on with both sites when the history-site set actually arrived', posixOnly, () => {
  const feed = publishJob.steps.find((step) => step.id === 'feed')
  function run({ bothSites, history = true, apiPrefix = publishJob.env.API_OBJECT_PREFIX }) {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-publish-feed-'))
    try {
      for (const name of ['scripts', 'node_modules']) fs.symlinkSync(path.join(root, name), path.join(workspace, name))
      fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ version: '0.2.28' }))
      fs.mkdirSync(path.join(workspace, 'release-artifacts'))
      if (bothSites) fs.writeFileSync(path.join(workspace, 'release-artifacts', 'latest-mac.yml'), 'version: 0.2.28\n')
      if (history) {
        fs.mkdirSync(path.join(workspace, 'release-artifacts-api'))
        fs.writeFileSync(path.join(workspace, 'release-artifacts-api', 'latest-mac.yml'), 'version: 0.2.26\n')
      }
      const outputPath = path.join(workspace, 'github-output')
      const result = spawnSync(SHELL_PATH, ['-c', feed.run], {
        cwd: workspace,
        encoding: 'utf8',
        env: {
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: workspace,
          GITHUB_OUTPUT: outputPath,
          OBJECT_PREFIX: publishJob.env.OBJECT_PREFIX,
          API_OBJECT_PREFIX: apiPrefix,
          PLATFORMS: bothSites ? 'macos' : 'linux',
          SITES: bothSites ? 'xm api' : 'xm',
        },
      })
      return { status: result.status, output: result.stdout + result.stderr, outputs: readOutputs(outputPath) }
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true })
    }
  }
  const both = run({ bothSites: true })
  assert.equal(both.status, 0, both.output)
  assert.equal(both.outputs.sites, 'xm api')
  assert.equal(both.outputs.base, 'https://updatesnew.shenfengwl.fun/xingmang-manager')
  assert.equal(both.outputs.api_base, 'https://updatesnew.shenfengwl.fun/xingmang-manager-api')
  // 只发 Linux：只有星芒站。
  assert.equal(run({ bothSites: false, history: false }).outputs.sites, 'xm')
  // 出了 Windows / macOS 的包，历史站那套却没下来：停下。
  const missing = run({ bothSites: true, history: false })
  assert.notEqual(missing.status, 0)
  assert.match(missing.output, /::error::历史站缺少 latest-mac\.yml/)
  // 上传前缀跟客户端认的目录对不上：停下。
  const mismatch = run({ bothSites: true, apiPrefix: 'xingmang-manager-history' })
  assert.notEqual(mismatch.status, 0)
  assert.match(mismatch.output, /::error::更新目录.*和上传用的前缀.*对不上/)
})

test('vendor-orca-build runs in isolation without secrets and supplies dist-orca-main to all release build jobs', () => {
  const orcaBuildJob = workflow.jobs['vendor-orca-build']
  assert.ok(orcaBuildJob)
  assert.equal(orcaBuildJob.needs, 'release-tag')
  assert.equal(orcaBuildJob.environment, undefined)
  assert.equal(orcaBuildJob.permissions, undefined)
  assert.doesNotMatch(YAML.stringify(orcaBuildJob), /secrets\./)
  assert.equal(orcaBuildJob['runs-on'], 'ubuntu-24.04')
  const setupNode = orcaBuildJob.steps.find((step) => String(step.uses || '').startsWith('actions/setup-node@'))
  assert.equal(setupNode.with['node-version'], 24)
  assert.equal(setupNode.with['package-manager-cache'], false)
  const runs = orcaBuildJob.steps.map((step) => String(step.run || ''))
  assert.ok(runs.some((cmd) => cmd.includes('npx --yes pnpm@12.18.0 install --frozen-lockfile --ignore-scripts')))
  assert.ok(runs.some((cmd) => cmd.includes('node scripts/build-orca-workbench.cjs') && cmd.includes('node scripts/ensure-orca-workbench.cjs')))
  const upload = orcaBuildJob.steps.find((step) => String(step.uses || '').startsWith('actions/upload-artifact@'))
  assert.equal(upload.with.name, 'dist-orca-main')
  assert.equal(upload.with.path, 'dist-orca/main')
  assert.equal(upload.with['if-no-files-found'], 'error')

  for (const job of [windowsJob, macosJob, linuxBuildJob]) {
    assert.ok([].concat(job.needs).includes('vendor-orca-build'))
    const download = job.steps.find((step) => String(step.uses || '').startsWith('actions/download-artifact@') && step.with?.name === 'dist-orca-main')
    assert.ok(download)
    assert.equal(download.with.path, 'dist-orca/main')
  }
})
