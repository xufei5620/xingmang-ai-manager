const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')
const { readFragments } = require('./changelog-collect.cjs')

const root = path.resolve(__dirname, '..')
const siteToken = /sub2api|(?:invoice-api|api(?:-direct)?|docs-(?:sub|new))\.solov\.cc/gi
const siteWords = new RegExp(String.raw`历史账[号户]|历史站|老站|星芒账[号户]|(?<![\w.-])(?:${siteToken.source})(?![\w-]|\.[\w-])`, 'gi')
const bundledWords = new RegExp(siteWords.source + '|旧站|api-account|solov-api|xingmang-manager-api|kfcffe6f62fdaa0ccf4', 'gi')
const xm = '星芒账号'
const history = '历史账号'
const api = 'api.solov.cc'

// 按模块、声明、字段和词逐次登记。另一处引用（包括同一函数内复制一份）也必须单独核对。
// 登录、恢复等共用代码还要核对所在的分支，不能把字移到另一个站或无条件显示。
function reviewedUses() {
  const entries = []
  function allow(file, owner, ...words) {
    for (const word of words) entries.push([file, owner, word].join(' '))
  }

  // 站点表只随当前包或账号取用。
  allow('electron/realm-account.ts', 'accountRealms/api-account/solov-api/origin', api)
  allow('electron/relay-sites.ts', 'relaySites/solov-api/label', history)
  for (const field of ['providerBaseUrls/claude', 'providerBaseUrls/codex', 'providerBaseUrls/grok',
    'providerBaseUrls/gemini', 'websiteUrl', 'keysPageUrl', 'accountBaseUrl']) {
    allow('electron/relay-sites.ts', 'relaySites/solov-api/' + field, api)
  }
  allow('electron/relay-sites.ts', 'relaySites/solov-api/invoicePortalUrl', 'invoice-api.solov.cc')
  allow('electron/relay-sites.ts', 'siteEndpoints/solov-api/origin', api, 'api-direct.solov.cc')
  allow('src/renderer-v2/account-context.ts', 'siteOrigins/solov-api', api)

  // 安装、离线包、下载服务都是两套独立的地址，只登记定义，不放过其他文案里的网址。
  for (const [site, host] of [['api', 'docs-sub.solov.cc'], ['xm', 'docs-new.solov.cc']]) {
    allow('electron/app-download-page.ts', site === 'api' ? 'apiSiteAppReleaseDownloadUrl' : 'appReleaseDownloadUrl', host)
    allow('electron/claude-desktop-install-failure.ts', site === 'api' ? 'apiSiteClaudeDesktopOfflinePackagesUrl' : 'claudeDesktopOfflinePackagesUrl', host)
    allow('electron/desktop-bucket-ticket.ts', 'desktopBucketTicketServiceUrls/' + site, host)
  }

  // 协议里的后台标识、旧存储键与浏览器夹具参数。普通文案即使只有一个后台名也要报。
  const backend = 'sub2api'
  allow('electron/chat-credential-coordinator.ts', "createChatCredentialCoordinator/resolveOperation/backend if accountService.getActiveSiteId?.() === 'solov-api'", backend)
  allow('electron/native-chat/service-runtime-errors.ts', 'safeAccountError/refusal', backend)
  allow('electron/adapters/invoice-records.ts', 'orderKinds/sub2api:payment_order', backend)
  allow('electron/adapters/invoice-records.ts', 'orderKinds/sub2api:admin_balance', backend)
  allow('electron/realm-account-vault.ts', 'captureRealmCredential/kind', backend)
  allow('electron/realm-account.ts', 'accountRealms/api-account/solov-api/backend', backend)
  allow('electron/realm-account.ts', 'parseRealmSavedAccount/kind', backend)
  allow('electron/relay-sites.ts', 'relaySites/solov-api/accountBackend', backend)
  allow('electron/relay-sites.ts', 'retiredRelaySiteIds', backend)
  allow('electron/sub2api-account-client.ts', 'createSub2ApiAccountClient/tokens/saved/credential/kind', backend)
  allow('electron/sub2api-relay-backend.ts', 'parseSubscriptionSelf/all/source', backend)
  const features = 'src/renderer-v2/features/'
  allow(features + 'app/use-billing-estimate.ts', "useBillingEstimate/realm if site === 'solov-api'", backend)
  allow(features + 'chat/storage.ts', 'legacyHistoryKeys', backend)
  allow(features + 'chat/storage.ts', 'readWorkspace', backend)
  for (const owner of ['createVideo/site', 'createVideo/perCallUsd', 'bridge/listAiChatGroups/name', 'bridge/prepareAiChatGroup/models', 'Fixture']) {
    allow(features + 'chat/browser-fixture.tsx', owner, backend)
  }

  // 按当次账号、工作台租约或保管库的归属二选一，不以磁盘上有没有旧配置来判断。
  function either(file, field, condition, whenTrue, whenFalse) {
    allow(file, field + ' if ' + condition, whenTrue)
    allow(file, field + ' else ' + condition, whenFalse)
  }
  either('electron/canvas-account-summary.ts', 'buildCanvasAccountSummary/siteLabel', "input.siteId === 'solov-api'", history, xm)
  either('electron/vault-files.ts', 'vaultTarget', "identity.realmId === 'xm-account'", xm, history)
  either('electron/workbench-cli-access.ts', 'createWorkbenchCliAccess/run/account', "lease.siteId === 'xm'", xm, history)
  either('electron/workbench-codex-migration.ts', 'migrateWorkbenchCodexDeepSeekKey/account', "siteId === 'xm'", xm, history)

  // 仅 sub2api 的服务授权、画图配置失败和已停用密钥的官网说明使用这些字。
  allow('electron/bootstrap/accounts.ts', "createAccountClientFactory/createClient/withServiceAuthorization if siteId === 'solov-api'", history)
  allow('electron/xingmang-ai-skill.ts', 'syncXingmangAiSkill if historical', history, '历史站')
  for (const ui of ['classic', '1.0']) allow('electron/ui-page-names.ts', 'pageNames/' + ui + '/keys/enableOnWebsite', history)

  // 星芒登录与工具来源的现有提示。经典加速已下线，远程控制和 1.0 首页只随星芒版开放。
  allow('electron/new-api-client.ts', 'createNewApiClient/requireSession', xm)
  allow('electron/tool-path-probe.ts', 'assertToolPathOrigin', xm)
  allow('electron/account-tool-setup-plan.ts', 'describeToolSetupSkip/reason', xm)
  allow('electron/agents/agents-service.ts', "createAgentsService/snapshot/accountLabel if deps.captureAccount()?.lease.siteId === 'xm'", xm)
  allow('electron/bootstrap/ui-domains/agents.ts', "createAgentsRuntime/confirmDeepSeekSwitch/name if account.lease.siteId === 'xm'", xm)
  allow('electron/remote-control/messages.ts', 'phoneMessages/accountChanged', xm)
  allow('electron/ui-page-names.ts', 'pageNames/1.0/resetConfig', xm)
  for (const provider of ['emptyProvider', 'availableProvider']) {
    allow('electron/native-chat/service-catalog-options.ts', provider + '/billingSource/availableSources/displayName', xm)
  }
  allow('src/renderer-v2/App.tsx', 'RuntimeApp/redeemAccelerationCode', xm)
  allow('src/renderer-v2/features/acceleration/controller.ts', 'createAccelerationController/redeem', xm)

  // 主进程给这些通道记的操作名，不是登录选项。两包共用的日志在展示和导出前按包处理。
  for (const channel of [
    'get-status', 'get-legal-document', 'login', 'submit-two-factor-code', 'logout', 'get-session', 'get-balance',
    'register', 'send-verification-code', 'send-reset-code', 'reset-password', 'get-profile', 'get-usage',
    'get-dashboard', 'get-tasks', 'list-keys', 'list-groups', 'get-price-list', 'revoke-key', 'enable-key',
    'copy-key', 'reveal-key', 'list-key-models', 'configure-cli-with-key', 'change-password', 'create-key', 'update-key',
  ]) allow('electron/ipc-channel-policy.ts', 'ipcChannelPolicies/account:' + channel + '/label', xm)

  // 登录页根据包的 accountKind 或 accountSources 选一份。仅历史站走邮箱登录、官网找回；
  // 注册和两步验证仅星芒站支持。线路设置也只列当前站的那一行。
  allow('xingmang/panels/pages/login/LoginPage.tsx', "LoginPage/renderSignInBody if site === 'legacy'", history)
  const auth = 'src/renderer-v2/features/auth/'
  allow(auth + 'state.ts', 'accountSources/solov/label', xm)
  allow(auth + 'state.ts', 'accountSources/solov-api/label', history)
  allow(auth + 'state.ts', 'accountSources/solov-api/website', api)
  allow(auth + 'AuthFlow.tsx', "AuthFlow/submitLogin if siteId === 'solov-api'", history)
  allow(auth + 'AuthFlow.tsx', 'AuthFlow/primary if !source.supportsPasswordReset', history)
  allow(auth + 'AuthFlow.tsx', "AuthFlow/placeholder if siteId === 'solov-api'", history)
  allow(auth + 'AuthFlow.tsx', 'AuthFlow/title', xm)
  allow(auth + 'AuthFlow.tsx', 'AuthFlow', xm)
  allow(auth + 'AuthFlow.tsx', "AuthFlow if mode === 'recovery' && !source.supportsPasswordReset", history)
  const registry = 'src/renderer-v2/registry/'
  allow(registry + 'connection-routes.ts', 'connectionRouteSettings/solov/label', xm)
  allow(registry + 'connection-routes.ts', 'connectionRouteSettings/solov-api/label', history)

  // 经典教程按包替换第一步、插画标题及 Desktop 的例句。后两张表只用于匹配待删除或替换的原句。
  const illustration = 'src/renderer-v2/features/tutorial/TutorialIllustration.tsx'
  allow(illustration, 'illustrationDescriptions/account/title', xm)
  allow(illustration, 'historyAccountIllustrationTitle', history)
  for (const field of ['title', 'detail']) {
    allow(registry + 'tutorials.ts', 'signInTutorialStep/' + field, xm)
    allow(registry + 'tutorials.ts', 'historySignInTutorialStep/' + field, history)
  }
  for (const field of ['tutorialTopics/steps/bullets', 'linuxRemovedTutorialSentences', 'historyReplacedTutorialSentences']) {
    allow(registry + 'tutorials.ts', field, xm)
  }

  // 能力矩阵的 note 只供核对契约，主进程不编译这份源码，面板只引用类型。
  const matrix = 'xingmang/core/capability-matrix.ts'
  for (const method of [
    'billing.getBalance', 'billing.topup.quoteTopupAmount', 'billing.topup.transferAffiliateQuota',
    'billing.subscription.updateBillingPreference', 'billing.subscription.createSubscriptionPayment',
    'billing.subscription.purchaseWithBalance', 'account.submitTwoFactorCode', 'account.sendRegistrationCode',
    'account.sendPasswordResetCode', 'account.listLoginDevices', 'account.revokeLoginDevice', 'account.revokeOtherLoginDevices',
  ]) allow(matrix, 'UI_BACKEND_CAPABILITY_MATRIX/' + method + '/note', xm, history)
  allow(matrix, 'UI_BACKEND_CAPABILITY_MATRIX/billing.topup.createTopupPayment/note', history)
  allow(matrix, 'UI_BACKEND_CAPABILITY_MATRIX/account.copyResetTemporaryPassword/note', history)
  allow(matrix, 'UI_BACKEND_CAPABILITY_MATRIX/account.register/note', xm)

  // 以下为不随包发布的预览数据，特意保留另一站的账号供切换和隔离测试。
  const mocks = 'xingmang/core/mocks/'
  allow(mocks + 'account-mock.ts', 'createMockAccountService/seedDefaultAccounts/initial/displayName', '老站', '老站')
  allow(mocks + 'app-center-mock.ts', 'createMockAppCenterService/unauthErr', xm)
  const catalog = 'buildProviderCatalog/'
  allow(mocks + 'chat-mock.ts', catalog + 'xingmangAccountBillingSource/availableSources/displayName', xm)
  allow(mocks + 'chat-mock.ts', catalog + 'crossAccountNote', xm, xm)
  allow(mocks + 'chat-mock.ts', catalog + 'catalog/billingSource/availableSources/displayName', xm, xm, xm)
  allow(mocks + 'chat-mock.ts', catalog + 'catalog/unavailableReason', xm)
  allow(mocks + 'chat-mock.ts', catalog + 'catalog/nativeAppAccess/nativeDesktopUnavailableReason', xm)
  const orchestration = mocks + 'orchestration-mock.ts'
  allow(orchestration, 'formatSourceChangedNotice', xm)
  allow(orchestration, 'createMockOrchestrationService/validateBillingSourceAvailable', xm, xm)
  allow(orchestration, 'createMockOrchestrationService/unauthErr', xm)
  allow(orchestration, 'createMockOrchestrationService/service/getContinueOptions/customerMessage', xm)
  allow('xingmang/panels/fixtures/agents.ts', 'sourcesWith/label', xm)
  return entries
}

