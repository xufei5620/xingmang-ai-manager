const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const YAML = require('yaml')

const root = path.resolve(__dirname, '..')
const workflowPath = path.join(root, '.github', 'workflows', 'package-for-testing.yml')
const source = fs.readFileSync(workflowPath, 'utf8')
const workflow = YAML.parse(source)
const windowsJob = workflow.jobs['windows-package']
const macosJob = workflow.jobs['macos-package']
const linuxChecksJob = workflow.jobs['linux-checks']
const linuxJob = workflow.jobs['linux-package']

function allSteps() {
  // Jobs that call a reusable workflow have no steps of their own.
  return Object.values(workflow.jobs).flatMap((job) => job.steps || [])
}

test('the test-package build reads no secrets at all', () => {
  // P-06 的另一半：release-build.yml 用 environment 把签名证书圈在受保护环境里，
  // 而这个工作流的正确答案是根本不碰 secret —— 任何有 write 权限的人都能拿任意
  // 分支 dispatch 它，分支上的一行改动就能把读到的东西打印出来。没有 secret，
  // 这条攻击路径就不存在，也不必依赖仓库设置里的保护规则还在。
  assert.doesNotMatch(source, /secrets\./)
  for (const job of Object.values(workflow.jobs)) assert.equal(job.environment, undefined)
  assert.equal(workflow.permissions.contents, 'read')
  assert.deepEqual(Object.keys(workflow.permissions), ['contents'])
})

