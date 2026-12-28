const assert = require('node:assert/strict')
const test = require('node:test')

test('offers a separate report without changing the wording check', () => {
  const { scripts } = require('../package.json')
  assert.equal(scripts['check:button-names'], 'node scripts/check-button-names.cjs')
  assert.equal(scripts['check:wording'], 'node scripts/check-customer-wording.cjs')
})

test('reports a stale name even when the hint itself and a longer button contain it', () => {
  const { checkButtonNames } = require('./check-button-names.cjs')
  const result = checkButtonNames([
    { file: 'electron/install.ts', source: "const tip = '失败后，请点击「重新下载」。'" },
    { file: 'xingmang/panels/pages/Install.tsx', source: [
      'const page = <section>',
      '  <p>请先点「重新下载」，再点「安装」。</p>',
      '  <Button>重新下载安装包</Button><button>安装</button>',
      '</section>',
    ].join('\n') },
  ])
  assert.deepEqual(result.hits.map(({ file, line, name, text }) => [file, line, name, text]), [
    ['electron/install.ts', 1, '重新下载', '失败后，请点击「重新下载」。'],
    ['xingmang/panels/pages/Install.tsx', 2, '重新下载', '请先点「重新下载」，再点「安装」。'],
  ])
})

function check(files) {
  const { checkButtonNames } = require('./check-button-names.cjs')
  return checkButtonNames(Object.entries(files).map(([file, source]) => ({ file, source })))
}

test('uses real actions, switches, nested button text, section links and native dialog buttons', () => {
  const { checked, hits } = check({
    'electron/exit.ts': "const msg = { detail: '退出前点击「另存」', buttons: ['另存', '取消'] }",
    'xingmang/panels/Actions.tsx': [
      'const text = "进入「设置 › 通知」，勾选「完成后提醒」，点「查看」或「重试」，再按下「退出」。"',
      'const items = [{ label: "通知", actions: ["退出"] }]',
      'const page = <><Switch label="完成后提醒" /><button><span>查看</span></button>',
      '<Button>{pending ? "请稍候" : "重试"}</Button></>',
    ].join('\n'),
  })
  assert.equal(checked, 6)
  assert.deepEqual(hits, [])
})

test('distinguishes a visible button from an icon identified by its tooltip', () => {
  const { checked, hits } = check({
    'electron/open.ts': "const advice = '点击「…」（管理），再点击「管理」。'",
    'xingmang/panels/Tools.tsx': '<IconButton icon="ellipsis" title="管理" />',
  })
  assert.equal(checked, 2)
  assert.deepEqual(hits.map((hit) => [hit.name, hit.icon, hit.iconOnly]), [['管理', false, true]])
})

test('ignores non-UI literals, runtime file names, test data, OS actions and logs', () => {
  const { checked, hits } = check({
    'electron/a.ts': [
      '// 点「注释」',
      'log("请点击「日志」")',
      'const match = value.includes("请点击「比较」")',
      'const tip = "Windows 弹出授权窗口时，请点击「是」。然后回到星芒点击「查收」。"',
      'const saved = ' + '`请选择「${file}」文件`',
    ].join('\n'),
    'xingmang/panels/Actions.tsx': '<p>查收</p>',
    'xingmang/panels/fixtures/files.tsx': '<Button>查收</Button>',
    'xingmang/panels/preview/Menu.tsx': '<Button>查收</Button>',
    'xingmang/panels/mocks/menu.tsx': '<Button>查收</Button>',
    'xingmang/panels/Actions.test.tsx': '<Button>查收</Button>',
  })
  assert.equal(checked, 1)
  assert.deepEqual(hits.map(({ name, line }) => [name, line]), [['查收', 4]])
})

test('never borrows the other interface’s label for version-specific hints', () => {
  const { hits } = check({
    'electron/ui-page-names.ts': [
      'const names = {',
      '  classic: { a: "点击「经典」" },',
      '  "1.0": { a: "点击「经典」" },',
      '}',
    ].join('\n'),
    'src/renderer-v2/Home.tsx': '<Button>经典</Button>',
    'xingmang/panels/Page.tsx': '<p>打开「经典」入口</p>',
  })
  assert.deepEqual(hits.map((hit) => [hit.ui, hit.line]), [['1.0', 3], ['1.0', 1]])
})