// 取声明与字段路径而非行号。站点表有共用字段名，必须再区分属于哪一站。
function ownerOf(node) {
  const parts = []
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)) {
      if (parent.name?.text) parts.unshift(parent.name.text)
    }
    if (ts.isObjectLiteralExpression(parent)) {
      const site = parent.properties.find((item) => ts.isPropertyAssignment(item) && ['id', 'siteId'].includes(item.name.text)
        && ts.isStringLiteral(item.initializer) && ['solov', 'solov-api'].includes(item.initializer.text))
      if (site) parts.unshift(site.initializer.text)
    }
    if (ts.isArrayLiteralExpression(parent) && parent.elements[0]?.text === 'solov-api') parts.unshift('solov-api')
  }
  return parts.join('/')
}

// 只记录控制这条文案的站点条件。普通业务条件变动不需要跟着改登记。
function siteGuard(node) {
  for (let child = node; child.parent; child = child.parent) {
    const parent = child.parent
    let expression
    if (ts.isIfStatement(parent) && parent.thenStatement === child) expression = parent.expression
    if (ts.isConditionalExpression(parent) && parent.condition !== child) expression = parent.condition
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.right === child) {
      expression = parent.left
    }
    if (!expression) continue
    const condition = expression.getText().replaceAll('"', "'")
    const branch = parent.whenFalse === child ? ' else ' : ' if '
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = expression.left.getText().replaceAll('"', "'")
      if (left === 'historical' || left === "siteId === 'solov-api'") return branch + left
    }
    if (/'(legacy|solov-api|xm|xm-account)'|!source\.supportsPasswordReset/.test(condition)) return branch + condition
  }
  return ''
}