test('no dispatch input or step output is ever substituted into a shell script', () => {
  // P-26：run 块里的 ${{ ... }} 是在 shell 解析之前做的文本替换，带引号的取值
  // 会闭合字符串字面量并执行后面的内容。取值一律绑进 env: 再用 $env: / $ 读回。
  for (const step of allSteps()) {
    const script = String(step.run || '')
    if (!script) continue
    assert.doesNotMatch(
      script,
      /\$\{\{/,
      `${step.name || step.uses}：把取值绑进 env: 再读，不要写进脚本正文`,
    )
  }
})

test('every third-party action is pinned to a full commit id', () => {
  // 浮动 tag 可以被仓库所有者重新指向任意提交，而这里跑的是要装到发布者机器上
  // 的安装包。
  for (const step of allSteps()) {
    if (!step.uses) continue
    assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} 必须钉到完整提交号`)
  }
})

test('the macOS package is the rehearsal build, with its output kept and the lines carried', () => {
  // quality.yml 的 macos-test 与这里跑的是同一个脚本、同一条签名路径；差别只有
  // 「产物留不留」和「带不带线路」。多出来的任何参数都意味着这份包与门禁验过的
  // 那份不是一回事，所以整条命令逐字钉住。
  const buildSteps = macosJob.steps.filter((step) => /run-macos-free-build\.cjs/.test(String(step.run || '')))
  assert.equal(buildSteps.length, 1)
  const command = String(buildSteps[0].run).trim()
  assert.equal(command, 'node scripts/run-macos-free-build.cjs --ci-temporary-signing --ci-keep-package'
    + ' --acceleration-arm64 "$ACCELERATION_ARM64" --acceleration-x64 "$ACCELERATION_X64"')
})

test('each job prepares its own acceleration bundles and hands them to the build', () => {
  // 私有加速线路是这两份包与「只能看界面」的快包之间的实质差别。资源目录必须
  // 由准备脚本现场生成：它按 bundled-acceleration/cores.json 两道 SHA256 对账，
  // 是这条链路上唯一能说明 runner 上那份内核与发布机上那份是同一份字节的东西。
  const prepared = (job) => job.steps.flatMap((step) => String(step.run || '')
    .split('\n')
    .filter((line) => line.includes('prepare-acceleration-bundle.cjs')))
  assert.deepEqual(prepared(windowsJob), [
    'node scripts/prepare-acceleration-bundle.cjs --target win32-x64 --output "$env:ACCELERATION_BUNDLE_DIR"',
  ])
  // Mac 的资源目录按架构分，混用会被打包前的校验拒掉，所以两个都要备。
  assert.deepEqual(prepared(macosJob), [
    'node scripts/prepare-acceleration-bundle.cjs --target darwin-arm64 --output "$ACCELERATION_ARM64"',
    'node scripts/prepare-acceleration-bundle.cjs --target darwin-x64 --output "$ACCELERATION_X64"',
  ])

  // 准备好却没交给打包，做出来的就是一个静悄悄不带线路的包 —— 名字、日志和
  // 产物校验都不会提一个字。
  const windowsBuild = windowsJob.steps.find((step) => /release:build/.test(String(step.run || '')))
  assert.equal(windowsBuild.env.XINGMANG_ACCELERATION_BUNDLE_DIR, '${{ runner.temp }}\\acceleration-win32-x64')
  const macosBuild = macosJob.steps.find((step) => /run-macos-free-build\.cjs/.test(String(step.run || '')))
  assert.equal(macosBuild.env.ACCELERATION_ARM64, '${{ runner.temp }}/acceleration-darwin-arm64')
  assert.equal(macosBuild.env.ACCELERATION_X64, '${{ runner.temp }}/acceleration-darwin-x64')
})

test('the staging tool gets a compiled main process before it runs', () => {
  // 准备脚本调用的是 dist-electron 里的安全读写与内核校验，不是自己抄一份。
  // 少了编译，它在下载完 40 多 MB 之后才报「请先编译主进程」。
  const commands = windowsJob.steps.map((step) => String(step.run || '').trim())
  const compileIndex = commands.indexOf('node node_modules/typescript/bin/tsc -p tsconfig.electron.json')
  const prepareIndex = commands.findIndex((command) => command.includes('prepare-acceleration-bundle.cjs'))
  assert.ok(compileIndex >= 0 && compileIndex < prepareIndex, commands.join(' / '))
  const macosCommands = macosJob.steps.map((step) => String(step.run || '').trim())
  assert.ok(
    macosCommands.indexOf('npm run compile') < macosCommands.findIndex((command) => command.includes('prepare-acceleration-bundle.cjs')),
    macosCommands.join(' / '),
  )
})

test('the Windows package goes through the same release gate as a real release', () => {
  // 出包的意义在于「装上去点一遍就能决定发不发」。走 electron-builder 的快包
  // 路径（test-build.yml）得到的是一个更新器关着、一道门禁都没跑的包，用它做
  // 验收会把问题留到发布之后。
  const buildSteps = windowsJob.steps.filter((step) => /release:build/.test(String(step.run || '')))
  assert.equal(buildSteps.length, 1)
  assert.equal(String(buildSteps[0].run).trim(), 'npm run release:build:unsigned')
})

test('the Windows test package files its crash reports as testing, not as the release (R4)', () => {
  // 它和正式发布走的是同一条 release:build:unsigned，版本号也是要发的那一版；不带这个
  // 标记，发版前测试机上的报错就先记进这一版的正式名下。macOS 那份靠一次性身份签名
  // 认出是测试包（electron-builder.config.cjs 的 testingBuildMode），不需要它。
  const buildStep = windowsJob.steps.find((step) => /release:build/.test(String(step.run || '')))
  assert.equal(buildStep.env.XINGMANG_TESTING_BUILD, '1')
})

test('the Linux test package goes through the release gate and files its crash reports as testing (R4)', () => {
  // 本地构建模式（build:linux:ci）的包既不报崩溃也不收更新，交给别人试的时候出了错
  // 什么都回不来（2026-11-18 yoyo「要报错」）。改走 publish-release 的 linux-build
  // 同一条 release:package:linux，与 Windows 那份一样只多 XINGMANG_TESTING_BUILD=1。
  const buildSteps = linuxJob.steps.filter((step) => /release:package:linux|build:linux/.test(String(step.run || '')))
  assert.equal(buildSteps.length, 1)
  assert.equal(String(buildSteps[0].run).trim(), 'npm run release:package:linux -- --arch "$PACKAGE_ARCH"')
  assert.equal(buildSteps[0].env.XINGMANG_TESTING_BUILD, '1')
  // 那条门禁会丢掉一串继承来的变量（scripts/run-linux-release-package.cjs），但不丢
  // 这个标记；工作流这一层也不能再塞进让它变成别的包的变量。
  assert.equal(linuxJob.env.XINGMANG_LOCAL_BUILD, undefined)
  assert.equal(buildSteps[0].env.XINGMANG_LOCAL_BUILD, undefined)
  // 只交 deb：更新清单是更新源上的东西，测试包这里没有发布动作。
  const upload = linuxJob.steps.find((step) => String(step.uses || '').startsWith('actions/upload-artifact@'))
  assert.equal(upload.with.path, 'release-${{ steps.metadata.outputs.version }}/*.deb')
})

test('the macOS artifact says in its own name that it cannot be shipped', () => {
  // 下载列表里只看得到名字，而 macOS 包的签名身份是一次性的：发出去既不能自动
  // 更新也无法追溯。Windows 包无签名是产品决定，名字里不必自曝。
  const uploads = allSteps().filter((step) => String(step.uses || '').startsWith('actions/upload-artifact@'))
  assert.equal(uploads.length, 4)
  const names = uploads.map((step) => step.with.name)
  assert.ok(names.includes('dist-orca-main'), names.join('、'))
  assert.ok(names.some((name) => name.includes('DO-NOT-PUBLISH')), names.join('、'))
  // Linux 包的报错记在 testing 下，不是发给客户的那份；下载列表里只看得到名字。
  assert.equal(names.filter((name) => name.startsWith('linux-')).length, 1)
  assert.ok(names.some((name) => name.startsWith('linux-') && name.includes('TESTING')), names.join('、'))
  for (const step of uploads) {
    assert.equal(step.with['if-no-files-found'], 'error', '出包作业不能以「没有产物」的形式悄悄成功')
  }
})

test('selecting one platform skips the other job instead of failing it', () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.platforms.type, 'choice')
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.platforms.options, ['both', 'windows', 'macos', 'linux'])
  assert.equal(windowsJob.if, "${{ inputs.platforms == 'both' || inputs.platforms == 'windows' }}")
  assert.equal(macosJob.if, "${{ inputs.platforms == 'both' || inputs.platforms == 'macos' }}")
  // both 仍只指发版前要验的 Windows 和 macOS；Linux 还没对客户发布，只在点名时出。
  assert.equal(linuxChecksJob.if, "${{ inputs.platforms == 'linux' }}")
  assert.deepEqual(linuxJob.needs, ['linux-checks', 'vendor-orca-build'])
  assert.equal(linuxJob.if, undefined, 'the packaging jobs inherit the selection from linux-checks')
})

test('the Linux packages are checked once, then built, installed and launched on native hardware before upload', () => {
  // 与 macOS 同样的理由：这个工作流能指向任意分支，交出去装的包要自带门禁。
  const checks = linuxChecksJob.steps.map((step) => String(step.run || '').trim())
  for (const command of ['npm run typecheck', 'npm test']) {
    assert.ok(checks.includes(command), `${command} 缺失：${checks.join(' / ')}`)
  }
  assert.ok(checks.indexOf('npx --no-install playwright install chromium') < checks.indexOf('npm test'))

  assert.deepEqual(linuxJob.strategy.matrix.include.map((entry) => [entry.arch, entry.runner]), [
    ['x64', 'ubuntu-24.04'],
    ['arm64', 'ubuntu-24.04-arm'],
  ])
  assert.equal(linuxJob['runs-on'], '${{ matrix.runner }}')
  const commands = linuxJob.steps.map((step) => String(step.run || '').trim())
  const index = (pattern) => commands.findIndex((command) => pattern.test(command))
  const order = [
    // 加固校验和 deb、更新清单校验都在 release:package:linux 里，和 publish-release 的
    // linux-build 是同一条门禁。
    index(/^npm run release:package:linux -- --arch "\$PACKAGE_ARCH"$/),
    index(/apt-get install -y --no-install-recommends xvfb "\$deb"/),
    index(/^xvfb-run -a node e2e\/linux-deb-smoke\.mjs \/usr\/bin\/xingmang-ai-manager$/),
    linuxJob.steps.findIndex((step) => String(step.uses || '').includes('upload-artifact')),
  ]
  assert.ok(order.every((entry) => entry !== -1), JSON.stringify(order))
  assert.deepEqual([...order].sort((a, b) => a - b), order, '上传之前必须先校验、真装、真开')
  for (const step of linuxJob.steps.filter((entry) => /apt-get|xvfb-run|release:package:linux/.test(String(entry.run || '')))) {
    assert.ok(step['timeout-minutes'] > 0, `${step.name || step.run} 需要自己的步骤上限`)
  }
  assert.doesNotMatch(JSON.stringify(linuxJob), /no-sandbox|disable-setuid-sandbox|ELECTRON_DISABLE_SANDBOX/)
  // Linux v1 不带加速（docs/LINUX.md），也就不该在这里准备线路资源。
  assert.equal(commands.some((command) => command.includes('prepare-acceleration-bundle')), false)
})

test('the macOS job runs the checks and the compile its build script deliberately skips', () => {
  // runCiFreeMacBuild 以 skipChecks 调用打包，靠调用方已经跑过检查**和编译**。
  // workflow_dispatch 可以指向任意分支，所以这个前提必须由本作业自己满足。
  // 漏掉 compile 的代价不是一句「没编译」：electron-builder 会一路打包到最后，
  // 报的是「app.asar 里找不到 dist-electron/platform/entry.js」，看起来像产物
  // 损坏。首次实跑就踩了这个坑，所以把顺序也钉住。
  const commands = macosJob.steps.map((step) => String(step.run || '').trim())
  for (const command of ['npm run typecheck', 'npm test', 'npm run compile']) {
    assert.ok(commands.includes(command), `${command} 缺失：${commands.join(' / ')}`)
  }
  const compileIndex = commands.indexOf('npm run compile')
  const buildIndex = commands.findIndex((command) => /run-macos-free-build\.cjs/.test(command))
  assert.ok(compileIndex >= 0 && compileIndex < buildIndex, '编译必须排在打包之前')
})

// 这条钉的是它自己的一次事故：启动冒烟是按「插在 Print artifact checksums
// 之前」加进去的，而两个作业各有一个同名步骤，于是它落进了 windows-package。
// Windows 上跑 macOS 冒烟必然失败，但那次 dispatch 只出 macOS 包，windows
// 作业被跳过，工作流照样全绿——没人会在 Mac 包的日志里找一个 Windows 步骤。
test('the macOS launch smoke runs in the macOS job, before the artifact is uploaded', () => {
  const macosStepNames = macosJob.steps.map((step) => String(step.run || ''))
  const launchIndex = macosStepNames.findIndex((command) => command.includes('e2e/macos-launch-smoke.mjs'))
  const uploadIndex = macosJob.steps.findIndex((step) => String(step.uses || '').includes('upload-artifact'))

  assert.notEqual(launchIndex, -1, 'macos-package 必须真的启动一次打包后的 .app')
  assert.notEqual(uploadIndex, -1)
  // 上传之后才跑等于把没验过的包发出去，验不过也已经发出去了。
  assert.ok(launchIndex < uploadIndex, '启动冒烟必须在上传产物之前')
  assert.ok(macosJob.steps[launchIndex]['timeout-minutes'] > 0, '启动冒烟需要自己的步骤上限')

  assert.equal(
    windowsJob.steps.some((step) => String(step.run || '').includes('macos-launch-smoke')),
    false,
    'Windows 作业跑不了 macOS 冒烟',
  )
})

// 这台 runner 是 Apple 芯片，上面那次只启动了 M 芯片版。直到 0.2.19，Intel 版发出去
// 之前一次都没被启动过（2026-10-17 查客户 Intel Mac 装不上时发现）。
test('the Intel test package is launched through Rosetta before it is uploaded', () => {
  const commands = macosJob.steps.map((step) => String(step.run || ''))
  const rosettaIndex = commands.findIndex((command) => command.includes('--install-rosetta'))
  const intelIndex = commands.findIndex((command) => /e2e\/macos-launch-smoke\.mjs .*--arch x64$/.test(command))
  const uploadIndex = macosJob.steps.findIndex((step) => String(step.uses || '').includes('upload-artifact'))

  assert.equal(macosJob['runs-on'], 'macos-15')
  assert.notEqual(intelIndex, -1, 'Intel 版也要真的启动一次')
  assert.ok(rosettaIndex >= 0 && rosettaIndex < intelIndex, 'Rosetta 要在启动 Intel 版之前装好')
  assert.ok(intelIndex < uploadIndex, 'Intel 版的启动冒烟也必须在上传产物之前')
  assert.ok(macosJob.steps[intelIndex]['timeout-minutes'] > 0)
  assert.ok(macosJob.steps[rosettaIndex]['timeout-minutes'] > 0)
})

// G13：交出去装的那两份包，要先被客户手上的旧版本用自己的自动更新升上来一次。
// 调用的必须是刚上传的那一份（artifact 名与上传那一步逐字对上），而不是让被调用的
// 工作流自己另出一份：那样测过的和交出去的就不是同一份字节了。
test('the packages handed out are the ones the upgrade smoke installs over the old versions', () => {
  const upgradeWindows = workflow.jobs['upgrade-windows']
  const upgradeMacos = workflow.jobs['upgrade-macos']
  assert.equal(upgradeWindows.uses, './.github/workflows/upgrade-smoke.yml')
  assert.equal(upgradeMacos.uses, './.github/workflows/upgrade-smoke.yml')
  assert.deepEqual(upgradeWindows.needs, ['windows-package', 'vendor-orca-build'])
  assert.deepEqual(upgradeMacos.needs, ['macos-package', 'vendor-orca-build'])
  assert.equal(upgradeWindows.secrets, undefined)
  assert.equal(upgradeMacos.secrets, undefined)
  assert.deepEqual(upgradeWindows.with, {
    platforms: 'windows',
    windows_artifact: 'windows-unsigned-${{ needs.windows-package.outputs.version }}',
    orca_artifact: 'dist-orca-main',
  })
  assert.deepEqual(upgradeMacos.with, {
    platforms: 'macos',
    macos_artifact: 'macos-CI-SIGNED-DO-NOT-PUBLISH-${{ needs.macos-package.outputs.version }}',
    orca_artifact: 'dist-orca-main',
  })
  const uploadName = (job) => job.steps.find((step) => String(step.uses || '').includes('upload-artifact')).with.name
  assert.equal(uploadName(windowsJob), 'windows-unsigned-${{ steps.metadata.outputs.version }}')
  assert.equal(uploadName(macosJob), 'macos-CI-SIGNED-DO-NOT-PUBLISH-${{ steps.metadata.outputs.version }}')
  assert.equal(windowsJob.outputs.version, '${{ steps.metadata.outputs.version }}')
  assert.equal(macosJob.outputs.version, '${{ steps.metadata.outputs.version }}')
})

test('vendor-orca-build builds declouded dist-orca/main once and hands it to all packaging legs', () => {
  const orcaBuildJob = workflow.jobs['vendor-orca-build']
  assert.ok(orcaBuildJob)
  assert.equal(orcaBuildJob['runs-on'], 'ubuntu-24.04')
  const setupNode = orcaBuildJob.steps.find((step) => String(step.uses || '').startsWith('actions/setup-node@'))
  assert.equal(setupNode.with['node-version'], 24)
  assert.equal(setupNode.with['package-manager-cache'], false)
  const runs = orcaBuildJob.steps.map((step) => String(step.run || ''))
  assert.ok(runs.some((cmd) => cmd.includes('npx --yes pnpm@12.18.0 install --frozen-lockfile --ignore-scripts')))
  assert.ok(runs.some((cmd) => cmd.includes('node scripts/build-orca-workbench.cjs') && cmd.includes('node scripts/ensure-orca-workbench.cjs')))
  for (const job of [windowsJob, macosJob, linuxJob]) {
    assert.ok([].concat(job.needs).includes('vendor-orca-build'))
    const download = job.steps.find((step) => String(step.uses || '').startsWith('actions/download-artifact@') && step.with?.name === 'dist-orca-main')
    assert.ok(download)
    assert.equal(download.with.path, 'dist-orca/main')
  }
})

test('the 1.0 test packages load their speech recognizer for real on Windows and on Mac', () => {
  // 出包核对只看得见文件和签名。真加载要在打包之后、断了正式环境的网之后做；前面安装那一遍没过也照样跑，
  // 一次就能看全。
  const testBuild = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'test-build.yml'), 'utf8'))
  for (const [name, target] of [['windows', 'release/win-unpacked'], ['macos', '"release-free-ci-$VERSION"']]) {
    const { steps } = testBuild.jobs[name]
    const index = steps.findIndex((step) => step.run === `node e2e/packaged-speech-engine-smoke.mjs ${target}`)
    assert.ok(index > steps.findIndex((step) => step.id === 'offline'), `${name} must load the packaged recognizer`)
    assert.equal(steps[index].if, "${{ !cancelled() && steps.offline.outcome == 'success' }}")
    assert.ok(steps[index]['timeout-minutes'] >= 5)
    assert.equal(steps[index]['continue-on-error'], undefined)
  }
})

test('the 1.0 test packages leave the machine that builds them only locked and only on request', () => {
  // 仓库是公开的，运行记录里的 artifact 登录过 GitHub 的人都能下。这两份包没给客户看的打算，
  // 平时只许留截图和日志；手动点又填了收件人公钥的那一次，Mac 包锁进加密映像才许放上来。
  const testBuild = YAML.parse(fs.readFileSync(path.join(root, '.github', 'workflows', 'test-build.yml'), 'utf8'))
  const uploads = Object.entries(testBuild.jobs).flatMap(([name, job]) => job.steps
    .filter((step) => String(step.uses || '').startsWith('actions/upload-artifact@'))
    .map((step) => [name, step.with.path]))
  assert.deepEqual(uploads, [
    ['vendor-orca-build', 'dist-orca/main'],
    ['windows', 'output/installed-app'],
    ['macos', 'output/installed-app'],
    ['macos', 'output/locked/*-locked.dmg'],
  ])
  const { steps } = testBuild.jobs.macos
  const onRequest = "${{ github.event_name == 'workflow_dispatch' && inputs.handover_key != '' }}"
  const lock = steps.findIndex((step) => String(step.run || '').includes('scripts/lock-test-package.cjs'))
  assert.deepEqual(steps[lock].run.trim().split('\n'), [
    'node --test scripts/lock-test-package.test.cjs',
    'node scripts/lock-test-package.cjs "release-free-ci-$VERSION" output/locked',
    'shasum -a 256 output/locked/*-locked.dmg',
  ])
  // 公钥走环境变量，不拼进命令。
  assert.deepEqual(steps[lock].env, { HANDOVER_KEY: '${{ inputs.handover_key }}' })
  assert.equal(testBuild.on.workflow_dispatch.inputs.handover_key.default, '')
  for (const step of [steps[lock], steps[lock + 1]]) {
    assert.equal(step.if, onRequest)
    assert.equal(step['continue-on-error'], undefined)
  }
  assert.equal(steps[lock + 1].with.path, 'output/locked/*-locked.dmg')
  assert.ok(steps[lock + 1].with['retention-days'] <= 3)
  for (const job of Object.values(testBuild.jobs)) {
    assert.equal(job.steps.some((step) => /actions\/cache\/save@|action-gh-release/.test(String(step.uses || ''))), false)
    assert.equal(job.steps.some((step) => /gh release (create|upload)|--publish (?!never\b)/.test(String(step.run || ''))), false)
  }
})
