import assert from 'node:assert/strict'
import { openFixturePage } from '../fixture-readiness.mjs'

// 选字期间，输入法消费了字符。keyboard.press 还会补发换行或空格，
// 让浏览器直接提交表单，所以这里只发真实按键的按下和松开，不发 char。
const candidateKeys = [
  { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
]

// 在捕获阶段旁观，不阻止任何按键。保留原来的元素引用，防止重新打开的同名框蒙混过关。
function observe(field) {
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  const actions = []
  const keys = []
  for (const event of ['click', 'submit']) {
    document.addEventListener(event, () => actions.push(event), options)
  }
  field.addEventListener('keydown', (event) => {
    keys.push([event.key, event.code, event.ctrlKey, event.metaKey, event.isTrusted, event.isComposing])
  }, options)
  const state = () => ({
    focused: field === document.activeElement,
    attached: field.isConnected,
    draft: field.value ?? field.textContent,
    dialogs: [...document.querySelectorAll('[role="dialog"], [role="menu"]')].map((el) => el.ariaLabel),
    turns: document.querySelectorAll('.conversation-turn, .question-record, .canvas-turn-header').length,
    nodes: [...document.querySelectorAll('[data-node]')].map((el) => [el.dataset.node, el.classList.contains('selected')]),
    result: field.getAttribute('aria-activedescendant'),
  })
  const before = state()
  const toast = document.querySelector('.xm-toast')?.textContent
  return {
    read() {
      const now = state()
      const message = document.querySelector('.xm-toast')?.textContent
      return {
        keys: keys.splice(0),
        actions,
        changed: Object.keys(now).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(now[key])),
        notified: Boolean(message && message !== toast),
      }
    },
    stop() { controller.abort() },
  }
}

async function compose(page, field, { text = '中', extraKeys = [], append = false } = {}) {
  await field.waitFor({ state: 'visible' })
  assert.ok(await field.isEditable(), String(field))
  await field.focus()
  await field.evaluate((el, append) => {
    if (el.isContentEditable) window.getSelection().collapse(el, el.childNodes.length)
    else if (append) el.setSelectionRange(el.value.length, el.value.length)
    else el.select()
  }, append)
  const cdp = await page.context().newCDPSession(page)
  let observer
  try {
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    assert.ok(await field.evaluate((el, candidate) =>
      document.activeElement === el && (el.value ?? el.textContent).includes(candidate), text), 'missing IME candidate in ' + field)
    observer = await field.evaluateHandle(observe)
    for (const key of [...extraKeys, ...candidateKeys]) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
      if (key.code === 'Space') {
        // 移动画布只在按住空格时生效，等松开再看会漏掉。
        assert.equal(await page.locator('.canvas-board.hand').count(), 0)
      }
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
      const observed = await observer.evaluate(async (probe) => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        return probe.read()
      })
      const { changed, ...events } = observed
      const message = key.code + ' while composing in ' + field
      assert.deepEqual(events, {
        keys: [[key.key, key.code, Boolean(key.modifiers & 2), Boolean(key.modifiers & 4), true, true]],
        actions: [], notified: false,
      }, message)
      assert.deepEqual(changed, [], message)
    }
    await cdp.send('Input.insertText', { text })
  } finally {
    if (observer) {
      await observer.evaluate((probe) => probe.stop())
      await observer.dispose()
    }
    await cdp.detach()
  }
}

function button(page, name) {
  return page.getByRole('button', { name, exact: true })
}