function sourceUses(file, text, words = siteWords) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const hits = []
  // 行内元素可能各占一行，拼起来的英文字母会吃掉下一段域名的词界。
  // 按拼接后的位置去重，同一句里出现两次仍需登记两次。
  function matchesIn(value, parts) {
    if (!parts || parts.length < 2) return value.match(words) ?? []
    const matches = new Map()
    function scan(text, offset) {
      for (const match of text.matchAll(words)) matches.set(offset + match.index, match[0])
    }
    scan(value, 0)
    const boundaries = new Set([0])
    let offset = 0
    for (const part of parts) {
      scan(part, offset)
      offset += part.length
      boundaries.add(offset)
    }
    // 域名本身也可能跨标签。只在片段边缘允许断词，片段内仍用原规则核对前一字和后两字。
    for (const match of value.matchAll(siteToken)) {
      const start = match.index
      const end = start + match[0].length
      if (matches.has(start) || (!boundaries.has(start) && !boundaries.has(end))) continue
      const from = boundaries.has(start) ? start : start - 1
      const to = boundaries.has(end) ? end : end + 2
      if (value.slice(from, to).match(words)?.includes(match[0])) matches.set(start, match[0])
    }
    return matches.values()
  }
  function add(node, value, parts) {
    // 后台判别值的类型、比较和 case 标签不会显示。返回值、提示和 JSX 仍逐条核对。
    const parent = node.parent
    if (ts.isStringLiteral(node) && value === 'sub2api' && (ts.isLiteralTypeNode(parent)
      || ts.isCaseClause(parent) || (ts.isBinaryExpression(parent)
        && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind)))) return
    for (const match of matchesIn(value, parts)) {
      const word = match.toLowerCase()
      const owner = ownerOf(node) + siteGuard(node)
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      hits.push({ key: [file, owner, word].join(' '), line })
    }
  }
  // 拼接的常量和模板里的固定部分也算。动态插值单独递归，避免把空洞两边的字误拼起来。
  function literal(node) {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) return node.text
    if (ts.isParenthesizedExpression(node)) return literal(node.expression)
    if (isInlineJsx(node)) return jsxParts(node).join('')
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return literal(node.left) + literal(node.right)
    }
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((span) => literal(span.expression) + span.literal.text).join('')
    }
    ts.forEachChild(node, visit)
    return '\0'
  }
  // 加粗、着色等不打断一句话。属性单独查，不能把提示、未知插值或相邻标题拼到正文里。
  function isInlineJsx(node) {
    return ts.isJsxFragment(node) || (ts.isJsxElement(node)
      && /^(?:b|strong|span|em|i|u|s|mark|small|code|a|wbr)$/.test(node.openingElement.tagName.getText()))
  }
  function jsxParts(node) {
    if (ts.isJsxElement(node)) visit(node.openingElement)
    return node.children.flatMap((child) => {
      if (ts.isJsxText(child)) return child.text.replace(/^\s*\n\s*|\s*\n\s*$/g, '')
      // 只有直接作为子节点时空值和布尔值才不显示，字符串拼接里仍按原规则处理。
      if (ts.isJsxExpression(child)) {
        child = child.expression
        if (!child) return ''
        while (ts.isParenthesizedExpression(child)) child = child.expression
        if ([ts.SyntaxKind.NullKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.TrueKeyword].includes(child.kind)) return ''
      }
      if (isInlineJsx(child)) return jsxParts(child)
      if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
        visit(child)
        return ts.isJsxSelfClosingElement(child) && child.tagName.getText() === 'wbr' ? '' : '\0'
      }
      return literal(child)
    })
  }
  function visit(node) {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const parts = jsxParts(node)
      add(node, parts.join(''), parts)
    } else if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateExpression(node)
      || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      add(node, literal(node))
    } else ts.forEachChild(node, visit)
  }
  visit(source)
  return hits
}