test('does not treat a comparison, a search alias, or a piece of a longer caption as a button', () => {
  const { hits } = check({
    'electron/settings.ts': "const hint = '点「保存」后，开启「通知」开关。'",
    'xingmang/panels/Rows.tsx': [
      'const tab = { keywords: ["通知"] }',
      'const node = <Button>{kind === "通知" ? "保存" + suffix : "完成"}</Button>',
    ].join('\n'),
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['保存', '通知'])
})

test('matches the menu caption with a literal choice in a template, without matching all possible suffixes', () => {
  const { hits } = check({
    'src/renderer-v2/Filters.tsx': [
      "const selectedLabel = all ? '全部' : active.name",
      'const filter = <Button>{`装到：${selectedLabel}`}</Button>',
      'const tip = "点「装到：全部」或「装到：旧版」进行筛选。"',
    ].join('\n'),
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['装到：旧版'])
})

test('reports both a broken switch and a missing entry while keeping the rest of the sentence', () => {
  const { hits } = check({
    'xingmang/panels/Settings.tsx': "const info = '关掉「通知」，再按「完成」，也可以从「偏好」入口进入。'",
    'xingmang/panels/Nav.tsx': '<MenuRow label="完成" />',
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['通知', '偏好'])
})

test('does not globally reserve names that are also used in system prompts', () => {
  const { hits } = check({
    'electron/open.ts': 'const tip = "请点击「下载」，系统弹出授权窗口时点击「是」。"',
    'electron/install.ts': 'const question = "请在星芒中点击「是」。"',
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['下载', '是'])
})

test('keeps native button variables and named sets of action captions separate from ordinary messages', () => {
  const { hits } = check({
    'electron/dialog.ts': [
      "const copyLabel = '复制错误'",
      "const buttons = [copyLabel, '关闭']",
      "const tip = '点击「复制错误」或「关闭」，也可以点「导出」。'",
      "const record = { label: '导出' }",
    ].join('\n'),
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['导出'])
})

test('skips folder names and chapter headings but still checks adjacent internal actions', () => {
  const { hits } = check({
    'electron/diagnostics-storage-checks.ts': "const note = '作品保存在「文档」中，再点「导出」。'",
    'src/renderer-v2/Help.ts': "const note = '按「入门」一章操作，再点「旧名称」。'",
    'electron/documents-fallback.ts': "const advice = '安全软件的「文档保护」已开启。'",
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['导出', '旧名称'])
})

test('points to every distinct quoted action, even when one appears in parentheses', () => {
  const { hits } = check({
    'xingmang/panels/next.ts': "const hint = '请点「完成」（失败时点「重试」），打开「自动备份」开关。'",
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['完成', '重试', '自动备份'])
})

test('reports the location, original hint and type of mismatch without throwing', () => {
  const { formatText } = require('./check-button-names.cjs')
  const report = formatText(check({
    'xingmang/panels/Nav.tsx': '<button title="历史"><Icon /></button>',
    'electron/history.ts': "const help = '点「历史」再点「上一步」'",
  }))
  assert.match(report, /只报不拦/)
  assert.match(report, /electron\/history\.ts:1.*仅图标.*「历史」.*点「历史」再点「上一步」/)
  assert.match(report, /electron\/history\.ts:1.*未找到.*「上一步」/)
})

test('checks the app action even if the same hint walks through a system setting', () => {
  const { hits } = check({
    'electron/diagnostics-dns-check.ts': 'const help = "在「DNS 服务器分配」（Windows 10 位于「IP 设置」中）点击「编辑」，再回星芒点「检查新线路」。"',
    'xingmang/panels/Network.tsx': 'const help = "在星芒中打开「IP 设置」开关。"',
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['检查新线路', 'IP 设置'])
})

test('checks two adjacent controls separately from an archive or file name supplied at runtime', () => {
  const { hits } = check({
    'electron/import.ts': 'const hint = `选中「${folder}」文件夹，再点「导入新项目」「核对结果」。`',
  })
  assert.deepEqual(hits.map((hit) => hit.name), ['导入新项目', '核对结果'])
})