export default function register({ check, open }) {
  // 清单按可编辑入口列出。同页同名框逐个走，不把底下的只读框和文件、滑杆、勾选控件算进来。
  function preview(name, scenario, fields, prepare, verify) {
    check('IME: ' + name, async (page) => {
      await open(scenario, '.xm-main, .login-form, [role="dialog"]')
      await prepare?.(page)
      for (const item of fields) {
        const [label, text] = Array.isArray(item) ? item : [item]
        const targets = typeof label === 'function' ? label(page) : page.getByLabel(label, { exact: true })
        await targets.first().waitFor({ state: 'visible', timeout: 5000 })
        for (const field of await targets.all()) await compose(page, field, { text })
      }
      await verify?.(page)
    })
  }
  const css = (selector) => (page) => page.locator(selector)
  const click = (name) => (page) => button(page, name).click()
  const login = (name) => css('[data-login-field="' + name + '"]')
  // compose 最后已让候选字上屏。下一次普通 Esc 仍然得交给页面。
  const escapeCloses = (selector) => async (page) => {
    const editor = page.locator(selector)
    assert.equal(await editor.count(), 1)
    await page.keyboard.press('Escape')
    await editor.waitFor({ state: 'detached' })
  }

  // 真的首页和对话接本地假宿主。选完字再按普通回车，证明刚才确实可以发送。
  check('IME: home and conversation only send on Enter after committing the candidate', async (page) => {
    await open('首页1_首页')
    await openFixturePage(page, new URL('/xingmang/panels/preview/home-host.html', page.url()).href,
      (timeout) => page.locator('.composer-model-bar .model').waitFor({ timeout }), { label: 'home host' })
    const calls = () => page.evaluate(() => window.homeHost.calls.map(([name]) => name).filter((name) => ['create', 'send'].includes(name)))
    const home = page.locator('.composer textarea')
    await home.fill('写到一半')
    await compose(page, home, { text: '的文', append: true, extraKeys: [
      { key: ',', code: 'Comma', windowsVirtualKeyCode: 188, modifiers: 2 },
    ] })
    assert.deepEqual(await calls(), [])
    await home.press('Enter')
    const reply = page.locator('.conversation-composer textarea')
    await reply.waitFor()
    await page.waitForFunction(() => window.homeHost.calls.some(([name]) => name === 'send'))
    await compose(page, reply)
    assert.deepEqual(await calls(), ['create', 'send'])
    await reply.press('Enter')
    await page.waitForFunction(() => window.homeHost.calls.filter(([name]) => name === 'send').length === 2)
    const sent = await page.evaluate(() => window.homeHost.calls.filter(([name]) => name === 'send').map(([, input]) => input.text))
    assert.deepEqual(sent, ['写到一半的文', '中'])
  })

  preview('new conversation dialog', '首页7_新建对话', [css('.xm-new-conversation textarea')])
  preview('city search', '首页9_选择城市', [[css('.background-city-search input'), '杭']])
  preview('first run pending message', '第一次打开08_安装前已发送', ['修改内容'], click('修改'))
  preview('a new group only starts after composition', '应用3_AI群聊_1新建', ['输入你的需求'], null, async (page) => {
    await page.getByLabel('输入你的需求').press('Enter')
    await page.locator('.group-chat-new').waitFor({ state: 'detached' })
  })
  preview('group follow-up', '应用3_AI群聊_6已采用', ['继续让 Codex 修改'], null, async (page) => {
    // 预览的 onFollowUp 只出提示，文字仍在，单看输入值分不出有没有误发。
    await page.getByLabel('继续让 Codex 修改').press('Enter')
    await page.locator('.xm-toast', { hasText: '这一步还没做' }).waitFor()
  })
  preview('teamwork task list', '多AI分工02_任务清单', [css('.teamwork .conversation-composer textarea')])
  preview('teamwork Bot name and memory', '多AI分工27_设为Bot带记忆',
    ['Bot 名称', css('.teamwork-memory form input')], (page) => page.locator('.teamwork-memory [aria-label="编辑"]').first().click())
  for (const [name, scenario, selector] of [
    ['another choice', 'AI提问01_单选', '.question-option input'],
    ['written answer', 'AI提问05_仅填写', '.question-field input[type=text]'],
    ['private answer', 'AI提问06_保密内容', '.question-field input[type=password]'],
    ['teamwork answer', 'AI提问16_分工中的提问', '.question-option input'],
  ]) {
    preview(name, scenario, [css(selector)], async (page) => {
      await page.locator(selector).waitFor()
      // 同 question.mjs，等题目刚出现时挡误触的半秒过去，不能让它替输入法挡住回车。
      await page.waitForTimeout(500)
    })
  }

  const board = '应用2_无限画布'
  preview('board rename', board, ['画布名称'], async (page) => {
    await page.locator('.canvas-board-name').click()
    await page.getByRole('menuitem', { name: '重命名' }).click()
  }, escapeCloses('.canvas-rename'))
  preview('board text node', board, ['文字内容'], (page) => page.locator('[data-node="text"]').dblclick(), escapeCloses('textarea.canvas-node-text'))
  check('IME: board generation shortcuts leave the board unchanged', async (page) => {
    await open(board, '.canvas-board-prompt textarea')
    const bar = page.locator('.canvas-board-prompt')
    const field = bar.locator('textarea')
    await field.fill('画一朵花')
    await button(bar, '生成').click({ trial: true })
    const extraKeys = [2, 4].map((modifiers) => ({ ...candidateKeys[0], modifiers }))
    await compose(page, field, { text: '花', extraKeys })
  })
  preview('image prompt', '应用2_生成图片', ['描述你想生成的图片'])
  preview('video prompt', '应用2_生成视频', ['描述你想生成的视频'])
  preview('mask prompt', '应用2_修改图片1_圈选', [css('.canvas-edit textarea')])
  preview('background prompt', '应用2_修改图片5_更换背景', [css('.canvas-edit textarea')])
  preview('outpainting prompt', '应用2_修改图片6_扩展画面', [css('.canvas-edit textarea')])
  preview('board library', '应用2_全部画布', ['搜索画布'])
  preview('asset library', '应用2_我的素材', ['搜索素材'])
  preview('prompt library', '应用2_提示词库', ['搜索提示词'])
  preview('creation assistant', '应用2_创作助手1_打开', [css('.canvas-assistant input')])

  preview('new Bot request', '应用7_Bot_新建1描述需求', ['描述 Bot 的任务'])
  preview('Bot name and description', '应用7_Bot_新建2配置', ['名称', '任务描述'])
  preview('Bot trial feedback', '应用7_Bot_新建3试运行', ['修改意见'])
  preview('new Bot memory', '应用7_Bot_对账1已完成', ['添加记忆'], click('添加记忆'), escapeCloses('.bots-memory-editor'))
  preview('existing Bot memory', '应用7_Bot_对账1已完成', ['编辑记忆'],
    (page) => page.locator('.bots-memories [aria-label="编辑"]').first().click(), escapeCloses('.bots-memory-editor'))
  preview('Bot topics and sites', '应用7_Bot_资讯1设置主题', ['添加网站', '添加主题'])
  preview('folder name', '应用7_Bot_整理2确认清单', ['文件夹名称'])
  preview('Bot answer', '应用7_Bot_对账2待回答', ['其他答案'])
  preview('Bot note', '应用7_Bot_提问1_以后按此处理', [css('.bots-question-note textarea')])
  preview('automation title and instructions', '自动任务_新建任务_填写中', ['任务名称', '任务内容'])

  preview('global search keeps the matching result open', '先开放5_搜索', [[css('.xm-search input'), '首页']], null, async (page) => {
    assert.equal(await page.locator('#xm-search-results [aria-selected=true]').count(), 1)
    await page.keyboard.press('Escape')
    await page.locator('.xm-search').waitFor({ state: 'detached' })
  })
  preview('settings search', '设置_通用设置', [css('.xm-settings-search input')])
  preview('session expired', '状况4_登录过期', [css('.xm-relogin input')])
  preview('history search', '历史对话', [['搜索对话', '订单']], null, async (page) => {
    const search = page.getByLabel('搜索对话')
    assert.equal(await search.inputValue(), '订单')
    await page.keyboard.press('Escape')
    assert.equal(await search.inputValue(), '')
  })
  preview('conversation rename', '历史对话', ['对话名称'], async (page) => {
    await page.locator('li.history-row', { hasText: '订单表格' }).hover()
    await button(page, '订单表格，更多').click()
    await page.getByRole('menuitem', { name: '重命名' }).click()
  })
  preview('agent search', 'AI智能体', ['搜索 AI 工具'])
  preview('personal API field', 'AI智能体_工具详情', ['API Key'],
    (page) => page.getByRole('radio', { name: /自有 API Key/ }).click())
  preview('problem search', '帮助与客服1_首页', ['搜索问题'])
  preview('support request', '帮助与客服1_首页', ['问题描述'], click('提交问题'))
  preview('log search', '运行日志', ['搜索日志'])
  preview('inspiration search', '灵感广场', ['搜索灵感'])
  preview('inspiration replacements', '灵感广场_详情', [css('.inspiration-detail input')])
  preview('plugin search', '技能插件', ['搜索技能插件'])
  preview('plugin server', '技能插件', ['名称', '服务地址'], async (page) => {
    await button(page, '自定义').click()
    await page.getByRole('menuitem', { name: '连接外部服务（MCP）' }).click()
  })

  // 登录、共用 Field、表单及设置子弹窗。限数字或自动规范化的框用合法的预编辑字符。
  preview('sign in', '登录1_登录', [login('u'), login('pwd')])
  preview('classic sign in', '登录5_历史账号', [login('u'), login('pwd')])
  preview('registration email', '登录2_注册', [login('u')])
  preview('registration code, name and password', '登录2_注册_填写信息', [[login('c6'), '3'], login('nm'), login('npw')])
  preview('invitation code', '登录2_注册_填写信息', [[login('iv'), '8']], click('填写邀请码'))
  preview('reset mail', '登录3_找回密码', [login('u')])
  preview('reset link', '登录3_粘贴重置链接', [login('lnk')])
  preview('reset password', '登录3_设置新密码', [login('npw')])
  preview('two-factor code', '登录4_两步验证', [[login('c6'), '5']])
  preview('backup code', '登录4_两步验证', [[login('bk'), '5']], click('使用备用码'))
  preview('first password after code login', '登录_验证码方式5_设置新密码', [login('npw')])
  preview('account nickname', '账号2_修改昵称', ['昵称'])
  preview('password change', '账号1_账号资料', ['当前密码', '新密码'], click('修改密码'))
  preview('account recovery link', '账号4_忘记原密码', ['邮件里的链接'])
  preview('account deletion dialog', '账号7_注销账号', ['当前密码'])
  preview('custom instructions', '设置_对话偏好_自定义指令', [css('.settings-sub textarea')])
  preview('API entry name', '设置_API Key', ['名称'], click('新建'))
  preview('recharge amount', '设置_余额充值_自定义金额', [['自定义金额', '8']])
  preview('recharge code', '充值码1_使用', [['充值码', '8']])
  preview('order search', '设置_订单发票_1订单', ['搜索订单号'])
  preview('request search', '设置_用量明细_3使用记录', ['搜索对话或请求编号'])
  preview('invoice request', '发票02_申请单', ['接收邮箱'])
  preview('invoice delivery address', '发票01_发票页', [[css('.invoice-dialog.email input'), 'demo@example.com']], click('更改'))
  preview('business invoice fields', '发票06_新增抬头',
    ['粘贴开票信息', '企业名称', ['税号', '8'], '注册地址', '注册电话', '开户银行', '银行账号'], click('地址、电话和开户行'))
  preview('personal invoice name', '发票06_新增抬头', ['姓名'], (page) => page.getByRole('radio', { name: '个人' }).click())
  preview('invitation caption', '邀请好友1_首页', ['图片上的文字'])
  preview('transfer amount', '邀请好友1_首页', [['转入金额', '3']], click('转入余额'))

  preview('mailbox setup', '应用4_邮件汇报_2获取授权码', [css('.mail-connect input[type=email]'), css('.mail-connect input[type=password]')])
  preview('mail privacy filter', '应用4_邮件汇报_8设置', ['添加关键词'])
  const reader = '应用4_邮件汇报_5查看原文与回复'
  const closeReader = escapeCloses('.mail-reader-body')
  preview('custom reply', reader, ['自定义回复要求'], null, closeReader)
  preview('editable draft', reader, ['回复草稿，可编辑'], click('接受并报价'), closeReader)
  preview('quote price', reader, ['填写价格'], click('接受并报价'), closeReader)
  preview('quote date', reader, ['填写日期'], click('接受并报价'), closeReader)
  preview('phone credentials', '应用5_手机遥控', ['App ID', 'App Secret'], async (page) => {
    await page.locator('.phone-channel').first().waitFor()
    await page.evaluate(() => window.phonePreview.change('feishu', { state: 'not-connected', boundPerson: null }))
    await button(page, '连接飞书').click()
  })
  preview('phone code', '应用5_手机遥控', [['请输入手机上显示的数字', '1']], async (page) => {
    await button(page, '连接微信').click()
    await page.getByRole('img', { name: '微信登录二维码' }).waitFor()
    await page.evaluate(() => window.phonePreview.advanceScan({ kind: 'needs-code', wrongCode: false }))
  })
  preview('desktop missing values', '电脑操控09_完成', [css('.desktop-missing input')])
  preview('coding conversation', '应用1_智能编程_左栏收起', [css('[data-window-id] textarea')])
  preview('coding task list', '应用1_任务清单', ['输入任务'])
  preview('remote device', '应用1_添加设备2_服务器', ['服务器地址', '用户名', ['端口', '7'], css('.code-server-form input[type=password]'), '名称（选填）'])
  preview('ledger example', '应用6_我的作品_记账', ['金额', '备注'])

  // 普通分工预览使用 ConversationComposer。另挂载宿主实际使用的 TeamworkComposer，
  // 以及预览数据里没有的几种表单状态。提交和关闭只计数，不连接主程序。
  for (const [name, selector, candidate] of [
    ['teamwork host', 'textarea', '草稿'],
    ['account reset code', 'input', '2'],
    ['quota', 'input', '6'],
    ['profile without a saved email', '[aria-label="接收邮箱"]', '中'],
    ['Bot memory with unsaved changes', '.bots-memory-editor input', '中'],
    ['Bot free text', 'input[type=text]', '中'],
    ['Bot private answer', 'input[type=password]', '中'],
  ]) {
    async function openExample(page) {
      // 冷启动时 React 可能在前 250 条资源记录之外。跟着页面取同一份模块，保留 Vite 的版本参数。
      const modules = {}
      function capture(request) {
        const url = request.url()
        if (/\/deps\/react\.js(?:\?|$)/.test(url)) modules.react = url
        if (/\/deps\/react-dom_client\.js(?:\?|$)/.test(url)) modules.client = url
      }
      page.on('request', capture)
      try {
        await open('首页1_首页')
      } finally {
        page.off('request', capture)
      }
      assert.ok(modules.react && modules.client, 'missing React modules for ' + name)
      await page.evaluate(async ({ example, react, client }) => {
        const { default: React } = await import(react)
        const { default: ReactDom } = await import(client)
        const { OverlayRootContext } = await import('/xingmang/panels/ui/Popover.tsx')
        const mount = document.createElement('div')
        mount.id = 'ime-example'
        const overlay = document.createElement('div')
        mount.append(overlay)
        document.body.append(mount)
        const root = ReactDom.createRoot(mount.appendChild(document.createElement('div')))
        const record = () => { window.imeActions += 1 }
        const save = async () => {
          record()
          return { ok: true }
        }
        window.imeActions = 0
        const render = (component, props) => root.render(React.createElement(OverlayRootContext.Provider,
          { value: overlay }, React.createElement(component, props)))
        if (example === 'teamwork host') {
          const { TeamworkComposer } = await import('/xingmang/panels/host/pages/teamwork/TeamworkComposer.tsx')
          render(function Composer() {
            const [text, onTextChange] = React.useState('')
            return React.createElement(TeamworkComposer, { text, prompt: '补充要求', onTextChange, onSend: record, onStop: record, canStop: true })
          })
        } else if (example === 'account reset code') {
          const { ResetCodeDialog } = await import('/xingmang/panels/pages/account/ResetCodeDialog.tsx')
          render(ResetCodeDialog, { note: '', onSubmit: save, onCancel: record, onDone: record })
        } else if (example === 'quota') {
          const { KeyQuotaDialog } = await import('/xingmang/panels/pages/settings/ApiKeyDialogs.tsx')
          render(KeyQuotaDialog, { name: '示例', current: '0', onSave: save, onClose: record })
        } else if (example === 'profile without a saved email') {
          const { InvoiceProfileDialog } = await import('/xingmang/panels/pages/settings/invoices/InvoiceDialogs.tsx')
          const { createProfileDraft } = await import('/xingmang/panels/pages/settings/invoices/profile-draft.ts')
          render(function Profile() {
            const [draft, onChange] = React.useState(() => createProfileDraft(''))
            return React.createElement(InvoiceProfileDialog, { draft, onChange, canRemove: false, saving: false, error: null,
              onSave: record, onCancel: record, onRemove: record })
          })
        } else if (example === 'Bot memory with unsaved changes') {
          // 普通预览没挂离开确认。这里挂上正式的保护，区别选字时的 Esc 和放弃草稿。
          const { BotSettingsCard } = await import('/xingmang/panels/pages/bots/BotSettingsCard.tsx')
          const { salesDoneBot } = await import('/xingmang/panels/fixtures/bots.ts')
          const { UnsavedTextProvider, useUnsavedTextGuard } = await import('/xingmang/panels/pages/shared/unsaved-text.tsx')
          window.firstMemoryId = salesDoneBot.memories[0].memoryId
          window.memorySaves = []
          const onSaveMemory = (_bot, text, memoryId) => {
            record()
            window.memorySaves.push([text, memoryId ?? null])
            return new Promise((resolve) => { window.finishMemorySave = resolve })
          }
          render(function GuardedMemory() {
            const { tracker, question } = useUnsavedTextGuard()
            const [left, setLeft] = React.useState(false)
            if (left) return '已回到首页'
            return React.createElement(UnsavedTextProvider, { tracker },
              React.createElement('button', { onClick: () => tracker.guard(() => setLeft(true)) }, '回到首页'),
              React.createElement(BotSettingsCard, { bot: salesDoneBot, joined: true, firstNews: false, actions: { onSaveMemory }, startsAtLogin: true }), question)
          })
        } else {
          const { QuestionCard } = await import('/xingmang/panels/pages/bots/QuestionCard.tsx')
          const question = { id: 'q', question: '补充内容', required: true, options: [], secretInput: example === 'Bot private answer' }
          render(QuestionCard, { request: { questions: [question] }, restored: false, onAnswer: record, onStop: record })
        }
      }, { example: name, ...modules })
      return page.locator('#ime-example ' + selector)
    }

    check('IME: ' + name, async (page) => {
      const field = await openExample(page)
      if (name === 'Bot memory with unsaved changes') {
        const add = button(page.locator('#ime-example'), '添加记忆')
        await add.press('Enter')
        await field.press('Escape')
        await field.waitFor({ state: 'detached' })
        await add.press('Enter')
        await field.fill('写了一半')
        await field.press('Escape')
        const question = page.getByRole('dialog', { name: '有没保存的内容' })
        await question.getByText('Bot 的记忆还没保存').waitFor()
        await button(question, '继续编辑').press('Enter')
        assert.equal(await field.inputValue(), '写了一半')
      }
      await compose(page, field, { text: candidate })
      assert.equal(await page.evaluate(() => window.imeActions), 0)
      if (name === 'teamwork host') {
        await field.press('Enter')
        assert.equal(await page.evaluate(() => window.imeActions), 1)
      }
    })

    if (name !== 'Bot memory with unsaved changes') continue
    for (const mode of ['new', 'existing']) {
      check(`leaving while saving the ${mode} Bot memory never promises to discard the write`, async (page) => {
        const field = await openExample(page)
        const card = page.locator('#ime-example')
        const home = button(card, '回到首页')
        const question = card.getByRole('dialog')
        await button(card, mode === 'new' ? '添加记忆' : '编辑').first().press('Enter')
        const draft = '每周五发汇总'
        await field.fill(draft)
        const save = button(card, '保存')
        await save.press('Enter')
        await home.press('Enter')
        assert.equal(await question.locator('p').textContent(), '正在保存，离开后仍可能存上。')
        assert.equal(await button(question, '不保存').count(), 0)
        await button(question, '留在这里').press('Enter')
        await page.evaluate(() => window.finishMemorySave(false))
        await card.locator('.bots-memory-editor input:read-write').waitFor()
        assert.equal(await field.inputValue(), draft)
        await home.press('Enter')
        assert.equal(await question.locator('p').textContent(), 'Bot 的记忆还没保存，现在离开就没了。')
        assert.equal(await button(question, '不保存').count(), 1)
        await button(question, '继续编辑').press('Enter')

        // 第二次保存一直没有回话也能离开。等两帧和半秒，走正式的防双击保护。
        await save.press('Enter')
        await home.press('Enter')
        const leave = button(question, '仍然离开')
        await leave.waitFor()
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 600)))))
        await leave.press('Enter')
        await card.getByText('已回到首页').waitFor()
        await page.evaluate(() => window.finishMemorySave(true))
        assert.equal(await field.count(), 0)
        assert.equal(await page.evaluate(() => window.memorySaves.length), 2)
      })

      check(`a slow save protects the ${mode} Bot memory and lets the user retry after failure`, async (page) => {
        const field = await openExample(page)
        const card = page.locator('#ime-example')
        const add = button(card, '添加记忆')
        const edit = button(card, '编辑').first()
        const save = button(card, '保存')
        const question = page.getByRole('dialog', { name: '有没保存的内容' })
        await (mode === 'new' ? add : edit).press('Enter')
        const memoryId = mode === 'new' ? null : await page.evaluate(() => window.firstMemoryId)
        const draft = '每周五发汇总'
        await field.fill(draft)
        const saves = []
        for (const success of [false, true]) {
          const text = await field.inputValue()
          saves.push([text, memoryId])
          await save.press('Enter')
          assert.equal(await save.isDisabled(), true)
          await field.press('End')
          await field.press('x')
          await field.press('Enter')
          await field.press('Escape')
          assert.equal(await field.count(), 1)
          assert.equal(await question.count(), 0)
          assert.equal(await field.inputValue(), text)
          assert.equal(await add.isDisabled(), true)
          assert.equal(await edit.isDisabled(), true)
          assert.deepEqual(await page.evaluate(() => window.memorySaves), saves)
          await page.evaluate((ok) => window.finishMemorySave(ok), success)
          if (!success) {
            await card.locator('.bots-memory-editor input:read-write').waitFor()
            assert.equal(await field.inputValue(), draft)
            await field.press('Escape')
            await button(question, '继续编辑').press('Enter')
            await compose(page, field, { text: '并标明合计', append: true })
            assert.equal(await field.inputValue(), draft + '并标明合计')
          }
        }
        await field.waitFor({ state: 'detached' })
        assert.equal(await add.isEnabled(), true)
        assert.equal(await edit.isEnabled(), true)
        assert.deepEqual(await page.evaluate(() => window.memorySaves), saves)
      })
    }
  }
}