// 技能说明、目录数据和脚本原文会直接交给客户。脚本和 JSON 还要查转义、拼接后的字面量。
function bundledUses(file, text) {
  const raw = text.match(bundledWords)
  if (raw) return raw.map((word) => file + ' ' + word)
  if (!/\.(?:[cm]?[jt]sx?|json)$/.test(file)) return []
  return sourceUses(file, text, bundledWords).map(({ key }) => key)
}

function* sourceFiles(directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = directory + '/' + entry.name
    if (entry.isDirectory()) {
      if (!['node_modules', 'test-fixtures', 'testing'].includes(entry.name)) yield* sourceFiles(file)
    } else if (file.startsWith('bundled-skills/') || file.startsWith('bundled-catalog/')) {
      if (!/\.(?:png|webp|onnx)$/i.test(entry.name)) yield file
    } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.(test|test-support|d)\.[cm]?[jt]sx?$|^browser-check\.mjs$/.test(entry.name)) {
      yield file
    }
  }
}

test('detects JSX, hints, literal joins and templates but not comments or redaction patterns', () => {
  const uses = sourceUses('sample.tsx', [
    '// 历史账号',
    'const pattern = /历史站|老站/',
    'const page = <h1 title="历史站" aria-label="老站">历史账号</h1>',
    "const link = 'https://API-' + 'DIRECT.solov.cc/v1'",
    "const label = `登录\${name || '星芒账号'}\\u5386史账号`",
  ].join('\n'))
  assert.deepEqual(uses.map(({ key }) => key), [
    'sample.tsx page 历史站', 'sample.tsx page 老站', 'sample.tsx page 历史账号',
    'sample.tsx link api-direct.solov.cc', 'sample.tsx label 星芒账号', 'sample.tsx label 历史账号',
  ])
})

