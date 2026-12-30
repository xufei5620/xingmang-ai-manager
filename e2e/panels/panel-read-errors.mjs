import assert from 'node:assert/strict'

// 用真实的页面和读数据的那一层，只有主进程是假的。每个入口第一次给客户指引，
// 第二次模拟请求中断，第三次让它恢复，检查按钮确实重读了对应的那一份。
async function mount(which) {
  const loaded = performance.getEntriesByType('resource').map(({ name }) => name)
  const { default: React } = await import(loaded.find((name) => /\/deps\/react\.js/.test(name)))
  const { default: ReactDom } = await import(loaded.find((name) => /\/deps\/react-dom_client\.js/.test(name)))
  const quiet = () => undefined
  const subscribe = () => quiet
  function reader(customerMessage, data) {
    let count = 0
    return async () => {
      count += 1
      if (count === 1) return { ok: false, error: { code: 'READ_FAILED', customerMessage, retryable: true } }
      if (count === 2) throw new Error('private-error-detail')
      return { ok: true, data }
    }
  }
  const place = document.createElement('div')
  place.id = 'read-panel'
  place.style.cssText = 'position: fixed; inset: 0; z-index: 9999; background: #fff'
  document.querySelector('.xm-app').append(place)
  const root = ReactDom.createRoot(place)
  const props = { accountScope: {}, platform: 'windows', back: { label: '首页', onBack: quiet }, showToast: quiet, navigate: quiet, openFeatures: new Set() }
  if (which === 'invite') {
    const { invitePage } = await import('/xingmang/panels/host/pages/InvitePage.tsx')
    const invites = {
      subscribe,
      getSummary: reader('账号已变化，请重新打开这一页', {
        accountName: '示例', balance: 1, code: 'ABC123', qr: null, rebatePercent: null, invitedCount: 2,
        availableReward: 1, totalReward: 2, transferAllOnly: true, records: null, joinedSinceLastVisit: false,
      }),
    }
    root.render(invitePage.render({ ...props, domains: { invites } }))
  } else if (which === 'coding') {
    const { codePage } = await import('/xingmang/panels/host/pages/CodePage.tsx')
    const project = { projectId: 'one', name: '示例', folderLabel: '示例', lastUsedAt: new Date().toISOString(), conversations: [], layout: { windowIds: [], panel: 'changes' } }
    const coding = {
      subscribe,
      getWorkspace: reader('无法加载项目，请重新打开该页面。', { projects: [project], tasks: [] }),
      listChanges: reader('不能使用该文件夹，请选择其他文件夹。', { status: 'ready', files: [], truncated: false }),
    }
    root.render(codePage.render({ ...props, chat: {}, chatState: { options: [] }, domains: { coding } }))
  } else {
    const { HostTeamwork } = await import('/xingmang/panels/host/pages/teamwork/HostTeamwork.tsx')
    const teamwork = {
      subscribe, getByConversation: reader('无法读取任务，请检查剩余空间。', null),
      listFollowUpDrafts: async () => ({ ok: true, data: [] }), saveFollowUpDraft: async () => ({ ok: true, data: null }),
    }
    root.render(React.createElement(HostTeamwork, { ...props, signedIn: true, openedId: 'one', domains: { teamwork, taskRollback: { subscribe } } }))
  }
}

export default function register({ check, open }) {
  async function retry(panel, guidance, fallback, recovered) {
    const button = panel.getByRole('button', { name: '重新读取', exact: true })
    await button.waitFor()
    assert.ok((await panel.innerText()).includes(guidance))
    await button.click()
    await panel.getByText(fallback).waitFor()
    assert.doesNotMatch(await panel.innerText(), /private-error-detail/)
    assert.equal(await panel.getByText(guidance).count(), 0)
    await button.click()
    await panel.getByText(recovered).waitFor()
    assert.equal(await panel.getByText(fallback).count(), 0)
  }

  check('panel reads: the invite page explains a refusal and recovers on retry', async (page) => {
    await open('首页')
    await page.evaluate(mount, 'invite')
    await retry(page.locator('#read-panel'), '账号已变化，请重新打开这一页', '暂时读不到邀请数据', '邀请码 ABC123')
  })

  check('panel reads: projects and changes show their own guidance and retry independently', async (page) => {
    await open('首页')
    await page.evaluate(mount, 'coding')
    const panel = page.locator('#read-panel')
    await retry(panel, '无法加载项目，请重新打开该页面。', '项目读取失败', '不能使用该文件夹，请选择其他文件夹。')
    await retry(panel.getByRole('region', { name: '改动' }), '不能使用该文件夹，请选择其他文件夹。', '改动读取失败', '暂无改动')
  })

  check('panel reads: a missing task after a retry replaces the teamwork error', async (page) => {
    await open('首页')
    await page.evaluate(mount, 'teamwork')
    await retry(page.locator('#read-panel'), '无法读取任务，请检查剩余空间。', '未能读取此任务', '没有找到此任务')
  })
}