test('checks fixed login text across inline markup without joining unrelated content', () => {
  const file = 'xingmang/panels/pages/login/LoginPage.tsx'
  for (const word of ['历史账号', '历史账户', 'Sub2API', 'docs-sub.solov.cc']) {
    const title = '<h1>登录<strong>' + word.slice(0, 2) + '</strong>' + word.slice(2) + '</h1>'
    const key = file + ' title ' + word.toLowerCase()
    assert.deepEqual(sourceUses(file, 'const title = ' + title).map((hit) => hit.key), [key])
  }
  const nested = 'const title = <h1>登录{<strong>历史</strong>}账号</h1>'
  assert.deepEqual(sourceUses(file, nested).map((hit) => hit.key), [file + ' title 历史账号'])
  const dynamic = '<><h1>历史{label}账号</h1><h1>历史</h1><h1>账号</h1></>'
  assert.deepEqual(sourceUses(file, 'const title = ' + dynamic), [])
})

test('matches fixed titles through empty JSX children and optional word breaks only', () => {
  const title = (content) => sourceUses('sample.tsx', 'const title = <h1>登录' + content + '</h1>').map(({ key }) => key)
  for (const gap of ['{null}', '{(false)}', '{true}', '<wbr />', '<wbr></wbr>']) {
    assert.deepEqual(title('<strong>历史</strong>' + gap + '账号'), ['sample.tsx title 历史账号'], gap)
    assert.deepEqual(title('历' + gap + '史账号'), ['sample.tsx title 历史账号'], gap)
  }
  for (const gap of ['{label}', '{0}', '<br />', '<Other />', "{' '}", "{'x' + null}"]) {
    assert.deepEqual(title('历史' + gap + '账号'), [], gap)
  }
  assert.deepEqual(title('历史<wbr title="老站" />账号'), ['sample.tsx title 老站', 'sample.tsx title 历史账号'])
})

test('checks individual title segments as well as joined text without counting a match twice', () => {
  for (const host of ['api.solov.cc', 'docs-sub.solov.cc', 'docs-new.solov.cc']) {
    const key = 'sample.tsx title ' + host
    for (const content of ['<b>星芒 AI</b><span>' + host + '</span>', '<span>' + host + '</span><b>AI</b>',
      '登录<strong>' + host + '</strong>', '<em>' + host.slice(0, 2) + '</em>' + host.slice(2)]) {
      const page = 'const title = <h1>' + content + '</h1>'
      assert.deepEqual(sourceUses('sample.tsx', page).map((hit) => hit.key), [key], content)
    }
    const twice = 'const title = <h1><span>' + host + '</span> 和 ' + host + '</h1>'
    assert.deepEqual(sourceUses('sample.tsx', twice).map((hit) => hit.key), [key, key])
  }
})

test('checks split addresses on separate login title lines once per occurrence', () => {
  const file = 'xingmang/panels/pages/login/LoginPage.tsx'
  for (const word of ['api.solov.cc', 'docs-sub.solov.cc', 'docs-new.solov.cc', 'Sub2API']) {
    const split = '<em>' + word.slice(0, 3) + '</em>' + word.slice(3)
    const title = (gap) => '<h1><b>星芒 AI</b>\n' + gap + split + '</h1>'
    const page = ['const body = <>', title('{null}'), title('<wbr />'), '</>'].join('\n')
    const key = file + ' body ' + word.toLowerCase()
    assert.deepEqual(sourceUses(file, page), [{ key, line: 2 }, { key, line: 4 }])
    const repeated = 'const body = <h1><b>AI</b>' + split + '<b>AI</b>' + split + '</h1>'
    assert.deepEqual(sourceUses(file, repeated).map((hit) => hit.key), [key, key])
  }
  for (const content of ['api.{label}solov.cc', '<em>my-api.</em>solov.cc', '<em>api.</em>solov.cc.example']) {
    assert.deepEqual(sourceUses(file, 'const body = <h1>' + content + '</h1>'), [])
  }
})

test('checks the alternate account name, backend and download host in user release notes', () => {
  for (const word of ['历史账户', 'Sub2API', 'docs-sub.solov.cc']) {
    assert.deepEqual(('请查看 ' + word).match(siteWords), [word])
  }
})

test('moving a registered login title outside its site branch invalidates the entry', () => {
  const file = 'xingmang/panels/pages/login/LoginPage.tsx'
  const sample = (guard) => sourceUses(file,
    `function LoginPage() { function renderSignInBody() { ${guard} return <h1>登录历史账号</h1> } }`)
  const registered = reviewedUses()
  assert.ok(registered.includes(sample("if (site === 'legacy')")[0].key))
  assert.ok(!registered.includes(sample('')[0].key))
  assert.ok(!registered.includes(sample("if (site === 'xingmang')")[0].key))
})

test('only the reviewed site-specific declarations use a site name or historical address', () => {
  const remaining = reviewedUses()
  const errors = []
  for (const directory of ['electron', 'xingmang', 'src/renderer-v2', 'canvas-v2/src']) {
    for (const file of sourceFiles(directory)) {
      for (const { key, line } of sourceUses(file, fs.readFileSync(path.join(root, file), 'utf8'))) {
        const index = remaining.indexOf(key)
        if (index === -1) errors.push('未登记 ' + key + '（第 ' + line + ' 行）')
        else remaining.splice(index, 1)
      }
    }
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(remaining, [], '请移除不再使用的登记')
})

test('the bundled skill and catalog scan includes scripts, instructions and data', () => {
  const files = [...sourceFiles('bundled-skills'), ...sourceFiles('bundled-catalog')]
  for (const file of ['bundled-skills/xingmang-ai/SKILL.md', 'bundled-skills/xingmang-ai/scripts/mcp-server.mjs',
    'bundled-catalog/cli-hooks/xingmang-hook.cjs', 'bundled-catalog/curated-extensions.json']) {
    assert.ok(files.includes(file), file)
  }
  for (const [file, text] of [
    ['examples.md', '旧站'], ['entries.json', '{"path":"api-account"}'],
    ['help.txt', 'xingmang-manager-api solov-api'], ['links.mjs', "const url = 'https://api-' + 'direct.solov.cc'"],
    ['help.md', 'https://work.weixin.qq.com/kfid/kfcffe6f62fdaa0ccf4'],
  ]) assert.ok(bundledUses(file, text).length, file)
})

test('the default bundled skills and catalog never mention the other site', () => {
  const hits = []
  for (const directory of ['bundled-skills', 'bundled-catalog']) {
    for (const file of sourceFiles(directory)) {
      hits.push(...bundledUses(file, fs.readFileSync(path.join(root, file), 'utf8')))
    }
  }
  assert.deepEqual(hits, [])
})

test('shared user release notes never name the other site', () => {
  const hits = readFragments(root)
    .filter(({ entries }) => entries.user.some((text) => text.match(siteWords)))
    .map(({ name }) => name)
  assert.deepEqual(hits, [])
})
