import { describe, expect, it, vi } from 'vitest'
import { createFakeMailbox, encodeWord } from './mailbox-server.test-support'
import { buildMailMessages } from './mail-notices'
import {
  addressOf, answerNormally, codeOf, createFakeDisk, createMailBench, credential, digestAnswer, leaseA, leaseB, mailFrom, nextRequestId, unwrap, type MailBench, type MailBenchOptions,
} from './mail-service.test-support'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** 连好 QQ 邮箱，里面有 `count` 封一小时前的信。 */
async function createConnected(count = 2, options: MailBenchOptions = {}): Promise<MailBench> {
  const bench = await createMailBench(options)
  bench.servers.qq.options.mails = Array.from({ length: count }, (_value, index) => mailFrom(index + 1, new Date(bench.clock.getTime() - HOUR - index * 60_000)))
  await bench.connect()
  return bench
}

function arrive(bench: MailBench, uid: number, change: Parameters<typeof mailFrom>[2] = {}, minutesAgo = 1): void {
  bench.servers.qq.options.mails.push(mailFrom(uid, new Date(bench.clock.getTime() - minutesAgo * 60_000), change))
}

async function mailOf(bench: MailBench, subject: string) {
  const report = await bench.latest()
  const mail = report.items.find((item) => item.subject === subject)
  if (!mail) throw new Error(`no mail ${subject}`)
  return { report, mail, ref: { reportId: report.reportId, mailId: mail.mailId } }
}

async function allow(bench: MailBench, change: { filtered?: { bank?: boolean }; blockedKeywords?: string[] }): Promise<void> {
  const { settings } = unwrap(await bench.service.getState())
  unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, ...change, allowConfirmed: ['bank'] }))
}

/** 硬盘上所有的字。 */
function diskText(bench: MailBench): string {
  return [...bench.disk.files.values()].join('\n')
}

function expectUnchangedFiles(files: Map<string, string>, saved: Map<string, string>): void {
  const paths = new Set([...files.keys(), ...saved.keys()])
  expect([...paths].filter((path) => files.get(path) !== saved.get(path))).toEqual([])
}

describe('before a mailbox is connected', () => {
  it('asks nobody anything and writes nothing: at start, sign-in, another account, or the daily time', async () => {
    const bench = await createMailBench()
    function expectNothing(moment: string): void {
      expect(bench.model.listCount, moment).toBe(0)
      expect(bench.model.calls, moment).toEqual([])
      expect(Object.values(bench.servers).flatMap(({ hosts }) => hosts), moment).toEqual([])
      expect(bench.disk.files.size, moment).toBe(0)
      expect(bench.errors, moment).toEqual([])
      expect(bench.service.countRunning(), moment).toBe(0)
    }
    expectNothing('start')
    await bench.service.switchAccount(null)
    await bench.service.switchAccount({ ...leaseA, sessionRevision: 3 })
    await bench.settle()
    expectNothing('sign-in')
    await bench.service.switchAccount(leaseB)
    await bench.settle()
    expectNothing('another account')
    await bench.advance(3 * DAY)
    bench.service.wake()
    await bench.settle()
    expectNothing('daily time')
    unwrap(await bench.service.getState())
    expectNothing('page opened')
  })

  it('knows the models as soon as a mailbox is connected, and at the next start', async () => {
    const bench = await createConnected()
    const known = { aiOptions: [{ family: 'deepseek', available: true }, { family: 'claude', available: true }] }
    expect(unwrap(await bench.service.getState())).toMatchObject(known)
    expect(bench.model.listCount).toBe(1)
    await bench.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk })
    expect(reopened.model.listCount).toBe(1)
    expect(unwrap(await reopened.service.getState())).toMatchObject(known)
  })
})

describe('connecting a mailbox', () => {
  it('checks the password with the real server and never gives it back', async () => {
    const bench = await createMailBench()
    const summary = unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: ' Lin@QQ.com ', credential }))
    expect(summary).toEqual({ mailboxId: summary.mailboxId, providerId: 'qq', maskedAddress: 'l***n@qq.com', health: 'ok' })
    await bench.settle()
    const answers = JSON.stringify([summary, await bench.service.getState(), bench.events])
    expect(answers).not.toContain(credential)
    expect(answers).not.toContain('lin@qq.com')
    expect(bench.servers.qq.forbidden).toEqual([])
  })

  it('explains what is wrong with what was typed', async () => {
    const bench = await createMailBench()
    expect(codeOf(await bench.service.connectMailbox({ providerId: 'qq', address: 'lin@evil.test', credential }))).toBe('INVALID_INPUT')
    expect(codeOf(await bench.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential: 'abc' }))).toBe('CREDENTIAL_REJECTED')
    expect(bench.servers.qq.hosts).toEqual([])
    expect(codeOf(await bench.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential: 'wrongwrongwrong1' }))).toBe('CREDENTIAL_REJECTED')
    bench.servers.netease.options.greeting = '* BYE'
    expect(codeOf(await bench.service.connectMailbox({ providerId: 'netease', address: 'lin@163.com', credential }))).toBe('MAILBOX_UNREACHABLE')
    expect(unwrap(await bench.service.getState()).mailboxes).toEqual([])
    expect(bench.disk.files.size).toBe(0)
  })

  it('never contacts anybody with an address that belongs to another provider, and says which one', async () => {
    const bench = await createMailBench()
    const refused = {
      gmail: {
        'abc@163.com': '这是 163 邮箱的地址，请选择 163 邮箱', ' ABC@126.com ': '这是 126 邮箱的地址，请选择 163 邮箱', 'abc@foxmail.com': '这是 Foxmail 邮箱的地址，请选择 QQ 邮箱', 'abc@me.com': '这是 iCloud 的地址，请选择 iCloud',
        'abc@outlook.com': '暂不支持 Outlook 邮箱', 'abc@Hotmail.com': '暂不支持 Outlook 邮箱', 'abc@live.com': '暂不支持 Outlook 邮箱', 'abc@msn.com': '暂不支持 Outlook 邮箱', 'abc@vip.163.com': '暂不支持 163 VIP 邮箱',
      },
      qq: { 'abc@163.com': '这是 163 邮箱的地址，请选择 163 邮箱', 'abc@gmail.com': '这是 Gmail 的地址，请选择 Gmail', 'abc@company.example': '请输入 QQ 邮箱的地址', 'abc': '请输入完整的邮箱地址' },
      netease: { 'abc@qq.com': '这是 QQ 邮箱的地址，请选择 QQ 邮箱', 'abc@company.example': '请输入 163 邮箱的地址' },
      icloud: { 'abc@163.com': '这是 163 邮箱的地址，请选择 163 邮箱', 'abc@company.example': '请输入 iCloud 的地址' },
    } as const
    for (const providerId of ['gmail', 'qq', 'netease', 'icloud'] as const) {
      for (const [address, message] of Object.entries(refused[providerId])) {
        expect(await bench.service.connectMailbox({ providerId, address, credential }), address).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', customerMessage: message } })
      }
    }
    for (const server of Object.values(bench.servers)) expect([server.hosts, server.commands]).toEqual([[], []])
    expect(unwrap(await bench.service.getState()).mailboxes).toEqual([])
    expect(bench.disk.files.size).toBe(0)
  })

  /** 不能连的个人邮箱，和页面上的叫法。 */
  const personalMail = {
    新浪邮箱: ['sina.com', 'sina.cn', 'vip.sina.com', 'vip.sina.cn', 'sina.com.cn'], 搜狐邮箱: ['sohu.com', 'vip.sohu.com'], 阿里云邮箱: ['aliyun.com'], '139 邮箱': ['139.com'], '189 邮箱': ['189.cn'],
    沃邮箱: ['wo.cn', 'wo.com.cn'], '21CN 邮箱': ['21cn.com'], 'TOM 邮箱': ['tom.com', 'vip.tom.com'], '263 邮箱': ['263.net'], 搜狗邮箱: ['sogou.com'], 亿邮邮箱: ['eyou.com'], '188 VIP 邮箱': ['vip.188.com'],
    'Outlook 邮箱': ['live.cn', 'outlook.jp', 'hotmail.co.uk', 'hotmail.com.tw', 'live.com.my', 'msn.cn', 'Outlook.FR'],
    'Yahoo 邮箱': ['yahoo.com', 'yahoo.co.jp', 'yahoo.com.tw', 'yahoo.com.co', 'yahoo.de', 'ymail.com'],
    'AOL 邮箱': ['aol.com'], 'Proton 邮箱': ['proton.me', 'protonmail.com', 'pm.me'], 'GMX 邮箱': ['gmx.com', 'gmx.de', 'gmx.net', 'gmx.info'], 'Yandex 邮箱': ['yandex.com', 'yandex.ru', 'yandex.com.tr', 'ya.ru'], 'Mail.ru 邮箱': ['mail.ru', 'bk.ru'], 'Zoho 邮箱': ['zohomail.com', 'zoho.com'],
    'Tuta 邮箱': ['tutanota.com', 'tuta.io', 'tutamail.com'], 'HiNet 邮箱': ['hinet.net'], 'Kakao 邮箱': ['kakao.com'], 'T-Online 邮箱': ['t-online.de'], 'Orange 邮箱': ['orange.fr'], 'Comcast 邮箱': ['comcast.net'],
  }
  /** 看着像、其实是公司自己的域名。 */
  const lookalikes = ['live.company.example', 'yahoo.company.example', 'outlook.company.co.uk', 'sina.company.example', 'company-163.com', 'my-yahoo.com', 'live.io', 'live.me', 'live.tv', 'live.co', 'live.com.company.example']

  it('never takes a personal mailbox it cannot connect to Google', async () => {
    const bench = await createMailBench()
    for (const [name, domains] of Object.entries(personalMail)) {
      for (const domain of domains) {
        const result = await bench.service.connectMailbox({ providerId: 'gmail', address: `lin@${domain}`, credential })
        expect(result, domain).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', customerMessage: `暂不支持${/^[\w]/.test(name) ? ' ' : ''}${name}` } })
      }
    }
    for (const server of Object.values(bench.servers)) expect([server.hosts, server.commands]).toEqual([[], []])
    expect(unwrap(await bench.service.getState()).mailboxes).toEqual([])
    expect(bench.disk.files.size).toBe(0)
  })

  it('still connects a company address that lives at Google, also one that looks like a personal mailbox', async () => {
    for (const domain of ['company.example', ...lookalikes]) {
      const bench = await createMailBench()
      unwrap(await bench.service.connectMailbox({ providerId: 'gmail', address: `lin@${domain}`, credential }))
      expect(bench.servers.gmail.hosts, domain).toEqual(['imap.gmail.com'])
    }
  })

  it('calls the code what the page calls it when its format is wrong', async () => {
    const bench = await createMailBench()
    for (const [providerId, name] of [['qq', '授权码'], ['netease', '授权码'], ['icloud', 'App 专用密码'], ['gmail', '应用专用密码']] as const) {
      expect(await bench.service.connectMailbox({ providerId, address: addressOf[providerId], credential: 'abc' })).toMatchObject({ ok: false, error: { code: 'CREDENTIAL_REJECTED', customerMessage: `${name}格式不正确，请重新复制` } })
    }
  })

  it('connects with a code copied with spaces in it, and never repeats a refused one', async () => {
    for (const providerId of ['qq', 'netease', 'icloud', 'gmail'] as const) {
      const bench = await createMailBench()
      unwrap(await bench.service.connectMailbox({ providerId, address: addressOf[providerId], credential: ' abcd efgh\u3000ijkl\u200b mnop\r\n' }))
      const refused = await bench.service.connectMailbox({ providerId, address: addressOf[providerId], credential: 'wron gcod ewro ngco', mailboxId: unwrap(await bench.service.getState()).mailboxes[0]!.mailboxId })
      expect(codeOf(refused)).toBe('CREDENTIAL_REJECTED')
      const malformed = await bench.service.connectMailbox({ providerId, address: addressOf[providerId], credential: 'wr on\u3000g' })
      const told = [JSON.stringify([refused, malformed]), ...bench.errors.map(String)].join()
      for (const secret of [credential, 'wrongcodewrongco', 'wron gcod', 'wrong', 'wr on']) expect(told).not.toContain(secret)
    }
  })

  it.each(['qq', 'netease', 'icloud', 'gmail'] as const)('signs in to %s with the code the provider issued, however it was typed', async (providerId) => {
    const bench = await createMailBench()
    const result = await bench.service.connectMailbox({ providerId, address: addressOf[providerId], credential: 'abcd-efgh \u3000ijkl-\u200bmnop' })
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).not.toContain(credential)
  })

  it('explains the difference between browser access and a Gmail connection', async () => {
    const bench = await createMailBench()
    bench.servers.gmail.options.greeting = '* BYE'
    const result = await bench.service.connectMailbox({ providerId: 'gmail', address: addressOf.gmail, credential })
    expect(result).toMatchObject({ ok: false, error: { code: 'MAILBOX_UNREACHABLE', retryable: true, customerMessage: expect.stringContaining('只在浏览器里能上 Google 还不够，网络工具要对整台电脑生效') } })
  })

  it('says what to do next when it cannot connect', async () => {
    const bench = await createMailBench()
    async function sayFor(providerId: 'qq' | 'netease' | 'icloud' | 'gmail', change: { greeting?: string; login?: string }) {
      Object.assign(bench.servers[providerId].options, { greeting: change.greeting, answer: (command: string) => command === 'LOGIN' ? change.login : undefined })
      const result = await bench.service.connectMailbox({ providerId, address: addressOf[providerId], credential })
      return result.ok ? 'ok' : result.error.customerMessage
    }
    // QQ 不管是授权码错还是服务没开，回的都是同一句，分不出来，两样都得说。
    const unclear = 'NO Login fail. Account is abnormal, service is not open, password is incorrect, login frequency limited, or system is busy.'
    const wrongOrOff = '授权码不正确，或邮箱未开启 IMAP/SMTP 服务。请按页面步骤开启服务，再粘贴新的授权码。'
    expect(await sayFor('qq', { login: unclear })).toBe(wrongOrOff)
    expect(await sayFor('netease', { login: 'NO LOGIN Login error or password error' })).toBe(wrongOrOff)
    expect(await sayFor('icloud', { login: 'NO [AUTHENTICATIONFAILED] Authentication Failed' })).toBe('App 专用密码不正确，请重新生成并粘贴')
    expect(await sayFor('gmail', { login: 'NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)' })).toBe('应用专用密码不正确，请重新生成并粘贴')

    const off = '邮箱未开启 IMAP/SMTP 服务。请按页面步骤开启服务，再粘贴新的授权码。'
    expect(await sayFor('qq', { login: 'NO Login fail. IMAP service is not open.' })).toBe(off)
    expect(await sayFor('netease', { login: 'NO LOGIN IMAP service disabled' })).toBe(off)
    expect(await sayFor('gmail', { login: 'NO [ALERT] Your account is not enabled for IMAP use. (Failure)' })).toBe('这个 Google 账号不允许通过 IMAP 收信。工作或学校账号请联系管理员。')

    // 断网、服务器忙，跟授权码没关系。
    for (const change of [{ greeting: '* BYE' }, { login: 'NO [UNAVAILABLE] busy' }, { login: 'close' }]) expect(await sayFor('qq', change)).toBe('暂时无法连接邮箱，请检查网络后重试')
    expect(unwrap(await bench.service.getState()).mailboxes).toEqual([])
    expect(await bench.service.runNow({ clientRequestId: nextRequestId() })).toMatchObject({ ok: false, error: { customerMessage: '请先同意并开始使用' } })
    expect(await bench.service.acceptAndStart({ clientRequestId: nextRequestId(), aiFamily: 'deepseek' })).toMatchObject({ ok: false, error: { customerMessage: '请先连接邮箱' } })
  })

  it('explains an explicit inbox refusal after login without repeating the server reply', async () => {
    const bench = await createMailBench()
    const address = addressOf.netease
    async function examine(reply: string) {
      bench.servers.netease.options.answer = (command) => command === 'EXAMINE' ? reply : undefined
      return bench.service.connectMailbox({ providerId: 'netease', address, credential })
    }
    for (const reply of ['NO [ALERT] Access denied', 'NO [NOPERM] denied', 'NO EXAMINE Unsafe Login']) {
      const result = await examine(`${reply} ${address} ${credential}`)
      expect(result).toMatchObject({ ok: false, error: { code: 'MAILBOX_UNREACHABLE', retryable: true, customerMessage: '已登录邮箱，但邮箱拒绝了访问收件箱的请求。请登录网页版邮箱，检查安全设置后重试。' } })
      const told = JSON.stringify([result, bench.events, bench.errors.map(String)])
      for (const secret of [reply, address, credential]) expect(told).not.toContain(secret)
    }
    for (const reply of ['close', 'NO [UNAVAILABLE] busy', 'NO [ALERT] busy', 'BAD syntax', 'OK missing UIDVALIDITY']) {
      expect(await examine(reply)).toMatchObject({ ok: false, error: { code: 'MAILBOX_UNREACHABLE', customerMessage: '暂时无法连接邮箱，请检查网络后重试' } })
    }
    expect(unwrap(await bench.service.getState()).mailboxes).toEqual([])
    expect(bench.disk.files.size).toBe(0)
  })

  it('stops asking, like for a wrong password, a mailbox whose service was switched off later', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.servers.qq.options.answer = (command) => command === 'LOGIN' ? 'NO Login fail. IMAP service is not open.' : undefined
    await bench.runNow()
    expect(unwrap(await bench.service.getState()).mailboxes).toMatchObject([{ health: 'credential-invalid' }])
    const connections = bench.servers.qq.hosts.length
    await bench.advance(DAY)
    expect(bench.servers.qq.hosts).toHaveLength(connections)
  })

  it('keeps one mailbox per provider and reconnects only the same address', async () => {
    const bench = await createConnected()
    const [{ mailboxId } = { mailboxId: '' }] = unwrap(await bench.service.getState()).mailboxes
    expect(codeOf(await bench.service.connectMailbox({ providerId: 'qq', address: 'other@qq.com', credential }))).toBe('MAILBOX_ALREADY_CONNECTED')
    expect(codeOf(await bench.service.connectMailbox({ providerId: 'qq', address: 'other@qq.com', credential, mailboxId }))).toBe('INVALID_INPUT')
    expect(codeOf(await bench.service.connectMailbox({ providerId: 'netease', address: 'lin@163.com', credential, mailboxId }))).toBe('MAILBOX_NOT_FOUND')
    expect(unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential, mailboxId })).mailboxId).toBe(mailboxId)
  })

  it('does not connect twice when clicked twice', async () => {
    const bench = await createMailBench()
    const input = { providerId: 'qq', address: 'lin@qq.com', credential } as const
    const results = await Promise.all([bench.service.connectMailbox(input), bench.service.connectMailbox(input)])
    expect(results.map(codeOf).sort()).toEqual(['RUN_IN_PROGRESS', 'ok'])
    expect(unwrap(await bench.service.getState()).mailboxes).toHaveLength(1)
  })

  it('lists who writes most without asking the model', async () => {
    const bench = await createConnected(3)
    expect(unwrap(await bench.service.getState()).frequentSenders).toEqual([expect.objectContaining({ name: '陈越', mailCount: 3, blocked: false })])
    expect(bench.model.calls).toEqual([])
    expect(bench.servers.qq.commands.some((line) => /BODY\.PEEK\[\d|SUBJECT/.test(line))).toBe(false)
  })

  it('forgets who has not written for thirty days', async () => {
    const bench = await createMailBench()
    const tenDaysAgo = new Date(bench.clock.getTime() - 10 * DAY)
    bench.servers.qq.options.mails = Array.from({ length: 40 }, (_value, index) => mailFrom(index + 1, tenDaysAgo, { from: `旧${index % 20} <old${index % 20}@example.test>` }))
    await bench.connect()
    await bench.accept()
    const names = async () => unwrap(await bench.service.getState()).frequentSenders.map(({ name, mailCount }) => [name, mailCount])
    expect(await names()).toHaveLength(20)
    bench.clock = new Date(bench.clock.getTime() + 18 * DAY)
    arrive(bench, 50, { from: '旧0 <old0@example.test>' })
    await bench.runNow()
    expect((await names())[0]).toEqual(['旧0', 3])
    bench.clock = new Date(bench.clock.getTime() + 3 * DAY)
    arrive(bench, 51, { from: '新客户 <new@example.test>' })
    await bench.runNow()
    expect(new Map(await names() as [string, number][])).toEqual(new Map([['旧0', 1], ['新客户', 1]]))
    expect(diskText(bench)).not.toContain('old1@example.test')
  })

  it('opens only the fixed pages of a provider', async () => {
    const bench = await createMailBench()
    await bench.service.openWebmail({ providerId: 'gmail', page: 'inbox' })
    await bench.service.openWebmail({ providerId: 'icloud', page: 'credential' })
    expect(bench.opened).toEqual(['https://mail.google.com/', 'https://account.apple.com/'])
  })
})

describe('agreeing', () => {
  it('starts only with the model the customer read about', async () => {
    const bench = await createConnected()
    expect(unwrap(await bench.service.getState()).settings.aiFamily).toBe('deepseek')
    // 客户还看着“发送给 DeepSeek”，名单刚好变了。
    bench.model.options[0]!.available = false
    await bench.advance(2 * 60_000)
    void bench.service.getState()
    await bench.settle()
    bench.events.length = 0
    expect(codeOf(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))).toBe('CONFIRMATION_REQUIRED')
    await bench.settle()
    expect(bench.model.calls).toEqual([])
    expect(bench.events).toMatchObject([{ type: 'state', state: { enabled: false, settings: { aiFamily: 'claude' } } }])
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'b', aiFamily: 'claude' }))
    await bench.settle()
    expect(bench.model.calls.map(({ family }) => family)).toEqual(['claude'])
    // 同意以后就定下来了，名单再变也不换。
    bench.model.options[0]!.available = true
    await bench.advance(2 * 60_000)
    expect(unwrap(await bench.service.getState()).settings.aiFamily).toBe('claude')
  })
})

describe('a normal day', () => {
  it('collects and sends nothing before the customer agreed, whatever else happens', async () => {
    const bench = await createConnected()
    bench.servers.netease.options.mails = [mailFrom(1, bench.clock)]
    await bench.connect('netease')
    const tryEverything = async (target: MailBench) => {
      expect(codeOf(await target.service.runNow({ clientRequestId: 'a' }))).toBe('CONSENT_REQUIRED')
      expect(codeOf(await target.service.rerun({ reportId: 'report-0001', aiFamily: 'deepseek', clientRequestId: 'b' }))).not.toBe('ok')
      expect(codeOf(await target.service.draftReply({ reportId: 'report-0001', mailId: 'mail-000001', source: { instruction: '好的' } }))).not.toBe('ok')
      await allow(target, { filtered: { bank: false }, blockedKeywords: ['离婚'] })
      const { settings } = unwrap(await target.service.getState())
      unwrap(await target.service.updateSettings({ expectedRevision: settings.revision, dailyTime: '08:30' }))
      target.service.wake()
      await target.advance(3 * DAY)
    }
    await tryEverything(bench)
    await bench.service.dispose()
    // 没点同意就关了软件，下次开着也一样。
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    await tryEverything(reopened)

    for (const target of [bench, reopened]) {
      expect(target.model.calls).toEqual([])
      expect(target.notices).toEqual([])
    }
    expect(unwrap(await reopened.service.getState())).toMatchObject({ mailboxes: [{ providerId: 'qq' }, { providerId: 'netease' }], enabled: false, reports: [], runningReportId: null, nextRunAt: null })
    // 连邮箱那一步只看过发件人，用来列“往来最多的人”；标题和正文一封都没要过。
    for (const provider of ['qq', 'netease'] as const) {
      const fetched = bench.servers[provider].commands.filter((line) => line.startsWith('UID FETCH'))
      expect(fetched.filter((line) => /SUBJECT|BODYSTRUCTURE|BODY\.PEEK\[\d/.test(line))).toEqual([])
    }
  })

  it('sends subject, text and cut mark only, once, for all mails together', async () => {
    const bench = await createConnected()
    const report = await bench.accept()
    expect(report).toMatchObject({ status: 'ready', phase: null, receivedCount: 2, skippedCount: 0, failedMailboxIds: [], aiFamily: 'deepseek', rerun: { kind: 'none' }, date: '2026-12-23' })
    expect(report.items.map(({ subject, summary, bucket, needsLook }) => [subject, summary, bucket, needsLook])).toEqual([['茶杯 1', '处理 茶杯 1', 'reply', false], ['茶杯 2', '处理 茶杯 2', 'reply', false]])
    expect(bench.model.calls).toHaveLength(1)
    const [call] = bench.model.calls
    expect(call!.mails.map((mail) => Object.keys(mail))).toEqual([['mailId', 'subject', 'text', 'truncated'], ['mailId', 'subject', 'text', 'truncated']])
    // 每封都要写一条结论，信多的一天要留够写完的长度。
    expect(call!.answerTokens).toBe(8_600)
    const sent = JSON.stringify(call!.messages)
    for (const secret of ['chen@example.test', '陈越', 'lin@qq.com', credential, '2026-12-23', ...report.items.map(({ mailId }) => mailId)]) expect(sent).not.toContain(secret)
    expect(bench.servers.qq.forbidden).toEqual([])
    expect(bench.events.flatMap((event) => event.type === 'report' && event.report.phase ? [event.report.phase] : [])).toEqual(['receiving', 'filtering', 'analyzing'])
  })

  it('does not call the model when nothing is left to send', async () => {
    const empty = await createConnected(0)
    expect(await empty.accept()).toMatchObject({ status: 'ready', receivedCount: 0 })
    const bench = await createConnected(0)
    arrive(bench, 1, { subject: '您的验证码', text: '839201' })
    arrive(bench, 2, { subject: '新设备登录提醒' })
    arrive(bench, 3, { subject: '信用卡账单已出' })
    arrive(bench, 4, { subject: '交易提醒' })
    expect(await bench.accept()).toMatchObject({ status: 'ready', receivedCount: 4, items: [], filtered: { verification: 2, bank: 2, medical: 0, payroll: 0, custom: 0 } })
    expect(empty.model.calls.length + bench.model.calls.length).toBe(0)
    for (const word of ['839201', '验证码', '信用卡', '新设备', '交易提醒']) expect(diskText(bench)).not.toContain(word)
  })

  it('handles the newest 50 and says how many it left', async () => {
    const bench = await createConnected(60)
    expect(await bench.accept()).toMatchObject({ receivedCount: 50, skippedCount: 10 })
  })

  it('lets one click start one run', async () => {
    const bench = await createConnected()
    const [first, second] = await Promise.all([bench.service.acceptAndStart({ clientRequestId: 'same', aiFamily: 'deepseek' }), bench.service.acceptAndStart({ clientRequestId: 'same', aiFamily: 'deepseek' })])
    expect(unwrap(first).reportId).toBe(unwrap(second).reportId)
    expect(codeOf(await bench.service.runNow({ clientRequestId: 'other' }))).toBe('RUN_IN_PROGRESS')
    await bench.settle()
    expect(bench.model.calls).toHaveLength(1)
  })

  it('shows the whole mail as text and marks the quoted words', async () => {
    const bench = await createConnected(1)
    bench.servers.qq.options.mails[0] = { ...bench.servers.qq.options.mails[0]!, html: '<p>您好，</p><script>x</script><p>请看<a href="https://phish.test/login">链接</a>，并尽快回复。</p>', text: '' }
    bench.model.answer = ({ mails }) => digestAnswer(mails, () => ({ quote: '，并尽快回复。' }))
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    expect(unwrap(await bench.service.readMail(ref))).toEqual({
      mailId: ref.mailId, paragraphs: ['您好，', '请看链接[链接：phish.test]，并尽快回复。'], quote: { paragraph: 1, start: 19, end: 26 }, suspiciousNote: null, suspiciousQuote: null, hiddenLinkCount: 1, translation: null,
    })
  })
})

describe('retrying individual unreadable messages', () => {
  it('keeps complete messages on a broken connection and retries only the missing bodies', async () => {
    const bench = await createConnected(3)
    const box = unwrap(await bench.service.getState()).mailboxes[0]!
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command === 'UID FETCH' && parameters.startsWith('2 (UID BODY.PEEK[1]')) return 'close'
    }
    expect(await bench.accept()).toMatchObject({ receivedCount: 1, skippedCount: 2, failedMailboxIds: [box.mailboxId] })
    expect((await bench.runNow()).items.map(({ subject }) => subject)).toEqual(['茶杯 1', '茶杯 3'])
    await bench.runNow()
    expect(unwrap(await bench.service.getState()).mailboxes[0]!.health).toBe('unreachable')
    delete bench.servers.qq.options.answer
    expect(await bench.runNow()).toMatchObject({ receivedCount: 3, skippedCount: 0, failedMailboxIds: [] })
    expect(bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))).toEqual(['茶杯 1', '茶杯 3', '茶杯 2'])
  })

  it.each(['close', 'silent'])('rechecks a previously filtered message after a %s body read across restart and midnight', async (failure) => {
    const bench = await createConnected(1)
    await allow(bench, { blockedKeywords: ['茶杯'] })
    expect(await bench.accept()).toMatchObject({ filtered: { custom: 1 } })
    await allow(bench, { blockedKeywords: [] })
    let attempted = false
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command !== 'UID FETCH' || !parameters.startsWith('1 (UID BODY.PEEK[1]')) return
      attempted = true
      return failure
    }
    unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
    await bench.until(() => attempted)
    await bench.advance(60_000)
    await bench.service.dispose()
    delete bench.servers.qq.options.answer
    const next = await createMailBench({ disk: bench.disk, servers: bench.servers, now: bench.clock })
    await next.advance(DAY)
    await next.runNow()
    expect(next.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))).toEqual(['茶杯 1'])
  })

  function hideBodies(bench: MailBench, limit: number) {
    const attempts: number[] = []
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command !== 'UID FETCH' || !parameters.includes('BODY.PEEK[1]')) return
      const uid = Number(parameters.split(' ')[0])
      attempts.push(uid)
      if (uid <= limit) return 'OK done'
    }
    return attempts
  }

  it('lets the 51st message through after a restart even if the first 50 still cannot be read', async () => {
    const bench = await createConnected(51)
    const attempts = hideBodies(bench, 50)
    expect(await bench.accept()).toMatchObject({ receivedCount: 0, skippedCount: 51 })
    expect(attempts.splice(0)).toHaveLength(50)
    await bench.service.dispose()
    const next = await createMailBench({ disk: bench.disk, servers: bench.servers, now: bench.clock })
    const result = await next.runNow()
    expect(result).toMatchObject({ receivedCount: 1, skippedCount: 50, items: [{ subject: '茶杯 51' }] })
    expect(attempts).toHaveLength(50)
    expect(new Set(attempts).size).toBe(50)
    delete next.servers.qq.options.answer
    await next.advance(DAY)
    expect(await next.latest()).toMatchObject({ receivedCount: 50, skippedCount: 0 })
    await next.runNow()
    const sent = next.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))
    expect(sent.sort()).toEqual(next.servers.qq.options.mails.map(({ subject }) => subject).sort())
  })

  it('does not let the first slow body block the rest of the same header batch on every run', async () => {
    const bench = await createConnected(3)
    let stalled = 0
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command === 'UID FETCH' && parameters.startsWith('1 (UID BODY.PEEK[1]')) {
        stalled += 1
        return 'silent'
      }
    }
    unwrap(await bench.service.acceptAndStart({ clientRequestId: nextRequestId(), aiFamily: 'deepseek' }))
    await bench.until(() => stalled === 1)
    await bench.advance(60_000)
    expect(await bench.latest()).toMatchObject({ status: 'mailbox-failed', receivedCount: 0 })
    unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
    await bench.until(() => stalled === 2)
    await bench.advance(60_000)
    expect(await bench.latest()).toMatchObject({ status: 'ready', receivedCount: 2, skippedCount: 1 })
    expect(bench.model.calls[0]!.mails.map(({ subject }) => subject)).toEqual(['茶杯 2', '茶杯 3'])
  })

  it('reserves half for untried mail, including older mail, and rotates failures behind earlier retries', async () => {
    const bench = await createConnected(80)
    const attempts = hideBodies(bench, 50)
    await bench.accept()
    attempts.length = 0
    for (let uid = 81; uid <= 130; uid += 1) arrive(bench, uid)
    const second = await bench.runNow()
    expect(second).toMatchObject({ receivedCount: 25, skippedCount: 105 })
    expect(attempts).toHaveLength(50)
    expect(attempts).toContain(80)
    const retried = attempts.splice(0).filter((uid) => uid <= 50)
    expect(retried).toHaveLength(25)
    await bench.runNow()
    expect(new Set([...retried, ...attempts.filter((uid) => uid <= 50)]).size).toBe(50)
  })

  it('does not count a failed recheck twice and applies the current rules when it recovers tomorrow', async () => {
    const bench = await createConnected(2)
    await allow(bench, { blockedKeywords: ['茶杯'] })
    expect(await bench.accept()).toMatchObject({ receivedCount: 2, filtered: { custom: 2 } })
    await allow(bench, { blockedKeywords: [] })
    hideBodies(bench, 2)
    const failed = await bench.runNow()
    expect(failed).toMatchObject({ receivedCount: 0, skippedCount: 2, items: [], filtered: { custom: 0 } })
    await allow(bench, { blockedKeywords: ['茶杯 2'] })
    delete bench.servers.qq.options.answer
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ receivedCount: 2, skippedCount: 0, filtered: { custom: 1 } })
    await bench.runNow()
    expect(bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))).toEqual(['茶杯 1'])
  })

  it('preserves a prior handover through a failed recheck and never sends it again automatically', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    await allow(bench, { blockedKeywords: ['茶杯'] })
    expect(await bench.runNow()).toMatchObject({ filtered: { custom: 1 } })
    await allow(bench, { blockedKeywords: [] })
    hideBodies(bench, 1)
    expect(await bench.runNow()).toMatchObject({ receivedCount: 0, skippedCount: 1, filtered: { custom: 0 } })
    await bench.service.dispose()
    delete bench.servers.qq.options.answer
    const next = await createMailBench({ disk: bench.disk, servers: bench.servers, now: bench.clock })
    await next.advance(DAY)
    expect(await next.latest()).toMatchObject({ receivedCount: 1, skippedCount: 0, rerun: { mayHaveCharged: true } })
    await next.runNow()
    expect(next.model.calls).toHaveLength(0)
  })

  function breakHeaders(bench: MailBench, broken: readonly number[]) {
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command !== 'UID FETCH' || !parameters.includes('BODYSTRUCTURE')) return
      const uids = parameters.split(' ')[0]!.split(',').map(Number)
      const headers = uids.map((uid) => {
        if (broken.includes(uid)) return `* ${uid} FETCH (UID ${uid} BODYSTRUCTURE ("TEXT" "PLAIN"))`
        const subject = `Subject: ${encodeWord(`茶杯 ${uid}`)}\r\n\r\n`
        const text = bench.servers.qq.options.mails.find((mail) => mail.uid === uid)!.text
        const encoded = Buffer.from(text).toString('base64').replace(/(.{76})/g, '$1\r\n')
        return `* ${uid} FETCH (UID ${uid} BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "BASE64" ${encoded.length} 1) BODY[HEADER.FIELDS (FROM SUBJECT)]<0> {${subject.length}}\r\n${subject})`
      })
      return [...headers, 'OK done'].join('\r\n')
    }
  }

  it.each([
    { count: 3, broken: [2], received: 2 },
    { count: 3, broken: [1, 2, 3], received: 0 },
    { count: 51, broken: [2], received: 49 },
  ])('receives $received out of $count and catches up only the rest tomorrow', async ({ count, broken, received }) => {
    const bench = await createConnected(count)
    breakHeaders(bench, broken)
    const report = await bench.accept()
    expect(report).toMatchObject({ status: 'ready', receivedCount: received, skippedCount: count - received, failedMailboxIds: [] })
    expect(bench.model.calls.flatMap(({ mails }) => mails)).toHaveLength(received)
    delete bench.servers.qq.options.answer
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ receivedCount: count - received, skippedCount: 0 })
    const subjects = bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))
    expect(subjects.sort()).toEqual(bench.servers.qq.options.mails.map(({ subject }) => subject).sort())
  })

  it('rotates missing headers as well as missing bodies', async () => {
    const bench = await createConnected(51)
    breakHeaders(bench, Array.from({ length: 50 }, (_, index) => index + 1))
    expect(await bench.accept()).toMatchObject({ receivedCount: 0, skippedCount: 51 })
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ receivedCount: 1, skippedCount: 50, items: [{ subject: '茶杯 51' }] })
  })

  it.each(['short', 'corrupt'])('sends only the recovered full text after a %s reply, even after a status-only update', async (damage) => {
    const bench = await createConnected(3)
    const body = Buffer.from(bench.servers.qq.options.mails[1]!.text).toString('base64').replace(/(.{76})/g, '$1\r\n')
    let data = damage === 'short' ? body.slice(0, 8) : '!'.repeat(body.length)
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command !== 'UID FETCH' || !parameters.startsWith('2 (UID BODY.PEEK[1]')) return
      return `* 2 FETCH (UID 2 FLAGS ())\r\n* 2 FETCH (UID 2 BODY[1]<0> {${data.length}}\r\n${data})\r\nOK done`
    }
    expect(await bench.accept()).toMatchObject({ receivedCount: 2, skippedCount: 1 })
    expect(await bench.runNow()).toMatchObject({ receivedCount: 2, skippedCount: 1 })
    data = body
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ receivedCount: 1, skippedCount: 0 })
    await bench.runNow()
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 1', '茶杯 3'], ['茶杯 2']])
    expect(bench.model.calls[1]!.mails[0]).toMatchObject({ text: bench.servers.qq.options.mails[1]!.text, truncated: false })
  })

  it('does not send a missing body as empty or discard the other two messages', async () => {
    const bench = await createConnected(3)
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command === 'UID FETCH' && parameters.startsWith('2 (UID BODY.PEEK[1]')) return '* 2 FETCH (UID 2 BODY[1]<0> (\r\nOK done'
    }
    const report = await bench.accept()
    expect(bench.model.calls[0]!.mails.map(({ subject }) => subject)).toEqual(['茶杯 1', '茶杯 3'])
    expect(report).toMatchObject({ receivedCount: 2, skippedCount: 1, failedMailboxIds: [] })
    delete bench.servers.qq.options.answer
    await bench.advance(5 * 60_000)
    expect(await bench.runNow()).toMatchObject({ receivedCount: 3, skippedCount: 0 })
    expect(bench.model.calls[1]!.mails).toMatchObject([{ subject: '茶杯 2', text: bench.servers.qq.options.mails[1]!.text }])
    await bench.runNow()
    expect(bench.model.calls).toHaveLength(2)
  })

  it('preserves the whole scan window when delayed mail predates the previous successful run', async () => {
    const bench = await createConnected(0)
    await bench.accept()
    await bench.advance(HOUR)
    arrive(bench, 1, {}, 6 * 60)
    breakHeaders(bench, [1])
    await bench.runNow()
    delete bench.servers.qq.options.answer
    await bench.advance(DAY)
    expect((await bench.latest()).items.map(({ subject }) => subject)).toEqual(['茶杯 1'])
  })

  it('keeps uncertain dates separate across a restart and rechecks the original cut-off before downloading', async () => {
    const bench = await createConnected(0, { now: new Date('2026-12-23T09:00:00Z') })
    for (const uid of [1, 2, 3]) arrive(bench, uid, {}, 6 * 60)
    arrive(bench, 4, {}, 25 * 60)
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command !== 'UID FETCH' || !parameters.endsWith('(UID INTERNALDATE)')) return
      return [1, 2, 3, 4].map((uid) => `* ${uid} FETCH (UID ${uid} INTERNALDATE ${uid % 2 ? '"23-Dec-2026 03:00:00 +0000"' : 'NIL'})`).join('\r\n') + '\r\nOK done'
    }
    const first = await bench.accept()
    expect(first).toMatchObject({ receivedCount: 2, skippedCount: 2, undatedCount: 2 })
    expect(bench.model.calls[0]!.mails.map(({ subject }) => subject).sort()).toEqual(['茶杯 1', '茶杯 3'])
    await bench.service.dispose()
    delete bench.servers.qq.options.answer
    const next = await createMailBench({ disk: bench.disk, servers: bench.servers, now: bench.clock })
    expect(await next.latest()).toMatchObject({ skippedCount: 2, undatedCount: 2 })
    next.clock = new Date(next.clock.getTime() + DAY)
    expect(await next.runNow()).toMatchObject({ receivedCount: 1, skippedCount: 0, undatedCount: 0 })
    expect(next.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 2']])
    expect(next.servers.qq.commands.some((command) => command.includes('UID FETCH 4 (UID BODY.PEEK['))).toBe(false)
  })
})

describe('updating again', () => {
  it('sends only new mail and keeps conclusions and what the customer changed', async () => {
    const bench = await createConnected()
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'done', done: true } }))
    bench.clock = new Date(bench.clock.getTime() + 5 * HOUR)
    arrive(bench, 9)
    const report = await bench.runNow()
    expect(report.items.map(({ subject, done }) => [subject, done])).toEqual([['茶杯 9', false], ['茶杯 1', true], ['茶杯 2', false]])
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 1', '茶杯 2'], ['茶杯 9']])
    expect(unwrap(await bench.service.getState()).reports).toHaveLength(1)
    expect(codeOf(await bench.service.getReport({ reportId: ref.reportId }))).toBe('REPORT_NOT_FOUND')
    expect(report.items[1]!.mailId).toBe(ref.mailId)
  })

  it('keeps this morning in the report when updating at night', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.servers.qq.options.mails = []
    bench.clock = new Date(bench.clock.getTime() + 14 * HOUR)
    expect((await bench.runNow()).receivedCount).toBe(2)
  })

  it('does not lose a report because the mailbox could not be reached', async () => {
    const bench = await createConnected()
    const before = await bench.accept()
    bench.servers.qq.options.greeting = '* BYE'
    const after = await bench.runNow()
    expect(after).toMatchObject({ reportId: before.reportId, status: 'ready', receivedCount: 2, failedMailboxIds: [expect.any(String)] })
    expect(unwrap(await bench.service.getState()).mailboxes[0]!.health).toBe('unreachable')
    bench.servers.qq.options.greeting = '* OK'
    expect((await bench.runNow()).failedMailboxIds).toEqual([])
    expect(bench.model.calls).toHaveLength(1)
  })

  it('reads the other mailboxes when one is down', async () => {
    const bench = await createConnected()
    const netease = await bench.connect('netease')
    bench.servers.netease.options.answer = (command) => command === 'UID FETCH' ? 'close' : undefined
    bench.servers.netease.options.mails = [mailFrom(1, bench.clock)]
    expect(await bench.accept()).toMatchObject({ status: 'ready', receivedCount: 2, failedMailboxIds: [netease] })
  })

  it('retries only the missing mailbox after a partial collection survives a restart', async () => {
    const bench = await createConnected(0)
    const missing = await bench.connect('netease')
    await bench.accept()
    await bench.advance(HOUR)
    arrive(bench, 1)
    bench.servers.netease.options.mails = [mailFrom(2, bench.clock)]
    bench.servers.netease.options.greeting = '* BYE'
    await bench.advance(22 * HOUR)
    expect(await bench.latest()).toMatchObject({ receivedCount: 1, failedMailboxIds: [missing] })
    const visits = bench.servers.qq.hosts.length
    const issues = buildMailMessages(await bench.service.readNotices()).filter(({ category }) => category === 'waiting')
    await bench.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    await reopened.advance(30 * 60_000)
    expect(buildMailMessages(await reopened.service.readNotices()).filter(({ category }) => category === 'waiting')).toEqual(issues)
    reopened.servers.netease.options.greeting = '* OK'
    reopened.service.wake()
    await reopened.settle()
    expect(await reopened.latest()).toMatchObject({ status: 'ready', receivedCount: 2, failedMailboxIds: [] })
    expect(reopened.servers.qq.hosts).toHaveLength(visits)
    expect(reopened.model.calls.map(({ mails }) => mails.length)).toEqual([1])
    const attempts = reopened.servers.netease.hosts.length
    await reopened.advance(HOUR)
    expect(reopened.servers.netease.hosts).toHaveLength(attempts)
  })

  it('recovers a second inbox on the heartbeat even when the first inbox was empty', async () => {
    const bench = await createConnected(0)
    const missing = await bench.connect('netease')
    bench.servers.netease.options.mails = [mailFrom(2, bench.clock)]
    bench.servers.netease.options.greeting = '* BYE'
    expect(await bench.accept()).toMatchObject({ receivedCount: 0, failedMailboxIds: [missing] })
    bench.servers.netease.options.greeting = '* OK'
    await bench.advance(30 * 60_000)
    expect(await bench.latest()).toMatchObject({ receivedCount: 1, failedMailboxIds: [] })
    expect(bench.model.calls).toHaveLength(1)
  })

  it('does not retry a rejected analysis when a second inbox recovers', async () => {
    const bench = await createConnected(1)
    await bench.connect('netease')
    bench.servers.netease.options.mails = [mailFrom(2, bench.clock)]
    bench.servers.netease.options.greeting = '* BYE'
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    expect(await bench.accept()).toMatchObject({ status: 'insufficient-balance' })
    const notices = buildMailMessages(await bench.service.readNotices())
    const stopped = notices.find(({ key }) => key.startsWith('stopped:'))
    bench.servers.netease.options.greeting = '* OK'
    bench.service.wake()
    await bench.settle()
    expect(await bench.latest()).toMatchObject({ status: 'insufficient-balance', receivedCount: 2, failedMailboxIds: [] })
    expect(buildMailMessages(await bench.service.readNotices())).toEqual([stopped])
    expect(bench.model.calls).toHaveLength(1)
  })

  it.each([
    ['insufficient-balance', { kind: 'rejected', reason: 'insufficient-balance' }],
    ['model-busy', { kind: 'rejected', reason: 'other' }],
    ['result-unknown', { kind: 'unknown', reason: 'other' }],
  ] as const)('hands over only the original batch when a %s report is retried after more mail was caught up', async (status, answer) => {
    for (const isReopened of [false, true]) {
      let bench = await createConnected(1)
      await bench.connect('netease')
      bench.servers.netease.options.greeting = '* BYE'
      bench.model.answer = () => answer
      expect(await bench.accept()).toMatchObject({ status })
      // 补到的十几封加起来超过一次能发的字数，原来那封不能被挤掉。
      bench.servers.netease.options.mails = Array.from({ length: 14 }, (_, index) => mailFrom(20 + index, bench.clock, { text: `${'报价明细'.repeat(1_100)}${index}` }))
      bench.servers.netease.options.greeting = '* OK'
      bench.service.wake()
      await bench.settle()
      expect(await bench.latest()).toMatchObject({ status, receivedCount: 15, failedMailboxIds: [] })
      expect(bench.model.calls).toHaveLength(1)
      if (isReopened) {
        await bench.service.dispose()
        bench = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
        await bench.settle()
      }
      bench.model.answer = answerNormally
      const before = bench.model.calls.length
      unwrap(await bench.service.rerun({ reportId: (await bench.latest()).reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
      await bench.settle()
      expect(bench.model.calls.slice(before).map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 1']])
      const report = await bench.latest()
      expect(report).toMatchObject({ status: 'ready', receivedCount: 15 })
      // 补到的不说成“无需处理”，列出来请客户看原文；客户再点“立即更新”才发。
      expect(report.items.filter(({ summary }) => summary !== null).map(({ subject }) => subject)).toEqual(['茶杯 1'])
      expect(report.items.filter(({ needsLook }) => needsLook)).toHaveLength(14)
      await bench.runNow()
      expect(bench.model.calls).toHaveLength(before + 2)
      expect(bench.model.calls.at(-1)!.mails.map(({ subject }) => subject)).not.toContain('茶杯 1')
    }
  })

  it.each([
    ['insufficient-balance', { kind: 'rejected', reason: 'insufficient-balance' }],
    ['result-unknown', { kind: 'unknown', reason: 'other' }],
  ] as const)('analyses only the mailbox the customer reconnected while a %s batch waits, whichever recovers first', async (status, answer) => {
    for (const [isCaughtUpFirst, hasNewMail] of [[true, false], [false, false], [true, true], [false, true]] as const) {
      const bench = await createConnected(1)
      const rejected = await bench.connect('netease')
      await bench.connect('gmail')
      bench.servers.netease.options.credential = 'changedchangedxx'
      bench.servers.gmail.options.greeting = '* BYE'
      bench.model.answer = () => answer
      expect(await bench.accept()).toMatchObject({ status })
      bench.model.answer = answerNormally
      bench.servers.gmail.options.greeting = '* OK'
      bench.servers.gmail.options.mails = [mailFrom(30, bench.clock)]
      if (hasNewMail) bench.servers.netease.options.mails = [mailFrom(40, bench.clock)]
      if (isCaughtUpFirst) {
        bench.service.wake()
        await bench.settle()
        expect(bench.model.calls).toHaveLength(1)
      }
      unwrap(await bench.service.connectMailbox({ providerId: 'netease', address: addressOf.netease, credential: 'changedchangedxx', mailboxId: rejected }))
      await bench.settle()
      bench.service.wake()
      await bench.advance(30 * 60_000)
      expect(bench.model.calls.slice(1).map(({ mails }) => mails.map(({ subject }) => subject))).toEqual(hasNewMail ? [['茶杯 40']] : [])
      const report = await bench.latest()
      expect(report).toMatchObject({ status, receivedCount: hasNewMail ? 3 : 2, failedMailboxIds: [] })
      unwrap(await bench.service.rerun({ reportId: report.reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
      await bench.settle()
      expect(bench.model.calls.at(-1)!.mails.map(({ subject }) => subject)).toEqual(['茶杯 1'])
    }
  })

  it('keeps a partial retry after a successful connection check and leaves a disabled third inbox alone', async () => {
    const bench = await createConnected(0)
    const missing = await bench.connect('netease')
    const disabled = await bench.connect('gmail')
    bench.servers.gmail.options.answer = (command) => command === 'LOGIN' ? 'NO IMAP service disabled' : undefined
    bench.servers.netease.options.mails = [mailFrom(2, bench.clock)]
    bench.servers.netease.options.greeting = '* BYE'
    expect((await bench.accept()).failedMailboxIds).toEqual([missing, disabled])
    const visits = bench.servers.gmail.hosts.length
    bench.servers.netease.options.greeting = '* OK'
    unwrap(await bench.service.connectMailbox({ providerId: 'netease', address: addressOf.netease, credential, mailboxId: missing }))
    await bench.advance(30 * 60_000)
    expect(await bench.latest()).toMatchObject({ receivedCount: 1, failedMailboxIds: [disabled] })
    expect(bench.servers.gmail.hosts).toHaveLength(visits)
    expect(bench.model.calls).toHaveLength(1)
  })

  it('collects the inbox that was still owed together with the one the customer reconnects', async () => {
    const bench = await createConnected(0)
    const missing = await bench.connect('netease')
    await bench.connect('gmail')
    await bench.accept()
    const { mailboxId } = unwrap(await bench.service.getState()).mailboxes[0]
    bench.servers.qq.options.credential = 'changedchangedxx'
    bench.servers.netease.options.greeting = '* BYE'
    await bench.advance(DAY)
    expect((await bench.latest()).failedMailboxIds).toEqual([mailboxId, missing])
    const visits = bench.servers.gmail.hosts.length
    bench.servers.netease.options.greeting = '* OK'
    bench.servers.netease.options.mails = [mailFrom(2, bench.clock)]
    arrive(bench, 3)
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId }))
    await bench.settle()
    expect(await bench.latest()).toMatchObject({ status: 'ready', receivedCount: 2, failedMailboxIds: [] })
    expect(bench.servers.gmail.hosts).toHaveLength(visits)
    expect(bench.model.calls).toHaveLength(1)
    expect(diskText(bench)).not.toContain('owedMailboxIds')
  })

  it('drops the retry when a missing inbox is disconnected and added as a new connection', async () => {
    const bench = await createConnected(0)
    const missing = await bench.connect('netease')
    bench.servers.netease.options.greeting = '* BYE'
    await bench.accept()
    unwrap(await bench.service.disconnectMailbox({ mailboxId: missing }))
    bench.servers.netease.options.greeting = '* OK'
    await bench.connect('netease')
    const visits = bench.servers.netease.hosts.length
    bench.servers.netease.options.mails = [mailFrom(2, bench.clock)]
    await bench.advance(HOUR)
    expect(bench.servers.netease.hosts).toHaveLength(visits)
    expect(bench.model.calls).toHaveLength(0)
    expect(diskText(bench)).not.toContain('owedMailboxIds')
  })

  it('shows a disabled inbox service separately from a rejected credential across restarts', async () => {
    const bench = await createConnected()
    bench.servers.qq.options.answer = (command) => command === 'LOGIN' ? 'NO IMAP service disabled' : undefined
    await bench.accept()
    await bench.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    await reopened.advance(DAY)
    const [issue] = buildMailMessages(await reopened.service.readNotices())
    expect(issue?.detail).toContain('开启')
    expect(issue?.detail).not.toContain('已失效')
  })

  it('reports an unreadable store without claiming a new empty account and clears the warning on recovery', async () => {
    const bench = await createConnected()
    await bench.accept()
    await bench.service.dispose()
    const files = new Map(bench.disk.files)
    bench.disk.isBroken = true
    const reopened = await createMailBench({ disk: bench.disk })
    const warning = [{ key: 'records-unavailable', category: 'waiting', at: null }]
    expect(buildMailMessages(await reopened.service.readNotices())).toMatchObject(warning)
    await reopened.advance(5 * 60_000)
    expect(buildMailMessages(await reopened.service.readNotices())).toMatchObject(warning)
    expect(bench.disk.files).toEqual(files)
    expect((await reopened.service.getState()).ok).toBe(false)
    bench.disk.isBroken = false
    await reopened.advance(5 * 60_000)
    expect(buildMailMessages(await reopened.service.readNotices())).toMatchObject([{ category: 'task', mailPendingReplyCount: 2 }])
    expect(reopened.model.calls).toHaveLength(0)
  })

  it.each([0, 12])('reads what came while one mailbox was down, once it is back after %i extra hours', async (extraHours) => {
    const bench = await createConnected()
    await bench.connect('netease')
    await bench.accept()
    await bench.advance(3 * HOUR)
    bench.servers.netease.options.mails = [mailFrom(1, bench.clock, { subject: '断线时的信' })]
    bench.servers.netease.options.greeting = '* BYE'
    // 连着两天都没连上，QQ 那边照常。
    await bench.advance(2 * DAY)
    expect(await bench.latest()).toMatchObject({ date: '2026-12-25', status: 'ready', failedMailboxIds: [expect.any(String)] })
    // 中午就恢复的，当天看得到。过了午夜才恢复的，还是归到次日那一份。
    await bench.advance(extraHours * HOUR)
    bench.servers.netease.options.greeting = '* OK'
    await bench.advance(30 * 60_000)
    const caughtUp = await bench.latest()
    expect(caughtUp.date).toBe(extraHours ? '2026-12-26' : '2026-12-25')
    expect(caughtUp.items.map(({ subject }) => subject)).toEqual(['断线时的信'])
    await bench.advance(DAY - extraHours * HOUR - 30 * 60_000)
    const report = await bench.latest()
    expect(report).toMatchObject({ date: '2026-12-26', failedMailboxIds: [] })
    // QQ 那两封早就在第一天的汇报里了，不再列一遍。
    expect(report.items.map(({ subject }) => subject)).toEqual(extraHours ? ['断线时的信'] : [])
    expect(bench.model.calls).toHaveLength(2)
    await bench.advance(DAY)
    expect((await bench.latest()).items).toEqual([])
  })

  it('goes on with what was left over after days without a connection, until it has read everything', async () => {
    const bench = await createConnected()
    await bench.accept()
    await bench.advance(3 * HOUR)
    for (let uid = 11; uid <= 70; uid += 1) arrive(bench, uid)
    bench.servers.qq.options.greeting = '* BYE'
    await bench.advance(2 * DAY)
    bench.servers.qq.options.greeting = '* OK'
    expect(await bench.runNow()).toMatchObject({ receivedCount: 50, skippedCount: 10 })
    expect(await bench.runNow()).toMatchObject({ receivedCount: 60, skippedCount: 0 })
    // 收完了就回到只看最近一天的，前几天的不再列。
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ date: '2026-12-26', receivedCount: 0, skippedCount: 0 })
    const asked = bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))
    expect(asked).toHaveLength(62)
    expect(new Set(asked).size).toBe(62)
  })

  it('puts what was left over into the reports of the next days, each mail in one of them only', async () => {
    // 断了一天多，和没断过、只是有一天信特别多，都一样。断开的那次一连上就先补了 24 日的 50 封。
    for (const { count, isDown, expected } of [
      { count: 120, isDown: true, expected: [['2026-12-25', 50, 20], ['2026-12-26', 20, 0], ['2026-12-27', 0, 0]] },
      { count: 60, isDown: false, expected: [['2026-12-24', 50, 10], ['2026-12-25', 10, 0], ['2026-12-26', 0, 0]] },
    ]) {
      const bench = await createConnected()
      await bench.accept()
      await bench.advance(3 * HOUR)
      for (let uid = 1; uid <= count; uid += 1) arrive(bench, 100 + uid)
      if (isDown) {
        bench.servers.qq.options.greeting = '* BYE'
        await bench.advance(DAY)
        bench.servers.qq.options.greeting = '* OK'
      }
      for (const [date, receivedCount, skippedCount] of expected) {
        await bench.advance(DAY)
        expect(await bench.latest()).toMatchObject({ date, status: 'ready', receivedCount, skippedCount })
      }
      const asked = bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))
      expect(asked).toHaveLength(count + 2)
      expect(new Set(asked).size).toBe(count + 2)
    }
  })

  it('does not download blocked mail again while the rules are the same, so that older mail gets its turn', async () => {
    for (const block of ['keyword', 'sender'] as const) {
      const bench = await createMailBench()
      for (let uid = 1; uid <= 10; uid += 1) arrive(bench, uid, {}, 120)
      for (let uid = 11; uid <= 60; uid += 1) arrive(bench, uid, { subject: `推广 ${uid}`, from: '市集 <ads@example.test>' })
      await bench.connect()
      const sender = unwrap(await bench.service.getState()).frequentSenders.find(({ name }) => name === '市集')!
      if (block === 'keyword') await allow(bench, { blockedKeywords: ['推广'] })
      else unwrap(await bench.service.setSenderBlocked({ senderId: sender.senderId, blocked: true }))
      const downloads = () => bench.servers.qq.commands.filter((command) => /^UID FETCH (?:1[1-9]|[2-6]\d) .*BODY\.PEEK\[1\]/.test(command)).length
      expect(await bench.accept()).toMatchObject({ receivedCount: 50, skippedCount: 10, items: [] })
      expect(downloads()).toBe(50)
      expect(await bench.runNow()).toMatchObject({ receivedCount: 60, skippedCount: 0 })
      expect(downloads()).toBe(50)
      // 规则变了才重新看，放宽了的这次就列出来。
      if (block === 'keyword') await allow(bench, { blockedKeywords: [] })
      else unwrap(await bench.service.setSenderBlocked({ senderId: sender.senderId, blocked: false }))
      expect((await bench.runNow()).items).toHaveLength(60)
      expect(downloads()).toBe(100)
    }
  })

  it('goes on from the same place after the password was renewed', async () => {
    const bench = await createConnected()
    await bench.accept()
    const { mailboxId } = unwrap(await bench.service.getState()).mailboxes[0]!
    bench.servers.qq.options.credential = 'changedchangedxx'
    await bench.advance(3 * HOUR)
    arrive(bench, 9)
    await bench.advance(2 * DAY)
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId }))
    await bench.settle()
    expect((await bench.runNow()).items.map(({ subject }) => subject)).toContain('茶杯 9')
  })

  it('keeps what a slow mailbox sent within a minute', async () => {
    const bench = await createConnected(3)
    let texts = 0
    bench.servers.qq.options.answer = (command, parameters) => {
      if (command !== 'UID FETCH' || !parameters.includes('BODY.PEEK[1]')) return undefined
      texts += 1
      return texts === 2 ? 'silent' : undefined
    }
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))
    await bench.until(() => texts === 2)
    await bench.advance(60_000)
    expect(await bench.latest()).toMatchObject({ status: 'ready', receivedCount: 1, skippedCount: 2, failedMailboxIds: [] })
    // 再点一次接着收剩下的，收过的不重来、不重发。
    expect(await bench.runNow()).toMatchObject({ receivedCount: 3, skippedCount: 0 })
    expect(bench.model.calls.map(({ mails }) => mails.length)).toEqual([1, 2])
  })

  it('says the mailbox failed instead of "no new mail"', async () => {
    const bench = await createConnected()
    bench.servers.qq.options.greeting = '* BYE'
    expect(await bench.accept()).toMatchObject({ status: 'mailbox-failed', receivedCount: 0, failedMailboxIds: [expect.any(String)] })
    expect(bench.model.calls).toEqual([])
  })
})

describe('what the model said', () => {
  it('lists mails it forgot or got wrong for the customer to read', async () => {
    const bench = await createConnected(5)
    bench.model.answer = ({ mails }) => digestAnswer(mails, ({ mailId }) => mailId === 'm1' ? {} : mailId === 'm2' ? { quote: '信里根本没有这句话' } : null)
    const report = await bench.accept()
    expect(report.items.map(({ summary, needsLook }) => [summary !== null, needsLook])).toEqual([[true, false], [false, true], [false, true], [false, true], [false, true]])
    expect(unwrap(await bench.service.readMail({ reportId: report.reportId, mailId: report.items[4]!.mailId })).paragraphs).toHaveLength(1)
  })

  it('shows every mail when the whole answer is unreadable', async () => {
    const bench = await createConnected(3)
    bench.model.answer = () => '好的，已经整理完毕。'
    const report = await bench.accept()
    expect(report.status).toBe('ready')
    expect(report.items.every(({ needsLook }) => needsLook)).toBe(true)
    expect(bench.model.calls).toHaveLength(1)
  })

  it('works out dates, ignores made-up ones and moves scams out of the way', async () => {
    const bench = await createConnected(4)
    bench.model.answer = ({ mails }) => digestAnswer(mails, ({ mailId }) => ({
      m1: { category: 'due', quote: '请在周五下班前提供第 1 份报价', deadline: '周五下班前' }, m2: { category: 'due', quote: '提供第 2 份报价', deadline: '周五下班前' },
      m3: { scam: { quote: '请在周五下班前提供', reason: '催促操作' } }, m4: { deadline: '1 月 5 日' },
    })[String(mailId)] ?? {})
    const [first, second, third, fourth] = (await bench.accept()).items
    expect(first).toMatchObject({ bucket: 'due', deadline: { text: '周五下班前', date: '2026-12-25' }, reminder: 'off' })
    expect(second).toMatchObject({ bucket: 'other', deadline: null, needsLook: true })
    expect(third).toMatchObject({ bucket: 'other', suspicious: true, replyOptions: [] })
    expect(fourth!.deadline).toBeNull()
  })
})

describe('when the model does not answer', () => {
  it('retains a subscription refusal after reopening, without a top-up or a second request', async () => {
    const bench = await createConnected()
    bench.model.answer = () => ({ kind: 'rejected', reason: 'subscription-limit' })
    const { reportId } = await bench.accept()
    expect(bench.model.calls).toHaveLength(1)
    await bench.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await reopened.service.getReport({ reportId }))).toMatchObject({
      status: 'subscription-limit', receivedCount: 2, rerun: { kind: 'any-model', mayHaveCharged: false },
    })
    const messages = buildMailMessages(await reopened.service.readNotices())
    expect(messages.some(({ detail }) => detail.includes('订阅额度'))).toBe(true)
    expect(JSON.stringify(messages)).not.toMatch(/充值|余额不足/)
    expect(reopened.model.calls).toHaveLength(0)
  })

  it('identifies the subscription refusal when drafting an answer without suggesting a top-up', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    bench.model.answer = () => ({ kind: 'rejected', reason: 'subscription-limit' })
    const result = await bench.service.draftReply({ ...ref, source: { instruction: '好的' } })
    expect(result).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_LIMIT', customerMessage: expect.stringContaining('订阅额度') } })
    if (!result.ok) expect(result.error.customerMessage).toContain('调整扣费顺序')
    expect(JSON.stringify(result)).not.toMatch(/topup|充值/)
    expect(bench.model.calls).toHaveLength(2)
  })

  it('stops after one request and asks the customer', async () => {
    for (const [answer, status, rerun] of [
      [{ kind: 'rejected', reason: 'insufficient-balance' }, 'insufficient-balance', { kind: 'same-model', mayHaveCharged: false }],
      [{ kind: 'rejected', reason: 'unavailable' }, 'model-unavailable', { kind: 'any-model', mayHaveCharged: false }],
      [{ kind: 'rejected', reason: 'other' }, 'model-busy', { kind: 'any-model', mayHaveCharged: false }],
      [{ kind: 'not-sent', reason: 'other' }, 'analysis-failed', { kind: 'any-model', mayHaveCharged: false }],
      [{ kind: 'unknown', reason: 'other' }, 'result-unknown', { kind: 'any-model', mayHaveCharged: true }],
    ] as const) {
      const bench = await createConnected()
      bench.model.answer = () => answer
      expect(await bench.accept()).toMatchObject({ status, rerun, receivedCount: 2 })
      await bench.advance(20 * HOUR)
      expect(bench.model.calls, status).toHaveLength(1)
    }
  })

  it('does the same batch again without reading new mail', async () => {
    const bench = await createConnected()
    bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
    const { reportId } = await bench.accept()
    arrive(bench, 9)
    bench.model.answer = answerNormally
    expect(codeOf(await bench.service.rerun({ reportId, aiFamily: 'claude', clientRequestId: 'r0' }))).toBe('CONFIRMATION_REQUIRED')
    const connections = bench.servers.qq.hosts.length
    const results = await Promise.all(['r1', 'r1', 'r2'].map((clientRequestId) => bench.service.rerun({ reportId, aiFamily: 'claude', clientRequestId, switchConfirmed: true })))
    expect(results.filter(({ ok }) => ok).length).toBeGreaterThan(0)
    await bench.settle()
    expect(bench.model.calls.map(({ family, mails }) => [family, mails.length])).toEqual([['deepseek', 2], ['claude', 2]])
    expect(bench.servers.qq.hosts).toHaveLength(connections)
    expect(await bench.latest()).toMatchObject({ status: 'ready', aiFamily: 'claude', receivedCount: 2 })
    expect(codeOf(await bench.service.rerun({ reportId, aiFamily: 'claude', clientRequestId: 'r3' }))).toBe('RERUN_NOT_ALLOWED')
  })

  it('allows only the same model after topping up', async () => {
    const bench = await createConnected()
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    const { reportId } = await bench.accept()
    expect(codeOf(await bench.service.rerun({ reportId, aiFamily: 'claude', clientRequestId: 'r1', switchConfirmed: true }))).toBe('RERUN_NOT_ALLOWED')
    bench.model.answer = answerNormally
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: 'r2' }))
    await bench.settle()
    expect((await bench.latest()).status).toBe('ready')
  })

  it('never sends mail again by itself when the result is unknown', async () => {
    const bench = await createConnected()
    bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
    await bench.accept()
    bench.model.answer = answerNormally
    arrive(bench, 9)
    const report = await bench.runNow()
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 1', '茶杯 2'], ['茶杯 9']])
    expect(report.items.map(({ needsLook }) => needsLook)).toEqual([false, true, true])
  })

  it('still offers to analyse an unknown batch after an update brought other mail', async () => {
    const bench = await createConnected()
    bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
    await bench.accept()
    bench.model.answer = answerNormally
    const stillUnknown = { status: 'result-unknown', rerun: { kind: 'any-model', mayHaveCharged: true } }
    // 没有新信时也一样。
    expect(await bench.runNow()).toMatchObject(stillUnknown)
    arrive(bench, 9)
    const report = await bench.runNow()
    expect(report).toMatchObject({ ...stillUnknown, items: [{ subject: '茶杯 9', summary: '处理 茶杯 9' }, { summary: null }, { summary: null }] })
    unwrap(await bench.service.rerun({ reportId: report.reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
    await bench.settle()
    expect(await bench.latest()).toMatchObject({ status: 'ready', rerun: { kind: 'none' } })
    expect(bench.model.calls.map(({ mails }) => mails.length)).toEqual([2, 1, 2])
  })

  it('keeps what did not fit into a second try as unknown, and never sends it by itself', async () => {
    const bench = await createConnected(0)
    const long = { text: `请报价。${'字'.repeat(4_500)}` }
    const subjectsSent = () => bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => String(subject)))
    bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
    for (let uid = 1; uid <= 11; uid += 1) arrive(bench, uid, long, 60 - uid)
    await bench.accept()
    for (let uid = 12; uid <= 22; uid += 1) arrive(bench, uid, long, 40 - uid)
    const { reportId } = await bench.runNow()
    expect(new Set(subjectsSent()).size).toBe(22)
    bench.model.answer = answerNormally
    const stillUnknown = { status: 'result-unknown', rerun: { kind: 'any-model', mayHaveCharged: true } }
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
    await bench.settle()
    expect(bench.model.calls).toHaveLength(3)
    expect(bench.model.calls[2]!.mails.length).toBeLessThan(22)
    expect(await bench.latest()).toMatchObject(stillUnknown)
    // 立即更新、第二天自动整理，都不替客户再花一次钱。
    expect(await bench.runNow()).toMatchObject(stillUnknown)
    await bench.advance(DAY)
    expect(bench.model.calls).toHaveLength(3)
    // 客户再点一次“重新分析”，才发剩下的。
    const left = unwrap(await bench.service.getState()).reports.find(({ status }) => status === 'result-unknown')!
    unwrap(await bench.service.rerun({ reportId: left.reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
    await bench.settle()
    expect(new Set([...bench.model.calls[2]!.mails, ...bench.model.calls[3]!.mails].map(({ subject }) => subject)).size).toBe(22)
    expect(bench.model.calls[2]!.mails.length + bench.model.calls[3]!.mails.length).toBe(22)
  })

  it('still knows about the first charge when the second try was refused', async () => {
    for (const answer of [{ kind: 'rejected', reason: 'other' }, { kind: 'rejected', reason: 'insufficient-balance' }, { kind: 'not-sent', reason: 'other' }] as const) {
      const bench = await createConnected()
      bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
      const { reportId } = await bench.accept()
      bench.model.answer = () => answer
      unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
      await bench.settle()
      expect((await bench.latest()).rerun, answer.reason).toMatchObject({ mayHaveCharged: true })
      bench.model.answer = answerNormally
      expect(await bench.runNow(), answer.reason).toMatchObject({ rerun: { kind: 'any-model', mayHaveCharged: true } })
      expect(bench.model.calls, answer.reason).toHaveLength(2)
    }
  })

  it('warns on an older report about what a newer one may have been charged for', async () => {
    for (const isCrash of [false, true]) {
      const bench = await createConnected(0)
      bench.model.answer = () => ({ kind: 'rejected', reason: 'other' })
      await bench.accept()
      await bench.advance(11 * HOUR)
      arrive(bench, 1)
      const { reportId } = await bench.runNow()
      expect(await bench.latest()).toMatchObject({ status: 'model-busy', rerun: { mayHaveCharged: false } })
      // 第二天早上自动整理又带上这封，这次结果不明。
      bench.model.answer = () => isCrash ? 'hang' : { kind: 'unknown', reason: 'other' }
      const calls = bench.model.calls.length
      if (isCrash) bench.clock = new Date(bench.clock.getTime() + DAY / 2)
      else await bench.advance(DAY / 2)
      let latest = bench
      if (isCrash) {
        unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
        await bench.until(() => bench.model.calls.length === calls + 1)
        const files = new Map(bench.disk.files)
        await bench.service.dispose()
        latest = await createMailBench({ disk: { ...createFakeDisk(), files }, now: bench.clock, servers: bench.servers })
      }
      expect(bench.model.calls).toHaveLength(calls + 1)
      expect((await latest.latest()).reportId).not.toBe(reportId)
      expect(unwrap(await latest.service.getReport({ reportId })).rerun, String(isCrash)).toEqual({ kind: 'any-model', mayHaveCharged: true })
    }
  })

  it('does not send a mail again by itself after a rule took it out and let it back in', async () => {
    for (const isUnknown of [true, false]) {
      const bench = await createConnected()
      if (isUnknown) bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
      await bench.accept()
      bench.model.answer = answerNormally
      await allow(bench, { blockedKeywords: ['茶杯'] })
      expect(await bench.runNow()).toMatchObject({ items: [], receivedCount: 2 })
      // 换一条规则，重新看过还是挡下。
      await allow(bench, { blockedKeywords: ['杯'] })
      expect(await bench.runNow()).toMatchObject({ items: [], receivedCount: 2 })
      await allow(bench, { blockedKeywords: [] })
      const report = await bench.runNow()
      expect(bench.model.calls, String(isUnknown)).toHaveLength(1)
      expect(report, String(isUnknown)).toMatchObject({ receivedCount: 2, status: 'result-unknown', rerun: { kind: 'any-model', mayHaveCharged: true } })
      unwrap(await bench.service.rerun({ reportId: report.reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
      await bench.settle()
      expect(bench.model.calls).toHaveLength(2)
      expect((await bench.latest()).status).toBe('ready')
    }
  })

  it('analyses the rest when one mail can no longer be checked', async () => {
    const bench = await createConnected(1)
    arrive(bench, 9, { text: '字'.repeat(4_500) })
    bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
    const { reportId } = await bench.accept()
    bench.model.answer = answerNormally
    await allow(bench, { blockedKeywords: ['离婚'] })
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
    await bench.settle()
    expect(bench.model.calls.at(-1)!.mails.map(({ subject }) => subject)).toEqual(['茶杯 1'])
    // 剩下的那封查不了有没有这个词：不发，也不说成没扣过费。
    expect(await bench.latest()).toMatchObject({ status: 'result-unknown', rerun: { mayHaveCharged: true } })
    const again = await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() })
    expect(again).toMatchObject({ ok: false, error: { code: 'NOT_AVAILABLE_FOR_MAIL', customerMessage: '邮件过长，无法核对关键词，未发送' } })
    expect(bench.model.calls).toHaveLength(2)
  })

  it('sends again what surely was not charged', async () => {
    const bench = await createConnected()
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    await bench.accept()
    bench.model.answer = answerNormally
    expect((await bench.runNow()).status).toBe('ready')
    expect(bench.model.calls.map(({ mails }) => mails.length)).toEqual([2, 2])
  })

  it('does not send when it could not write down that it is sending', async () => {
    const bench = await createConnected()
    bench.model.beforeHandOver = () => { bench.disk.isBroken = true; return Promise.resolve() }
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))
    await bench.settle()
    expect(bench.model.calls).toEqual([])
    expect(bench.service.countRunning()).toBe(0)
    bench.disk.isBroken = false
    expect((await bench.latest()).status).toBe('analysis-failed')
  })
})

describe('closing and opening the app', () => {
  it('records the handover before calling the model even if every report is later lost', async () => {
    const bench = await createConnected()
    let atHandover: Map<string, string> | undefined
    bench.model.answer = (call) => {
      atHandover = new Map(bench.disk.files)
      return answerNormally(call)
    }
    await bench.accept()
    expect(atHandover).toBeDefined()
    await bench.service.dispose()
    const files = new Map([...atHandover!].filter(([name]) => !name.includes('/reports/')))
    const next = await createMailBench({ disk: { ...createFakeDisk(), files }, now: bench.clock, servers: bench.servers })
    const recovered = await next.runNow()
    expect(next.model.calls).toHaveLength(0)
    expect(recovered).toMatchObject({ receivedCount: 2, rerun: { mayHaveCharged: true } })
  })

  it('does not send when only the independent handover file cannot be saved', async () => {
    const bench = await createConnected()
    const { files } = bench.disk
    const set = files.set.bind(files)
    files.set = (name, data) => {
      if (name.endsWith('/history')) throw new Error('history write failed')
      return set(name, data)
    }
    await bench.accept()
    expect(bench.model.calls).toHaveLength(0)
    files.set = set
    await bench.runNow()
    expect(bench.model.calls).toHaveLength(1)
  })

  it('says "may have been charged" for a batch that was on its way', async () => {
    const bench = await createConnected()
    bench.model.answer = () => 'hang'
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))
    await bench.until(() => bench.model.calls.length === 1)
    const files = new Map(bench.disk.files)
    await bench.service.dispose()
    // 断电：只剩当时硬盘上的。
    const reopened = await createMailBench({ disk: { ...createFakeDisk(), files }, now: bench.clock, servers: bench.servers })
    await reopened.advance(20 * HOUR)
    expect(await reopened.latest()).toMatchObject({ status: 'result-unknown', rerun: { kind: 'any-model', mayHaveCharged: true } })
    expect(reopened.model.calls).toEqual([])
  })

  it('keeps everything over a normal restart', async () => {
    const bench = await createConnected()
    const report = await bench.accept()
    await bench.service.dispose()
    expect(bench.timers.size).toBe(0)
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    expect(await reopened.latest()).toEqual(report)
    expect(reopened.model.calls).toEqual([])
  })

  it('keeps nothing when the system cannot encrypt', async () => {
    const bench = await createConnected(2, { disk: { ...createFakeDisk(), isEncrypted: false } })
    expect((await bench.accept()).status).toBe('ready')
    expect(unwrap(await bench.service.getState()).sessionOnly).toBe(true)
    expect(bench.disk.files.size).toBe(0)
    const reopened = await createMailBench({ disk: bench.disk })
    expect(unwrap(await reopened.service.getState())).toMatchObject({ mailboxes: [], reports: [], enabled: false })
  })

  it('deletes nothing and asks to connect again when the settings cannot be read', async () => {
    const bench = await createConnected()
    const netease = await bench.connect('netease')
    bench.servers.netease.options.mails = [mailFrom(1, new Date(bench.clock.getTime() - HOUR), { subject: '网易的信' })]
    const before = await bench.accept()
    await bench.service.dispose()
    bench.disk.isProfileLost = true

    let reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    expect(unwrap(await reopened.service.getState())).toMatchObject({ mailboxes: [], enabled: false, settingsLost: true, reports: [{ reportId: before.reportId }] })
    await reopened.advance(HOUR)
    expect(await reopened.latest()).toEqual(before)

    // 重新连上 QQ，还没同意就又重开了一次：网易那边的信照样在。
    await reopened.connect()
    await reopened.service.dispose()
    reopened = await createMailBench({ disk: bench.disk, now: reopened.clock, servers: bench.servers })
    expect(unwrap(await reopened.service.getState())).toMatchObject({ mailboxes: [{ providerId: 'qq' }], enabled: false, settingsLost: true })
    expect((await reopened.latest()).items).toHaveLength(3)

    // 同一个地址认得出来：整理过的信不重列，也不再发一次。
    expect((await reopened.accept()).items.map(({ subject }) => subject).sort()).toEqual(['网易的信', '茶杯 1', '茶杯 2'])
    expect(reopened.model.calls).toEqual([])
    expect(unwrap(await reopened.service.getState())).toMatchObject({ enabled: true, settingsLost: false })
    const old = (await reopened.latest()).items.find(({ subject }) => subject === '网易的信')!
    expect(old.mailboxId).toBe(netease)
    unwrap(await reopened.service.draftReply({ reportId: (await reopened.latest()).reportId, mailId: old.mailId, source: { instruction: '好的' } }))

    const { mailboxes } = unwrap(await reopened.service.getState())
    expect(unwrap(await reopened.service.disconnectMailbox({ mailboxId: mailboxes[0]!.mailboxId }))).toMatchObject({ reports: [], settingsLost: false })
    for (const subject of ['网易的信', '茶杯']) expect(diskText(reopened)).not.toContain(subject)
  })

  it('takes the old mail of a lost mailbox away once the same provider is disconnected', async () => {
    const bench = await createConnected()
    bench.servers.netease.options.mails = [mailFrom(1, new Date(bench.clock.getTime() - HOUR), { subject: '网易的信' })]
    await bench.connect('netease')
    await bench.accept()
    await bench.service.dispose()
    bench.disk.isProfileLost = true
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    await reopened.connect()
    const icloud = await reopened.connect('icloud')
    unwrap(await reopened.service.disconnectMailbox({ mailboxId: icloud }))
    expect((await reopened.latest()).items).toHaveLength(3)
    // 换了一个网易地址连，断开以后旧地址的信也不留。
    const { mailboxId } = unwrap(await reopened.service.connectMailbox({ providerId: 'netease', address: 'other@163.com', credential }))
    await reopened.settle()
    unwrap(await reopened.service.disconnectMailbox({ mailboxId }))
    expect((await reopened.latest()).items.map(({ subject }) => subject)).toEqual(['茶杯 1', '茶杯 2'])
    expect(diskText(reopened)).not.toContain('网易的信')
  })

  it('tries again instead of starting empty when the disk could not be read', async () => {
    const bench = await createConnected()
    await bench.accept()
    await bench.service.dispose()
    bench.disk.isBroken = true
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(codeOf(await reopened.service.getState())).toBe('SERVER_ERROR')
    bench.disk.isBroken = false
    expect(unwrap(await reopened.service.getState()).mailboxes).toHaveLength(1)
  })
})

describe('every day at the same time', () => {
  it('remembers a rejected startup login across a quit without opening the mailbox first', async () => {
    const bench = await createConnected(0)
    await bench.accept()
    await bench.service.switchAccount(null)
    await bench.service.pause('expired', { realmId: 'xm-account', userId: '1' })
    await bench.service.dispose()
    const visits = bench.servers.qq.hosts.length
    const now = new Date(2026, 11, 26, 10, 15)
    const reopened = await createMailBench({ disk: bench.disk, now, servers: bench.servers })
    arrive(reopened, 9)
    await reopened.advance(HOUR)
    expect(reopened.servers.qq.hosts).toHaveLength(visits)
    expect(reopened.model.calls).toHaveLength(0)
    expect(unwrap(await reopened.service.getState()).nextRunAt).toBe(new Date(2026, 11, 27, 8).toISOString())
    arrive(reopened, 10)
    await reopened.advance(DAY)
    expect(reopened.model.calls).toHaveLength(1)
  })

  it('collects missed mail once when a rejected mailbox is reconnected on the same day', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    const [{ mailboxId }] = unwrap(await bench.service.getState()).mailboxes
    bench.servers.qq.options.credential = 'changedchangedxx'
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ status: 'mailbox-failed', failedMailboxIds: [mailboxId] })
    arrive(bench, 9)
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId }))
    await bench.settle()
    expect(await bench.latest()).toMatchObject({ date: '2026-12-24', status: 'ready', failedMailboxIds: [] })
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 1'], ['茶杯 9']])
    bench.service.wake()
    await bench.advance(HOUR)
    expect(bench.model.calls).toHaveLength(2)
    expect(unwrap(await bench.service.getState()).reports).toHaveLength(2)
  })

  it('catches up only the reconnected mailbox without erasing another failure', async () => {
    const bench = await createConnected(0)
    await bench.connect('netease')
    const gmail = await bench.connect('gmail')
    await bench.accept()
    const [{ mailboxId }] = unwrap(await bench.service.getState()).mailboxes
    bench.servers.qq.options.credential = bench.servers.gmail.options.credential = 'changedchangedxx'
    await bench.advance(DAY)
    expect((await bench.latest()).failedMailboxIds).toEqual([mailboxId, gmail])
    const visits = bench.servers.netease.hosts.length
    bench.servers.netease.options.mails.push(mailFrom(12, bench.clock))
    arrive(bench, 13)
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId }))
    await bench.settle()
    expect(bench.servers.netease.hosts).toHaveLength(visits)
    expect((await bench.latest()).failedMailboxIds).toEqual([gmail])
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 13']])
  })

  it('records the first rejection but does not create daily empty reports while all credentials are invalid', async () => {
    const bench = await createConnected(0)
    await bench.accept()
    bench.servers.qq.options.credential = 'changedchangedxx'
    await bench.advance(DAY)
    const first = await bench.latest()
    expect(first.status).toBe('mailbox-failed')
    await bench.advance(2 * DAY)
    expect((await bench.latest()).reportId).toBe(first.reportId)
    expect(unwrap(await bench.service.getState()).reports).toHaveLength(2)
    arrive(bench, 10)
    const [{ mailboxId }] = unwrap(await bench.service.getState()).mailboxes
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId }))
    await bench.settle()
    expect(await bench.latest()).toMatchObject({ date: '2026-12-26', status: 'ready', failedMailboxIds: [] })
    expect(bench.model.calls).toHaveLength(1)
  })

  it.each([
    ['insufficient-balance', { kind: 'rejected', reason: 'insufficient-balance' }],
    ['model-busy', { kind: 'rejected', reason: 'other' }],
    ['result-unknown', { kind: 'unknown', reason: 'other' }],
  ] as const)('clears the %s retry when filtering removes the last pending mail before an empty reconnect', async (status, answer) => {
    const bench = await createConnected(1)
    const mailboxId = await bench.connect('netease')
    bench.servers.netease.options.credential = credential + 'x'
    bench.model.answer = () => answer
    expect(await bench.accept()).toMatchObject({ status, failedMailboxIds: [mailboxId] })
    await allow(bench, { blockedKeywords: ['茶杯'] })
    bench.servers.netease.options.credential = credential
    unwrap(await bench.service.connectMailbox({ providerId: 'netease', address: addressOf.netease, credential, mailboxId }))
    await bench.settle()

    const finished = { status: 'ready', items: [], filtered: { custom: 1 }, failedMailboxIds: [], rerun: { kind: 'none' } }
    expect(await bench.latest()).toMatchObject(finished)
    expect(buildMailMessages(await bench.service.readNotices())).toMatchObject([{ category: 'task' }])
    expect(bench.model.calls).toHaveLength(1)
    await bench.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock, servers: bench.servers })
    expect(await reopened.latest()).toMatchObject(finished)
    expect(reopened.model.calls).toHaveLength(0)
  })

  it('does not count mail set aside during catch-up as a retry after the original batch is filtered out', async () => {
    const bench = await createConnected(1)
    await bench.connect('netease')
    bench.servers.netease.options.greeting = '* BYE'
    bench.servers.netease.options.mails = [mailFrom(2, bench.clock)]
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    expect(await bench.accept()).toMatchObject({ status: 'insufficient-balance' })
    await allow(bench, { blockedKeywords: ['茶杯 1'] })
    bench.servers.netease.options.greeting = '* OK'
    bench.service.wake()
    await bench.settle()
    expect(await bench.latest()).toMatchObject({
      status: 'ready', rerun: { kind: 'none' }, filtered: { custom: 1 }, items: [{ subject: '茶杯 2', needsLook: true }],
    })
    expect(bench.model.calls).toHaveLength(1)
  })

  it('keeps the same warning and retries only the mail left after filtering on an empty reconnect', async () => {
    const bench = await createConnected(2)
    const mailboxId = await bench.connect('netease')
    bench.servers.netease.options.credential = credential + 'x'
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    const { reportId, rerun } = await bench.accept()
    const warning = buildMailMessages(await bench.service.readNotices()).find(({ key }) => key.startsWith('stopped:'))
    await bench.advance(60_000)
    await allow(bench, { blockedKeywords: ['茶杯 1'] })
    bench.servers.netease.options.credential = credential
    unwrap(await bench.service.connectMailbox({ providerId: 'netease', address: addressOf.netease, credential, mailboxId }))
    await bench.settle()
    expect(await bench.latest()).toMatchObject({ reportId, status: 'insufficient-balance', rerun, items: [{ subject: '茶杯 2' }] })
    expect(buildMailMessages(await bench.service.readNotices())).toEqual([warning])
    expect(bench.model.calls).toHaveLength(1)
    bench.model.answer = answerNormally
    unwrap(await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
    await bench.settle()
    expect(bench.model.calls.slice(1)).toMatchObject([{ mails: [{ subject: '茶杯 2' }] }])
    expect((await bench.latest()).status).toBe('ready')
  })

  it('preserves a pending retry from another mailbox without handing it over on reconnection', async () => {
    const bench = await createConnected(0)
    await bench.connect('netease')
    await bench.accept()
    const [{ mailboxId }] = unwrap(await bench.service.getState()).mailboxes
    bench.servers.qq.options.credential = 'changedchangedxx'
    bench.servers.netease.options.mails.push(mailFrom(6, new Date(bench.clock.getTime() + HOUR)))
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ status: 'insufficient-balance', failedMailboxIds: [mailboxId] })
    bench.model.answer = answerNormally
    arrive(bench, 7)
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId }))
    await bench.settle()
    expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 6'], ['茶杯 7']])
    expect(await bench.latest()).toMatchObject({ status: 'insufficient-balance', failedMailboxIds: [], rerun: { kind: 'same-model' } })
  })

  it.each([
    ['insufficient-balance', { kind: 'rejected', reason: 'insufficient-balance' }, { kind: 'same-model', mayHaveCharged: false }],
    ['result-unknown', { kind: 'unknown', reason: 'other' }, { kind: 'any-model', mayHaveCharged: true }],
  ] as const)('analyses only what was missed after a reconnection and leaves the %s batch and its model to the customer', async (status, answer, rerun) => {
    for (const other of [false, true]) {
      const bench = await createConnected(1)
      if (other) await bench.connect('netease')
      bench.model.answer = () => answer
      await bench.accept()
      const [{ mailboxId }] = unwrap(await bench.service.getState()).mailboxes
      const lost = other ? 'netease' : 'qq'
      const lostId = other ? unwrap(await bench.service.getState()).mailboxes[1]!.mailboxId : mailboxId
      // 同一天里授权码失效，客户又把默认模型换成了别的。
      bench.servers[lost].options.credential = 'changedchangedxx'
      await bench.runNow()
      const { settings } = unwrap(await bench.service.getState())
      unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, aiFamily: 'claude' }))
      bench.servers[lost].options.mails.push(mailFrom(9, bench.clock))
      bench.model.answer = answerNormally
      const before = bench.model.calls.length
      unwrap(await bench.service.connectMailbox({ providerId: lost, address: addressOf[lost], credential: 'changedchangedxx', mailboxId: lostId }))
      await bench.settle()
      expect(bench.model.calls.slice(before)).toMatchObject([{ family: 'claude', mails: [{ subject: '茶杯 9' }] }])
      const report = await bench.latest()
      expect(report).toMatchObject({ status, aiFamily: 'deepseek', rerun })
      expect(report.items.map(({ subject, summary }) => [subject, summary !== null])).toEqual([['茶杯 9', true], ['茶杯 1', false]])
    }
  })

  it('keeps the first model for the retry when the missed mail could not be analysed either', async () => {
    const bench = await createConnected(1)
    bench.model.answer = () => ({ kind: 'rejected', reason: 'insufficient-balance' })
    await bench.accept()
    const { mailboxes: [{ mailboxId }], settings } = unwrap(await bench.service.getState())
    bench.servers.qq.options.credential = 'changedchangedxx'
    await bench.runNow()
    unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, aiFamily: 'claude' }))
    arrive(bench, 9)
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId }))
    await bench.settle()
    const report = await bench.latest()
    expect(report).toMatchObject({ status: 'insufficient-balance', aiFamily: 'deepseek', rerun: { kind: 'same-model' } })
    bench.model.answer = answerNormally
    unwrap(await bench.service.rerun({ reportId: report.reportId, aiFamily: 'deepseek', clientRequestId: nextRequestId() }))
    await bench.settle()
    expect(bench.model.calls.at(-1)).toMatchObject({ family: 'deepseek', mails: [{ subject: '茶杯 9' }, { subject: '茶杯 1' }] })
    expect((await bench.latest()).status).toBe('ready')
  })

  it('runs once a day and waits its turn', async () => {
    const bench = await createConnected()
    await bench.accept()
    expect(unwrap(await bench.service.getState()).nextRunAt).toBe(new Date(2026, 11, 24, 8, 0).toISOString())
    arrive(bench, 9)
    await bench.advance(DAY)
    expect(await bench.latest()).toMatchObject({ date: '2026-12-24', status: 'ready', lateGeneratedAt: null })
    expect(bench.model.calls).toHaveLength(2)
    expect(bench.acquired).toEqual([1])
    await bench.advance(DAY)
    expect(unwrap(await bench.service.getState()).reports.map(({ date }) => date)).toEqual(['2026-12-25', '2026-12-24', '2026-12-23'])
    expect(bench.model.calls).toHaveLength(2)
  })

  it('includes the whole interval on the next daily run after moving west without resubmitting old mail', async () => {
    // 北京早八点和纽约次日早八点相隔 37 小时。用同一个时区下的绝对时间模拟，不改系统设置。
    const next = new Date(2026, 11, 25, 8)
    const bench = await createConnected(1, { now: new Date(next.getTime() - 37 * HOUR) })
    await bench.accept()
    await bench.service.dispose()
    bench.servers.qq.options.mails.push(mailFrom(2, new Date(next.getTime() - 36 * HOUR)), mailFrom(3, new Date(next.getTime() - HOUR)))
    const reopened = await createMailBench({ disk: bench.disk, servers: bench.servers, now: next })
    await reopened.advance(60_000)
    expect((await reopened.latest()).items.map(({ subject }) => subject)).toEqual(['茶杯 3', '茶杯 2'])
    await reopened.runNow()
    expect(reopened.model.calls.map(({ mails }) => mails.map(({ subject }) => subject))).toEqual([['茶杯 3', '茶杯 2']])
  })

  it('makes up for one missed day only, and says when', async () => {
    const bench = await createConnected()
    await bench.accept()
    await bench.service.dispose()
    const now = new Date(2026, 11, 26, 10, 15)
    const reopened = await createMailBench({ disk: bench.disk, now, servers: bench.servers })
    arrive(reopened, 9)
    await reopened.advance(HOUR)
    expect(await reopened.latest()).toMatchObject({ date: '2026-12-26', lateGeneratedAt: expect.stringContaining('T') as string })
    expect(unwrap(await reopened.service.getState()).reports).toHaveLength(2)
    expect(reopened.model.calls).toHaveLength(1)
  })

  it('respects the wake grace for a previously failed collection, including a reconnect and a heartbeat', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.servers.qq.options.greeting = '* BYE'
    await bench.advance(23 * HOUR + 29 * 60_000 + 59_000)
    expect((await bench.latest()).status).toBe('mailbox-failed')
    const visits = bench.servers.qq.hosts.length
    bench.servers.qq.options.greeting = '* OK'
    arrive(bench, 9)
    bench.service.wake()
    bench.service.resumed()
    await bench.advance(20_000)
    bench.service.wake()
    await bench.advance(9_999)
    expect(bench.servers.qq.hosts).toHaveLength(visits)
    await bench.advance(1)
    expect(bench.servers.qq.hosts).toHaveLength(visits + 1)
    expect((await bench.latest()).status).toBe('ready')
    expect(bench.model.calls).toHaveLength(2)
  })

  it('cancels the pending wake retry when the account changes', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.servers.qq.options.greeting = '* BYE'
    await bench.advance(23 * HOUR)
    expect((await bench.latest()).status).toBe('mailbox-failed')
    const visits = bench.servers.qq.hosts.length
    bench.servers.qq.options.greeting = '* OK'
    bench.service.resumed()
    await bench.advance(1_000)
    await bench.service.switchAccount(leaseB)
    await bench.advance(30_000)
    expect(bench.servers.qq.hosts).toHaveLength(visits)
    expect(unwrap(await bench.service.getState()).reports).toEqual([])
    await bench.service.dispose()
    expect(bench.timers.size).toBe(0)
  })

  it('reads again later when the network was not up yet', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.servers.qq.options.greeting = '* BYE'
    await bench.advance(HOUR)
    arrive(bench, 9)
    await bench.advance(DAY - HOUR)
    expect((await bench.latest()).status).toBe('mailbox-failed')
    bench.servers.qq.options.greeting = '* OK'
    bench.service.wake()
    await bench.settle()
    expect(await bench.latest()).toMatchObject({ date: '2026-12-24', status: 'ready' })
    await bench.advance(3 * HOUR)
    expect(bench.model.calls).toHaveLength(2)
    expect(unwrap(await bench.service.getState()).reports).toHaveLength(2)
  })

  it('stops asking a mailbox that refused the password', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.servers.qq.options.credential = 'changedchangedxx'
    await bench.advance(DAY)
    expect(unwrap(await bench.service.getState()).mailboxes[0]!.health).toBe('credential-invalid')
    const connections = bench.servers.qq.hosts.length
    await bench.advance(3 * DAY)
    expect(bench.servers.qq.hosts).toHaveLength(connections)
    expect((await bench.latest()).status).toBe('mailbox-failed')
  })

  it('follows a new time from now on, without an extra run today', async () => {
    const bench = await createConnected()
    await bench.accept()
    const { settings } = unwrap(await bench.service.getState())
    unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, dailyTime: '08:30' }))
    await bench.advance(HOUR)
    expect(bench.servers.qq.commands.filter((line) => line.startsWith('EXAMINE'))).toHaveLength(2)
    expect(unwrap(await bench.service.getState()).nextRunAt).toBe(new Date(2026, 11, 24, 8, 30).toISOString())
    expect(codeOf(await bench.service.updateSettings({ expectedRevision: settings.revision, dailyTime: '09:00' }))).toBe('SETTINGS_CHANGED')
    expect(codeOf(await bench.service.updateSettings({ expectedRevision: settings.revision + 1, dailyTime: '09:10' }))).toBe('INVALID_INPUT')
  })

  it('does not run again after the clock was wrong for a while', async () => {
    const bench = await createConnected()
    await bench.accept()
    await bench.advance(DAY)
    const right = bench.clock
    bench.clock = new Date(2020, 0, 1, 12, 0)
    await bench.advance(60_000)
    await bench.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: right, servers: bench.servers })
    await reopened.advance(HOUR)
    expect(reopened.servers.qq.commands.filter((line) => line.startsWith('EXAMINE'))).toHaveLength(3)
  })
})

describe('private mail', () => {
  it('needs a confirmation for each kind before sending it', async () => {
    const bench = await createConnected(0)
    arrive(bench, 1, { subject: '信用卡账单已出' })
    arrive(bench, 2, { subject: '您的验证码', text: '839201' })
    await bench.accept()
    const { settings } = unwrap(await bench.service.getState())
    expect(settings.filtered).toEqual({ bank: true, medical: true, payroll: true })
    expect(codeOf(await bench.service.updateSettings({ expectedRevision: settings.revision, filtered: { bank: false } }))).toBe('CONFIRMATION_REQUIRED')
    await allow(bench, { filtered: { bank: false } })
    const report = await bench.runNow()
    expect(report).toMatchObject({ receivedCount: 2, filtered: { verification: 1, bank: 0 } })
    expect(bench.model.calls.flatMap(({ mails }) => mails.map(({ subject }) => subject))).toEqual(['信用卡账单已出'])
  })

  it('refuses drafts, translations and a second analysis once the rules are stricter', async () => {
    const bench = await createConnected(0)
    await allow(bench, { filtered: { bank: false } })
    arrive(bench, 1, { subject: 'Invoice', text: 'Your credit card statement is ready, please pay the balance by January 5.' })
    bench.model.answer = () => ({ kind: 'rejected', reason: 'other' })
    const { reportId, items } = await bench.accept()
    unwrap(await bench.service.updateSettings({ expectedRevision: 2, filtered: { bank: true } }))
    const ref = { reportId, mailId: items[0]!.mailId }
    const results = [await bench.service.rerun({ reportId, aiFamily: 'deepseek', clientRequestId: 'r' }), await bench.service.draftReply({ ...ref, source: { instruction: '好的' } }), await bench.service.translateMail(ref)]
    expect(results.map(codeOf)).toEqual(['PRIVACY_RULES_CHANGED', 'PRIVACY_RULES_CHANGED', 'PRIVACY_RULES_CHANGED'])
    expect(bench.model.calls).toHaveLength(1)
  })

  it('does not trust a cut mail after a new word was added', async () => {
    const bench = await createConnected(0)
    arrive(bench, 1, { subject: '长信', text: `${'正文。'.repeat(3_000)}离婚协议` })
    arrive(bench, 2, { subject: '短信' })
    await bench.accept()
    expect((await mailOf(bench, '长信')).mail.truncated).toBe(true)
    await allow(bench, { blockedKeywords: ['离婚'] })
    const long = await mailOf(bench, '长信')
    const short = await mailOf(bench, '短信')
    expect(codeOf(await bench.service.draftReply({ ...long.ref, source: { instruction: '好的' } }))).toBe('NOT_AVAILABLE_FOR_MAIL')
    expect(codeOf(await bench.service.draftReply({ ...short.ref, source: { instruction: '好的' } }))).toBe('ok')
  })

  it('checks once more right before sending', async () => {
    const bench = await createConnected()
    bench.model.beforeHandOver = async () => {
      bench.model.beforeHandOver = null
      const [sender] = unwrap(await bench.service.getState()).frequentSenders
      unwrap(await bench.service.setSenderBlocked({ senderId: sender!.senderId, blocked: true }))
    }
    expect(await bench.accept()).toMatchObject({ status: 'ready', items: [], filtered: { custom: 2 } })
    expect(bench.model.calls).toEqual([])
    const [sender] = unwrap(await bench.service.getState()).frequentSenders
    expect(sender).toMatchObject({ blocked: true })
    expect(unwrap(await bench.service.setSenderBlocked({ senderId: sender!.senderId, blocked: false }))[0]).toMatchObject({ blocked: false })
    expect(codeOf(await bench.service.setSenderBlocked({ senderId: 'nobody', blocked: true }))).toBe('INVALID_INPUT')
  })

  it('cleans up words before saving them', async () => {
    const bench = await createMailBench()
    expect(unwrap(await bench.service.updateSettings({ expectedRevision: 1, blockedKeywords: ['  离婚  协议 ', '离婚协议', 'Offer'] })).blockedKeywords).toEqual(['离婚 协议', 'Offer'])
    expect(codeOf(await bench.service.updateSettings({ expectedRevision: 2, blockedKeywords: ['···'] }))).toBe('INVALID_INPUT')
    expect(codeOf(await bench.service.updateSettings({ expectedRevision: 2, blockedKeywords: Array.from({ length: 51 }, (_value, index) => `词${index}`) }))).toBe('INVALID_INPUT')
  })
})

describe('drafts and translations', () => {
  it.each(['xm', 'api'] as const)('reads saved replies on %s after restart without starting or queuing another draft', async (siteId) => {
    const bench = await createMailBench()
    const lease = { ...leaseA, siteId }
    await bench.service.switchAccount(lease)
    bench.servers.qq.options.mails = [mailFrom(1, new Date(bench.clock.getTime() - HOUR))]
    await bench.connect()
    const { reportId, items } = await bench.accept()
    const ref = { reportId, mailId: items[0]!.mailId }
    const [first, next] = items[0]!.replyOptions
    const quick = unwrap(await bench.service.draftReply({ ...ref, source: { optionId: first!.optionId } }))
    const custom = unwrap(await bench.service.draftReply({ ...ref, source: { instruction: '周四联系' } }))
    await bench.service.dispose()

    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    await reopened.service.switchAccount(lease)
    expect(await reopened.latest()).not.toHaveProperty('items.0.replyDrafts')
    let finish = (_answer: string) => { /* 模拟第二份快捷回复还在生成 */ }
    reopened.model.answer = () => new Promise<string>((resolve) => { finish = resolve })
    const pending = reopened.service.draftReply({ ...ref, source: { optionId: next!.optionId } })
    await reopened.until(() => reopened.model.calls.length === 1)
    const bodies = await Promise.all([1, 2, 3].map(() => reopened.service.readMail(ref)))
    finish(JSON.stringify({ draft: '谢谢，暂时不需要。', meaning: null }))
    unwrap(await pending)
    await reopened.settle()
    expect(reopened.model.calls.map(({ kind }) => kind)).toEqual(['draft'])
    expect(reopened.acquired).toEqual([])
    for (const body of bodies) expect(unwrap(body)).toHaveProperty('replyDrafts', [quick, custom])
    await reopened.service.dispose()
  })

  it('asks the model once per wording and only when clicked', async () => {
    const bench = await createConnected(1)
    const { reportId, items } = await bench.accept()
    const ref = { reportId, mailId: items[0]!.mailId }
    const { optionId } = items[0]!.replyOptions[0]!
    expect(bench.model.calls).toHaveLength(1)
    const same = await Promise.all([1, 2, 3].map(() => bench.service.draftReply({ ...ref, source: { optionId } })))
    expect(new Set(same.map((result) => JSON.stringify(unwrap(result)))).size).toBe(1)
    expect(bench.model.calls).toHaveLength(2)
    unwrap(await bench.service.draftReply({ ...ref, source: { instruction: '  可以，  下周给 ' } }))
    unwrap(await bench.service.draftReply({ ...ref, source: { instruction: '可以， 下周给' } }))
    expect(bench.model.calls).toHaveLength(3)
    const [call] = bench.model.calls.slice(-1)
    expect(Object.keys(call!.mails[0]!)).toEqual(['subject', 'text', 'truncated'])
    expect(JSON.stringify(call!.messages)).not.toMatch(/chen@example|陈越/)
    await bench.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    unwrap(await reopened.service.draftReply({ ...ref, source: { optionId } }))
    expect(reopened.model.calls).toEqual([])
  })

  it('starts only one draft when different options and a custom reply arrive together', async () => {
    const bench = await createConnected(1)
    const { reportId, items } = await bench.accept()
    const { mailId, replyOptions } = items[0]!
    const first = { reportId, mailId, source: { optionId: replyOptions[0]!.optionId } }
    const second = { reportId, mailId, source: { optionId: replyOptions[1]!.optionId } }
    const results = await Promise.all([
      bench.service.draftReply(first),
      bench.service.draftReply(second),
      bench.service.draftReply({ reportId, mailId, source: { instruction: '过几天再回复' } }),
    ])
    expect(bench.model.calls.filter(({ kind }) => kind === 'draft')).toHaveLength(1)
    expect(results.map(codeOf)).toEqual(['ok', 'RUN_IN_PROGRESS', 'RUN_IN_PROGRESS'])
    expect(unwrap(await bench.service.draftReply(second)).source).toEqual(second.source)
    expect(bench.model.calls.filter(({ kind }) => kind === 'draft')).toHaveLength(2)
  })

  it('blocks edited instructions until the draft fails but allows cached drafts, other mail and translation', async () => {
    const bench = await createConnected(1)
    arrive(bench, 2, { subject: 'Photos', text: 'Could you let us know whether we may print the photos?' })
    await bench.accept()
    const { ref, mail } = await mailOf(bench, 'Photos')
    const other = await mailOf(bench, '茶杯 1')
    const saved = { ...ref, source: { optionId: mail.replyOptions[0]!.optionId } }
    const ready = unwrap(await bench.service.draftReply(saved))
    const before = bench.model.calls.length
    let finish = (_answer: string) => { /* 等下面换掉。 */ }
    bench.model.answer = () => new Promise<string>((resolve) => { finish = resolve })
    const pending = bench.service.draftReply({ ...ref, source: { instruction: '可以印刷' } })
    await bench.until(() => bench.model.calls.length > before)
    bench.model.answer = answerNormally
    const same = bench.service.draftReply({ ...ref, source: { instruction: '  可以印刷  ' } })
    const edited = { ...ref, source: { instruction: '请勿印刷' } }
    const changed = bench.service.draftReply(edited)
    expect(unwrap(await bench.service.draftReply(saved))).toEqual(ready)
    unwrap(await bench.service.draftReply({ ...other.ref, source: edited.source }))
    unwrap(await bench.service.translateMail(ref))
    finish('未写完')
    expect(codeOf(await pending)).toBe('INVALID_AI_RESULT')
    expect(codeOf(await same)).toBe('INVALID_AI_RESULT')
    expect(codeOf(await changed)).toBe('RUN_IN_PROGRESS')
    expect(bench.model.calls.slice(before).map(({ kind }) => kind)).toEqual(['draft', 'draft', 'translate'])
    expect(unwrap(await bench.service.draftReply(edited)).source).toEqual(edited.source)
    expect(bench.model.calls).toHaveLength(before + 4)
  })

  it('leaves out facts the model made up', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    bench.model.answer = () => JSON.stringify({ draft: '单价 $888，2026-12-30 送到，账号 6222021234567890，见 https://example.invalid', meaning: null })
    const { parts } = unwrap(await bench.service.draftReply({ ...ref, source: { instruction: '可以做' } }))
    expect(parts.flatMap((part) => part.kind === 'blank' ? [part.blank] : [])).toEqual(['price', 'date', 'account', 'link'])
    expect(JSON.stringify(parts)).not.toMatch(/888|12-30|6222|invalid/)
  })

  it('does not take a price from a reply the model suggested', async () => {
    const bench = await createConnected(1)
    bench.model.answer = ({ mails }) => digestAnswer(mails, () => ({ replies: ['报价888元', '可以'] }))
    const { reportId, items } = await bench.accept()
    expect(items[0]!.replyOptions.map(({ label }) => label)).toEqual(['可以'])
    await bench.service.dispose()
    // 就算存下来的回法里有，也不能当成信里或客户说过的。
    for (const [name, text] of bench.disk.files) bench.disk.files.set(name, text.replaceAll('"label":"可以"', '"label":"报价888元"'))
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    reopened.model.answer = () => JSON.stringify({ draft: '您好，单价 888 元。', meaning: null })
    const { parts } = unwrap(await reopened.service.draftReply({ reportId, mailId: items[0]!.mailId, source: { optionId: 'r1' } }))
    expect(parts.map((part) => part.kind === 'text' ? part.text : part.blank)).toEqual(['您好，单价 ', 'price', '。'])
  })

  it('refuses to answer a scam but still answers mail the model could not sum up', async () => {
    const bench = await createConnected(0)
    arrive(bench, 1, { from: 'QQ邮箱安全中心 <a@evil.test>', subject: '账号通知', text: '请点击链接处理。' })
    arrive(bench, 2, { subject: '正常' })
    bench.model.answer = () => '无法整理'
    await bench.accept()
    bench.model.answer = answerNormally
    const { ref, mail } = await mailOf(bench, '账号通知')
    expect(mail.suspicious).toBe(true)
    expect(unwrap(await bench.service.readMail(ref)).suspiciousNote).toContain('不是 QQ 邮箱官方的')
    expect(codeOf(await bench.service.draftReply({ ...ref, source: { instruction: '好的' } }))).toBe('NOT_AVAILABLE_FOR_MAIL')
    expect(codeOf(await bench.service.draftReply({ ...(await mailOf(bench, '正常')).ref, source: { instruction: '好的' } }))).toBe('ok')
  })

  it('translates foreign mail only, once', async () => {
    const bench = await createConnected(0)
    arrive(bench, 1, { subject: 'Photos', text: 'Hi Alex,\n\nCould you let us know by January 5 whether we may print them?' })
    arrive(bench, 2, { subject: '中文' })
    await bench.accept()
    const { ref, mail } = await mailOf(bench, 'Photos')
    expect(mail.foreignLanguage).toBe('英文')
    await Promise.all([bench.service.translateMail(ref), bench.service.translateMail(ref)])
    expect(unwrap(await bench.service.translateMail(ref))).toEqual({ subject: '译文', paragraphs: [{ text: '译文', translated: true }, { text: '译文', translated: true }], numbersMismatch: true })
    expect(bench.model.calls.filter(({ kind }) => kind === 'translate')).toHaveLength(1)
    expect(unwrap(await bench.service.readMail(ref)).translation?.subject).toBe('译文')
    expect(codeOf(await bench.service.translateMail((await mailOf(bench, '中文')).ref))).toBe('NOT_AVAILABLE_FOR_MAIL')
  })

  it('tells the customer about a possible charge and does not try again by itself', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    const input = { ...ref, source: { instruction: '好的' } } as const
    bench.model.answer = () => ({ kind: 'unknown', reason: 'other' })
    const failed = await bench.service.draftReply(input)
    expect(failed).toMatchObject({ ok: false, error: { code: 'RESULT_UNKNOWN', customerMessage: expect.stringContaining('可能已扣费') as string } })
    expect(bench.model.calls).toHaveLength(2)
    for (const [reason, code] of [['insufficient-balance', 'INSUFFICIENT_BALANCE'], ['unavailable', 'MODEL_UNAVAILABLE'], ['other', 'MODEL_BUSY']] as const) {
      bench.model.answer = () => ({ kind: 'rejected', reason })
      expect(codeOf(await bench.service.draftReply(input))).toBe(code)
    }
    bench.model.answer = () => '不是约定的格式'
    expect(codeOf(await bench.service.draftReply(input))).toBe('INVALID_AI_RESULT')
  })

  it('says so first when the app was closed in the middle of a draft', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    const input = { ...ref, source: { instruction: '好的' } } as const
    bench.model.answer = () => 'hang'
    const pending = bench.service.draftReply(input)
    await bench.until(() => bench.model.calls.length === 2)
    await bench.service.dispose()
    expect(codeOf(await pending)).toBe('ACCOUNT_SWITCHED')
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(codeOf(await reopened.service.draftReply(input))).toBe('RESULT_UNKNOWN')
    expect(reopened.model.calls).toEqual([])
    expect(codeOf(await reopened.service.draftReply(input))).toBe('ok')
    expect(reopened.model.calls).toHaveLength(1)
  })
})

describe('changing a mail', () => {
  it.each([
    { target: 'history', important: true },
    { target: 'history', important: false },
    { target: 'report', important: true },
    { target: 'profile', important: false },
  ])('keeps the sender list and the mail together when setting important=$important fails in $target', async ({ target, important }) => {
    const bench = await createConnected(1)
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    if (!important) unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'important-sender', important: true } }))
    const before = await bench.latest()
    const { files } = bench.disk
    const saved = new Map(files)
    const write = files.set.bind(files)
    files.set = (name, data) => {
      if (target === 'report' ? name.includes('/reports/') : name.endsWith(`/${target}`)) {
        files.set = write
        throw new Error('write failed')
      }
      return write(name, data)
    }
    const result = await bench.service.changeMail({ ...ref, change: { kind: 'important-sender', important } })
    expect(codeOf(result)).toBe('SERVER_ERROR')
    expect(await bench.latest()).toEqual(before)
    expectUnchangedFiles(files, saved)
    arrive(bench, 9)
    expect((await bench.runNow()).items[0]).toMatchObject({ subject: '茶杯 9', importantSender: !important })
  })

  it('moves it between groups without counting it twice', async () => {
    const bench = await createConnected(1)
    bench.model.answer = () => '读不懂'
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    const moved = unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'bucket', bucket: 'due' } }))
    expect(moved.items.map(({ bucket }) => bucket)).toEqual(['due'])
    expect(moved.receivedCount).toBe(1)
    expect(unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'bucket', bucket: null } })).items[0]!.bucket).toBe('other')
    expect(bench.servers.qq.forbidden).toEqual([])
  })

  it('remembers an important sender for mail that comes later', async () => {
    const bench = await createConnected(1)
    bench.model.answer = ({ mails }) => digestAnswer(mails, () => ({ category: 'other' }))
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    expect(unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'important-sender', important: true } })).items[0]).toMatchObject({ bucket: 'reply', importantSender: true })
    arrive(bench, 9)
    expect((await bench.runNow()).items[0]).toMatchObject({ subject: '茶杯 9', bucket: 'reply', importantSender: true })
    const later = await mailOf(bench, '茶杯 9')
    unwrap(await bench.service.changeMail({ ...later.ref, change: { kind: 'important-sender', important: false } }))
    arrive(bench, 10, {}, 0)
    expect((await bench.runNow()).items[0]).toMatchObject({ subject: '茶杯 10', bucket: 'other', importantSender: false })
  })
})

describe('reminders', () => {
  /** 第 10 天到期。 */
  async function createWithDeadline(deadline = '1 月 2 日前') {
    const bench = await createConnected(0)
    arrive(bench, 1, { subject: '续费', text: `请在${deadline}完成续费。` })
    bench.model.answer = ({ mails }) => digestAnswer(mails, () => ({ category: 'due', summary: '域名续费', quote: `请在${deadline}完成续费`, deadline }))
    await bench.accept()
    return { bench, ...await mailOf(bench, '续费') }
  }

  async function schedulePair(earlier: string, later: string) {
    const bench = await createConnected(0)
    arrive(bench, 1, { subject: '旧订单', text: `请在${earlier}完成付款。` })
    arrive(bench, 2, { subject: '新订单', text: `请在${later}完成付款。` })
    bench.model.answer = ({ mails }) => digestAnswer(mails, ({ subject }) => {
      const deadline = subject === '旧订单' ? earlier : later
      return { category: 'due', deadline, quote: `请在${deadline}完成付款` }
    })
    await bench.accept()
    const old = await mailOf(bench, '旧订单')
    const current = await mailOf(bench, '新订单')
    for (const { ref } of [old, current]) unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    await bench.service.dispose()
    return { disk: bench.disk, reminderId: current.ref.mailId }
  }

  it.each([
    { earlier: '12 月 26 日前', later: '12 月 29 日前', dueDate: '2026-12-29', start: new Date(2026, 11, 29, 9) },
    { earlier: '12 月 29 日前', later: '1 月 2 日前', dueDate: '2027-01-02', start: new Date(2027, 0, 1, 9) },
  ])('does not let an expired reminder block short visits near $dueDate', async ({ earlier, later, dueDate, start }) => {
    const { disk, reminderId } = await schedulePair(earlier, later)
    for (const hours of [0, 6, 24, 30, 48]) {
      const visit = await createMailBench({ disk, now: new Date(start.getTime() + hours * HOUR) })
      expect(visit.notices).toEqual(hours === 0 ? [{ reminderId, dueDate }] : [])
      visit.service.wake()
      visit.service.resumed()
      await visit.advance(2 * 60_000)
      expect(visit.notices).toHaveLength(hours === 0 ? 1 : 0)
      await visit.service.dispose()
    }
  })

  it('catches up before midnight even while an older reminder awaits clock confirmation', async () => {
    const { disk, reminderId } = await schedulePair('12 月 29 日前', '1 月 2 日前')
    const visit = await createMailBench({ disk, now: new Date(2027, 0, 2, 23, 59) })
    expect(visit.notices).toEqual([{ reminderId, dueDate: '2027-01-02' }])
    await visit.advance(6 * 60_000)
    await visit.service.dispose()
    const next = await createMailBench({ disk, now: visit.clock })
    expect(visit.notices).toHaveLength(1)
    expect(next.notices).toEqual([])
    await next.service.dispose()
  })

  it('preserves a reminder on restart one day past its deadline after a 33-day jump', async () => {
    const { bench, ref } = await createWithDeadline('1 月 24 日前')
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    await bench.service.dispose()
    const { disk } = bench
    const wrong = await createMailBench({ disk, now: new Date(2027, 0, 25, 9) })
    await wrong.advance(10_000)
    wrong.clock = bench.clock
    wrong.service.wake()
    await wrong.settle()
    expect(wrong.notices).toEqual([])
    await wrong.service.dispose()
    const right = await createMailBench({ disk, now: new Date(2027, 0, 23, 9) })
    right.service.wake()
    right.service.resumed()
    await right.settle()
    expect(right.notices).toEqual([{ reminderId: ref.mailId, dueDate: '2027-01-24' }])
    await right.service.dispose()
    const last = await createMailBench({ disk, now: new Date(2027, 0, 24, 9) })
    expect(last.notices).toEqual([])
    await last.service.dispose()
  })

  it('only advances the saved reminder date after checking the clock and clears a stable expiry', async () => {
    const { bench, ref } = await createWithDeadline()
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    const { disk } = bench
    const saved = () => [...disk.files].find(([name]) => name.endsWith('/reminders'))?.[1]
    expect(saved()).toContain('"checkedOn":"2026-12-23"')
    await bench.advance(DAY)
    expect(saved()).toContain('"checkedOn":"2026-12-24"')
    await bench.service.dispose()
    const timer = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      const visit = await createMailBench({ disk, now: new Date(2027, 0, 3, 7) })
      timer.mockReturnValue(299_999)
      visit.service.wake()
      await visit.settle()
      expect(saved()).toContain('"checkedOn":"2026-12-24"')
      timer.mockReturnValue(300_000)
      await visit.advance(5 * 60_000)
      expect(saved()).toBeUndefined()
      expect(visit.notices).toEqual([])
      await visit.service.dispose()
    } finally {
      timer.mockRestore()
    }
  })

  it('keeps undated legacy records until the clock settles without delaying a due notification', async () => {
    const { disk, reminderId } = await schedulePair('12 月 29 日前', '1 月 2 日前')
    const key = [...disk.files.keys()].find((name) => name.endsWith('/reminders'))!
    const { reminders } = JSON.parse(disk.files.get(key)!) as { reminders: { checkedOn?: string; dueDate: string }[] }
    for (const item of reminders) delete item.checkedOn
    disk.files.set(key, JSON.stringify({ reminders }))
    const visit = await createMailBench({ disk, now: new Date(2027, 0, 1, 10) })
    expect(visit.notices).toEqual([{ reminderId, dueDate: '2027-01-02' }])
    expect(disk.files.get(key)).toContain('2026-12-29')
    expect(disk.files.get(key)).not.toContain('2027-01-02')
    await visit.service.dispose()
  })

  it('is not offered when the deadline is too close or unclear', async () => {
    for (const deadline of ['今天', '明天', '月中', '周二']) {
      const { bench, ref, mail } = await createWithDeadline(deadline)
      if (deadline === '周二') {
        expect(mail.reminder).toBe('off')
        continue
      }
      expect(mail.reminder, deadline).toBe('unavailable')
      expect(codeOf(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))).toBe('NOT_AVAILABLE_FOR_MAIL')
    }
  })

  it.each(['open', 'left', 'renewed'])('scopes the reminder view to the current page and session: %s', async (view) => {
    const { bench, ref } = await createWithDeadline('12 月 26 日前')
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    unwrap(await bench.service.getState({ viewingMail: true }))
    if (view === 'left') unwrap(await bench.service.getState({ viewingMail: false }))
    if (view === 'renewed') await bench.service.switchAccount({ ...leaseA, sessionRevision: 2 })
    // Bot 和应用中心也会读现状，不应改变提醒该不该弹。
    unwrap(await bench.service.getState())
    await bench.advance(2 * DAY)
    expect(bench.noticeViews).toEqual([view === 'open'])
    expect(bench.events.filter(({ type }) => type === 'reminder')).toHaveLength(1)
    await bench.service.dispose()
  })

  it('keeps an unopened due reminder for its owner after a restart without notifying twice', async () => {
    const { bench, ref } = await createWithDeadline('12 月 26 日前')
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    bench.servers.qq.options.mails = []
    await bench.advance(2 * DAY)
    expect(bench.notices).toEqual([{ reminderId: ref.mailId, dueDate: '2026-12-26' }])
    await bench.service.dispose()

    const visit = await createMailBench({ disk: bench.disk, now: bench.clock })
    const { service } = visit
    const expected = [{ reminderId: ref.mailId, summary: '域名续费', dueDate: '2026-12-26', mail: ref }]
    expect(unwrap(await service.getState()).reminders).toEqual(expected)
    const notices = () => service.readNotices().then(buildMailMessages)
    const reported = (await notices()).filter(({ title }) => title === '邮件提醒')
    expect(reported).toMatchObject([{ target: { kind: 'page', page: 'mail' }, detail: expect.stringContaining('12 月 26 日') }])
    expect(JSON.stringify(await service.readNotices())).not.toContain('域名续费')
    await service.switchAccount(leaseB)
    await visit.settle()
    expect(unwrap(await service.getState()).reminders).toEqual([])
    expect(await notices()).toEqual([])
    await service.switchAccount({ ...leaseA, sessionRevision: 3 })
    await visit.settle()
    expect(unwrap(await service.getState()).reminders).toEqual(expected)
    expect((await notices()).filter(({ title }) => title === '邮件提醒')).toEqual(reported)
    expect(visit.notices).toEqual([])
    unwrap(await service.readMail(ref))
    await service.dispose()
    const opened = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await opened.service.getState()).reminders).toEqual([])
    expect(opened.notices).toEqual([])
    await opened.service.dispose()
  })

  it('does not publish a due reminder until saved, and recovers it even without its report', async () => {
    const { bench, ref, mail } = await createWithDeadline()
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    bench.servers.qq.options.mails = []
    await bench.advance(9 * DAY - HOUR)
    bench.disk.isBroken = true
    await bench.advance(HOUR)
    expect(bench.notices).toEqual([])
    expect(unwrap(await bench.service.getState()).reminders).toEqual([])
    expect(buildMailMessages(await bench.service.readNotices()).some(({ title }) => title === '邮件提醒')).toBe(false)
    bench.disk.isBroken = false
    bench.service.wake()
    bench.service.resumed()
    await bench.settle()
    expect(bench.notices).toHaveLength(1)
    await bench.service.dispose()
    const visit = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await visit.service.getState()).reminders).toEqual([{ reminderId: ref.mailId, summary: '域名续费', dueDate: '2027-01-02', mail: null }])
    expect(visit.notices).toEqual([])
    unwrap(await visit.service.disconnectMailbox({ mailboxId: mail.mailboxId }))
    await visit.service.dispose()
    const again = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await again.service.getState()).reminders).toEqual([])
    expect(buildMailMessages(await again.service.readNotices())).toEqual([])
    expect(diskText(again)).not.toContain('域名续费')
    await again.service.dispose()
  })

  it('only clears the confirmed reminder after the original report is gone', async () => {
    const { disk, reminderId } = await schedulePair('1 月 2 日前', '1 月 2 日前')
    const visit = await createMailBench({ disk, now: new Date(2026, 11, 23, 10) })
    await visit.advance(9 * DAY)
    const state = unwrap(await visit.service.getState({ viewingMail: true }))
    expect(state.reminders.map(({ mail }) => mail)).toEqual([null, null])
    const expected = state.reminders.filter((item) => item.reminderId !== reminderId)
    expect(unwrap(await visit.service.getState({ seenReminderId: reminderId })).reminders).toEqual(expected)
    await visit.service.dispose()
    const after = await createMailBench({ disk, now: visit.clock })
    expect(unwrap(await after.service.getState()).reminders).toEqual(expected)
    expect(after.notices).toEqual([])
    await after.service.dispose()
  })

  it('deduplicates both files left by an interrupted handover and keeps the other mailbox', async () => {
    const bench = await createConnected(1)
    await bench.connect('netease')
    bench.servers.netease.options.mails = [mailFrom(2, new Date(bench.clock.getTime() - HOUR))]
    bench.model.answer = ({ mails }) => digestAnswer(mails, () => ({ category: 'due', deadline: '周五下班前' }))
    const report = await bench.accept()
    expect(report.items).toHaveLength(2)
    for (const { mailId } of report.items) {
      unwrap(await bench.service.changeMail({ reportId: report.reportId, mailId, change: { kind: 'reminder', on: true } }))
    }
    const pending = [...bench.disk.files].find(([name]) => name.endsWith('/reminders'))!
    await bench.advance(DAY)
    expect(bench.notices).toHaveLength(2)
    await bench.service.dispose()
    // 已存到达记录，但移除待提醒列表以前退出。
    bench.disk.files.set(...pending)
    const visit = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(visit.notices).toEqual([])
    expect(bench.disk.files.has(pending[0])).toBe(false)
    expect(unwrap(await visit.service.getState()).reminders).toHaveLength(2)
    const [first, second] = report.items
    const state = unwrap(await visit.service.disconnectMailbox({ mailboxId: first!.mailboxId }))
    expect(state.reminders).toMatchObject([{ reminderId: second!.mailId }])
    await visit.service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await reopened.service.getState()).reminders).toEqual(state.reminders)
    expect(reopened.notices).toEqual([])
    await reopened.service.dispose()
  })

  it('outlives the report, reminds once and is gone', async () => {
    const { bench, ref } = await createWithDeadline()
    expect(unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } })).items[0]!.reminder).toBe('on')
    bench.servers.qq.options.mails = []
    // 1 月 1 日早上八点以前。
    await bench.advance(9 * DAY - 2 * HOUR)
    expect(codeOf(await bench.service.getReport({ reportId: ref.reportId }))).toBe('REPORT_NOT_FOUND')
    expect(bench.notices).toEqual([])
    await bench.advance(3 * HOUR)
    // 系统通知里没有信的内容，内容只在软件里显示。
    expect(bench.notices).toEqual([{ reminderId: ref.mailId, dueDate: '2027-01-02' }])
    const reminder = { reminderId: ref.mailId, summary: '域名续费', dueDate: '2027-01-02', mail: null }
    expect(bench.events.filter(({ type }) => type === 'reminder')).toEqual([{ type: 'reminder', sessionRevision: 1, reminder }])
    expect(unwrap(await bench.service.getState()).reminders).toEqual([reminder])
    await bench.advance(3 * DAY)
    expect(bench.notices).toHaveLength(1)
    expect([...bench.disk.files.keys()].filter((name) => name.endsWith('reminders'))).toEqual([])
  })

  it.each([false, true])('protects reminders during a temporary date jump even without the report, restart: %s', async (restart) => {
    const { bench, ref } = await createWithDeadline()
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    bench.servers.qq.options.mails = []
    await bench.advance(8 * DAY)
    expect(codeOf(await bench.service.getReport({ reportId: ref.reportId }))).toBe('REPORT_NOT_FOUND')
    const future = new Date(2030, 0, 1, 12)
    if (restart) await bench.service.dispose()
    const current = restart ? await createMailBench({ disk: bench.disk, servers: bench.servers, now: future }) : bench
    current.clock = future
    current.service.wake()
    current.service.resumed()
    await current.settle()
    expect(current.notices).toEqual([])
    expect([...current.disk.files.keys()].some((name) => name.endsWith('/reminders'))).toBe(true)
    await current.service.dispose()
    const corrected = await createMailBench({ disk: bench.disk, servers: bench.servers, now: new Date(2027, 0, 1, 9) })
    corrected.service.wake()
    await corrected.settle()
    expect(corrected.notices).toEqual([{ reminderId: ref.mailId, dueDate: '2027-01-02' }])
  })

  it('waits for a stable heartbeat before expiring reminders after a large jump', async () => {
    const { bench, ref } = await createWithDeadline()
    unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    const timer = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      bench.clock = new Date(2030, 0, 1)
      bench.service.wake()
      await bench.settle()
      timer.mockReturnValue(300_000)
      bench.clock = new Date(2031, 0, 1)
      bench.service.wake()
      await bench.settle()
      const kept = () => [...bench.disk.files.keys()].some((name) => name.endsWith('/reminders'))
      expect(kept()).toBe(true)
      timer.mockReturnValue(600_000)
      bench.service.wake()
      await bench.settle()
      expect(kept()).toBe(false)
      expect(bench.notices).toEqual([])
    } finally {
      timer.mockRestore()
    }
  })

  it('catches up on the last day but not after it', async () => {
    for (const [day, count] of [[2, 1], [3, 0]] as const) {
      const { bench, ref } = await createWithDeadline()
      unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
      await bench.service.dispose()
      const reopened = await createMailBench({ disk: bench.disk, now: new Date(2027, 0, day, 7, 0), servers: bench.servers })
      await reopened.settle()
      expect(reopened.notices).toHaveLength(count)
      // 确认实际记录是否还在，不依赖摘要是不是最后一个字段。
      const hasReminder = () => [...reopened.disk.files.keys()].some((name) => name.endsWith('/reminders'))
      expect(hasReminder()).toBe(day === 3)
      if (day === 3) {
        const timer = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 300_000)
        try {
          await reopened.advance(5 * 60_000)
          expect(reopened.notices).toEqual([])
          expect(hasReminder()).toBe(false)
        } finally {
          timer.mockRestore()
        }
      }
      expect(diskText(reopened)).not.toContain('"summary":"域名续费"}')
      await reopened.service.dispose()
    }
  })

  it.each(['reminders', 'inbox'])('leaves the mail and reminder unchanged if marking done cannot clear %s', async (target) => {
    const { bench, ref } = await createWithDeadline('12 月 26 日前')
    const { service, disk: { files } } = bench
    unwrap(await service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    if (target === 'inbox') {
      bench.servers.qq.options.mails = []
      await bench.advance(2 * DAY)
    }
    const report = unwrap(await service.getReport(ref))
    const { reminders } = unwrap(await service.getState())
    const saved = new Map(files)
    const remove = files.delete.bind(files)
    files.delete = (name) => {
      if (name.endsWith(`/${target}`)) throw new Error('delete failed')
      return remove(name)
    }
    const eventCount = bench.events.length
    expect(codeOf(await service.changeMail({ ...ref, change: { kind: 'done', done: true } }))).toBe('SERVER_ERROR')
    expect(bench.events).toHaveLength(eventCount)
    expect(unwrap(await service.getReport(ref))).toEqual(report)
    expect(unwrap(await service.getState()).reminders).toEqual(reminders)
    expectUnchangedFiles(files, saved)
    files.delete = remove
    await service.dispose()
    const reopened = await createMailBench({ disk: bench.disk, now: bench.clock })
    expect(unwrap(await reopened.service.getReport(ref))).toEqual(report)
    expect(unwrap(await reopened.service.getState()).reminders).toEqual(reminders)
  })

  it('rolls back a failed click before applying the next queued change to the same mail', async () => {
    const { bench, ref } = await createWithDeadline()
    const { service, disk: { files } } = bench
    unwrap(await service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    const remove = files.delete.bind(files)
    files.delete = (name) => {
      if (name.endsWith('/reminders')) throw new Error('delete failed')
      return remove(name)
    }
    const [failed, kept] = await Promise.all([
      service.changeMail({ ...ref, change: { kind: 'done', done: true } }),
      service.changeMail({ ...ref, change: { kind: 'bucket', bucket: 'other' } }),
    ])
    expect(codeOf(failed)).toBe('SERVER_ERROR')
    expect(unwrap(kept).items[0]).toMatchObject({ done: false, reminder: 'on', bucket: 'other' })
    await service.switchAccount(leaseB)
    expect(unwrap(await service.getState()).reports).toEqual([])
    await service.switchAccount({ ...leaseA, sessionRevision: 3 })
    expect(await bench.latest()).toEqual(unwrap(kept))
  })

  it('finishes restoring the original account before switching during a failed write', async () => {
    const { bench, ref } = await createWithDeadline()
    const { service, disk: { files } } = bench
    const before = unwrap(await service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    const saved = new Map(files)
    const remove = files.delete.bind(files)
    let switching: Promise<void> | undefined
    files.delete = (name) => {
      if (name.endsWith('/reminders')) {
        switching = service.switchAccount(leaseB)
        throw new Error('delete failed')
      }
      return remove(name)
    }
    expect(codeOf(await service.changeMail({ ...ref, change: { kind: 'done', done: true } }))).toBe('ACCOUNT_SWITCHED')
    await switching
    expect(unwrap(await service.getState()).reports).toEqual([])
    expectUnchangedFiles(files, saved)
    await service.switchAccount({ ...leaseA, sessionRevision: 3 })
    expect(await bench.latest()).toEqual(before)
  })

  it('reports incomplete recovery without exposing storage details and keeps restoring other files', async () => {
    const { bench, ref } = await createWithDeadline()
    const { service, disk: { files } } = bench
    const before = unwrap(await service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    const saved = new Map(files)
    const remove = files.delete.bind(files)
    const write = files.set.bind(files)
    files.delete = (name) => {
      if (name.endsWith('/reminders')) {
        files.set = (path, data) => {
          if (path.includes('/reports/')) throw new Error('private details')
          return write(path, data)
        }
        throw new Error('delete failed')
      }
      return remove(name)
    }
    const result = await service.changeMail({ ...ref, change: { kind: 'done', done: true } })
    expect(result).toMatchObject({ ok: false, error: { code: 'SERVER_ERROR', customerMessage: expect.stringContaining('未能恢复') } })
    expect(bench.errors.map(String).join()).not.toContain('private details')
    expect(await bench.latest()).toEqual(before)
    const history = [...saved.keys()].find((path) => path.endsWith('/history'))!
    expect(files.get(history) === saved.get(history)).toBe(true)
  })

  it('keeps both copies after a failed cancellation during an interrupted reminder handover', async () => {
    const { bench, ref } = await createWithDeadline('12 月 26 日前')
    const { service, disk: { files } } = bench
    unwrap(await service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
    bench.servers.qq.options.mails = []
    const remove = files.delete.bind(files)
    let blocked = '/reminders'
    files.delete = (name) => {
      if (name.endsWith(blocked)) throw new Error('delete failed')
      return remove(name)
    }
    await bench.advance(2 * DAY)
    expect(unwrap(await service.getState()).reminders).toHaveLength(1)
    expect(unwrap(await service.getReport(ref)).items[0]!.reminder).toBe('on')
    const saved = new Map(files)
    blocked = '/inbox'
    expect(codeOf(await service.changeMail({ ...ref, change: { kind: 'reminder', on: false } }))).toBe('SERVER_ERROR')
    expect(unwrap(await service.getReport(ref)).items[0]!.reminder).toBe('on')
    expect(unwrap(await service.getState()).reminders).toHaveLength(1)
    expectUnchangedFiles(files, saved)
  })

  it('goes away when the mail is done, the reminder is cancelled or the mailbox is gone', async () => {
    for (const cancel of ['done', 'off', 'disconnect']) {
      const { bench, ref, mail } = await createWithDeadline()
      unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: true } }))
      if (cancel === 'done') unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'done', done: true } }))
      if (cancel === 'off') unwrap(await bench.service.changeMail({ ...ref, change: { kind: 'reminder', on: false } }))
      if (cancel === 'disconnect') unwrap(await bench.service.disconnectMailbox({ mailboxId: mail.mailboxId }))
      expect([...bench.disk.files.keys()].some((name) => name.endsWith('reminders')), cancel).toBe(false)
      await bench.advance(11 * DAY)
      expect(bench.notices, cancel).toEqual([])
    }
  })
})

describe('disconnecting and switching accounts', () => {
  it('stops at once and leaves nothing of the mailbox behind', async () => {
    const bench = await createConnected()
    bench.model.answer = () => 'hang'
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))
    await bench.until(() => bench.model.calls.length === 1)
    const [{ mailboxId } = { mailboxId: '' }] = unwrap(await bench.service.getState()).mailboxes
    expect(unwrap(await bench.service.disconnectMailbox({ mailboxId }))).toMatchObject({ mailboxes: [], reports: [], enabled: false, nextRunAt: null })
    await bench.settle()
    expect(bench.service.countRunning()).toBe(0)
    for (const secret of [credential, addressOf.qq, 'chen@example.test', '茶杯']) expect(diskText(bench)).not.toContain(secret)
    const connections = bench.servers.qq.hosts.length
    await bench.advance(2 * DAY)
    expect(bench.servers.qq.hosts).toHaveLength(connections)
    expect(codeOf(await bench.service.disconnectMailbox({ mailboxId }))).toBe('MAILBOX_NOT_FOUND')
  })

  it('keeps the other mailbox and its mail', async () => {
    const bench = await createConnected()
    const netease = await bench.connect('netease')
    bench.servers.netease.options.mails = [mailFrom(1, bench.clock, { subject: '网易的信' })]
    bench.clock = new Date(bench.clock.getTime() + 60_000)
    await bench.accept()
    const { mailboxes } = unwrap(await bench.service.getState())
    const state = unwrap(await bench.service.disconnectMailbox({ mailboxId: mailboxes.find(({ mailboxId }) => mailboxId !== netease)!.mailboxId }))
    expect(state).toMatchObject({ enabled: true, mailboxes: [{ mailboxId: netease }] })
    expect((await bench.latest()).items.map(({ subject }) => subject)).toEqual(['网易的信'])
    expect(diskText(bench)).not.toContain('茶杯')
  })

  it('removes the mail of a mailbox that leaves in the middle of a run, and the other one goes on', async () => {
    for (const hasOther of [false, true]) {
      const bench = await createConnected()
      const netease = await bench.connect('netease')
      if (hasOther) bench.servers.netease.options.mails = [mailFrom(1, new Date(bench.clock.getTime() - HOUR), { subject: '网易的信' })]
      bench.model.answer = () => 'hang'
      unwrap(await bench.service.acceptAndStart({ clientRequestId: nextRequestId(), aiFamily: 'deepseek' }))
      await bench.until(() => bench.model.calls.length === 1)
      const leaving = unwrap(await bench.service.getState()).mailboxes.find(({ mailboxId }) => mailboxId !== netease)!
      const [running] = unwrap(await bench.service.disconnectMailbox({ mailboxId: leaving.mailboxId })).reports
      const subjects = hasOther ? ['网易的信'] : []
      expect(unwrap(await bench.service.getReport({ reportId: running!.reportId })).items.map(({ subject }) => subject), String(hasOther)).toEqual(subjects)
      expect(diskText(bench), String(hasOther)).not.toContain('茶杯')
      await bench.settle()
      expect(bench.service.countRunning()).toBe(0)
      expect(diskText(bench), String(hasOther)).not.toContain('茶杯')
      expect(await bench.latest()).toMatchObject(hasOther ? { status: 'result-unknown', receivedCount: 1 } : { status: 'ready', receivedCount: 0, rerun: { kind: 'none' } })
      // 留下的那个邮箱接着用。
      bench.model.answer = answerNormally
      bench.servers.netease.options.mails.push(mailFrom(2, bench.clock, { subject: '网易的新信' }))
      bench.clock = new Date(bench.clock.getTime() + 60_000)
      expect((await bench.runNow()).items.map(({ subject }) => subject)).toEqual(['网易的新信', ...subjects])
      expect(bench.model.calls.at(-1)!.mails.map(({ subject }) => subject)).toEqual(['网易的新信'])
    }
  })

  it('analyses the last 24 hours again once a mailbox was disconnected and added back, as the connect page says', async () => {
    for (const hasOther of [false, true]) {
      const bench = await createConnected()
      if (hasOther) await bench.connect('netease')
      await bench.accept()
      const { mailboxId } = unwrap(await bench.service.getState()).mailboxes.find(({ providerId }) => providerId === 'qq')!
      unwrap(await bench.service.disconnectMailbox({ mailboxId }))
      await bench.connect()
      // 连上本身不花钱，花在接下来的那次整理。
      expect(bench.model.calls).toHaveLength(1)
      await (hasOther ? bench.runNow() : bench.accept())
      expect(bench.model.calls.map(({ mails }) => mails.map(({ subject }) => subject)), String(hasOther)).toEqual([['茶杯 1', '茶杯 2'], ['茶杯 1', '茶杯 2']])
    }
  })

  it('never analyses the same mail again after a lost connection, a new sign-in, another model or a new password', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.servers.qq.options.greeting = '* BYE'
    await bench.runNow()
    bench.servers.qq.options.greeting = '* OK'
    await bench.runNow()
    await bench.service.switchAccount({ ...leaseA, sessionRevision: 9 })
    await bench.runNow()
    await bench.service.switchAccount(null)
    await bench.service.switchAccount({ ...leaseA, sessionRevision: 10 })
    await bench.runNow()
    const { settings, mailboxes } = unwrap(await bench.service.getState())
    unwrap(await bench.service.updateSettings({ expectedRevision: settings.revision, aiFamily: 'claude' }))
    await bench.runNow()
    bench.servers.qq.options.credential = 'changedchangedxx'
    await bench.runNow()
    expect(unwrap(await bench.service.getState()).mailboxes[0]!.health).toBe('credential-invalid')
    unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential: 'changedchangedxx', mailboxId: mailboxes[0]!.mailboxId }))
    await bench.settle()
    expect((await bench.runNow()).receivedCount).toBe(2)
    expect(bench.model.calls).toHaveLength(1)
    arrive(bench, 9)
    await bench.runNow()
    expect(bench.model.calls.slice(1).map(({ family, mails }) => [family, mails.map(({ subject }) => subject)])).toEqual([['claude', ['茶杯 9']]])
  })

  it('does not blame a mailbox that was connected again for the connection it replaced', async () => {
    for (const isRemoved of [true, false]) {
      const bench = await createConnected()
      await bench.connect('netease')
      const before = await bench.accept()
      const { mailboxId } = unwrap(await bench.service.getState()).mailboxes.find(({ providerId }) => providerId === 'qq')!
      let isStuck = true
      for (const id of ['qq', 'netease'] as const) bench.servers[id].options.answer = (command) => isStuck && command === 'UID SEARCH' ? 'silent' : undefined
      unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
      await bench.until(() => (['qq', 'netease'] as const).every((id) => bench.servers[id].commands.at(-1)?.includes('SEARCH')))
      isStuck = false
      if (isRemoved) unwrap(await bench.service.disconnectMailbox({ mailboxId }))
      unwrap(await bench.service.connectMailbox({ providerId: 'qq', address: addressOf.qq, credential, ...(isRemoved ? {} : { mailboxId }) }))
      await bench.advance(60_000)
      expect(bench.service.countRunning()).toBe(0)
      const { mailboxes } = unwrap(await bench.service.getState())
      expect(new Map(mailboxes.map(({ providerId, health }) => [providerId, health]))).toEqual(new Map([['qq', 'ok'], ['netease', 'unreachable']]))
      expect((await bench.runNow()).receivedCount).toBe(before.receivedCount)
    }
  })

  it('shows the next account nothing and gives the first one its own back', async () => {
    const bench = await createConnected()
    const report = await bench.accept()
    await bench.service.switchAccount(leaseB)
    expect(unwrap(await bench.service.getState())).toMatchObject({ mailboxes: [], reports: [], enabled: false })
    expect(codeOf(await bench.service.getReport({ reportId: report.reportId }))).toBe('REPORT_NOT_FOUND')
    await bench.advance(DAY)
    expect(bench.model.calls).toHaveLength(1)
    await bench.service.switchAccount(leaseA)
    expect(unwrap(await bench.service.getReport({ reportId: report.reportId })).receivedCount).toBe(2)
    await bench.service.switchAccount(null)
    expect(codeOf(await bench.service.getState())).toBe('UNAUTHENTICATED')
  })

  it('writes and tells nothing after the account changed in the middle', async () => {
    const bench = await createConnected()
    bench.model.answer = () => 'hang'
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))
    await bench.until(() => bench.model.calls.length === 1)
    const files = [...bench.disk.files.keys()]
    await bench.service.switchAccount(leaseB)
    bench.events.length = 0
    await bench.settle()
    expect(bench.events.filter((event) => event.sessionRevision !== leaseB.sessionRevision)).toEqual([])
    expect([...bench.disk.files.keys()]).toEqual(files)
    expect(bench.errors).toEqual([])
    await bench.service.switchAccount(leaseA)
    expect((await bench.latest()).status).toBe('result-unknown')
  })

  it('keeps memory-only data for the same person when the switch did not happen', async () => {
    const bench = await createConnected(2, { disk: { ...createFakeDisk(), isEncrypted: false } })
    const report = await bench.accept()
    // 输错了密码：先停下，再回到同一个人。
    void bench.service.pause()
    await bench.service.switchAccount({ ...leaseA, sessionRevision: 5 })
    expect(unwrap(await bench.service.getState())).toMatchObject({ mailboxes: [{ health: 'ok' }], enabled: true, sessionOnly: true })
    expect(await bench.latest()).toEqual(report)
    arrive(bench, 9)
    expect((await bench.runNow()).receivedCount).toBe(3)
    // 正在等模型时也一样：那一批算结果不明，不自动再发。
    arrive(bench, 10)
    bench.model.answer = () => 'hang'
    unwrap(await bench.service.runNow({ clientRequestId: nextRequestId() }))
    await bench.until(() => bench.model.calls.length === 3)
    await bench.service.pause()
    await bench.service.switchAccount(leaseA)
    expect(await bench.latest()).toMatchObject({ status: 'result-unknown', receivedCount: 4 })
    expect(bench.model.calls).toHaveLength(3)
  })

  it('does not fetch model options for a page whose session closed during the feature check', async () => {
    const bench = await createConnected()
    await bench.advance(HOUR)
    const listed = bench.model.listCount
    const reading = bench.service.getState()
    await Promise.resolve()
    await bench.service.pause()
    const result = await reading
    expect(bench.model.listCount).toBe(listed)
    expect(codeOf(result)).toBe('ACCOUNT_SWITCHED')
    expect(bench.errors).toEqual([])
  })

  it('does not reopen a queued session after a newer pause or lose its memory-only mailbox', async () => {
    const bench = await createConnected(1, { disk: { ...createFakeDisk(), isEncrypted: false } })
    await bench.service.pause()
    const listed = bench.model.listCount
    const opening = bench.service.switchAccount(leaseA)
    await bench.service.pause()
    await opening
    expect(bench.model.listCount).toBe(listed)
    expect(bench.timers.size).toBe(0)
    await bench.service.switchAccount({ ...leaseA, sessionRevision: 3 })
    expect(unwrap(await bench.service.getState()).mailboxes).toHaveLength(1)
  })

  it('does not hand a draft to the model when the session closes just before dispatch', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    bench.model.beforeHandOver = async () => { void bench.service.pause() }
    const input = { ...ref, source: { instruction: '好的' } }
    const reply = await bench.service.draftReply(input)
    expect(codeOf(reply)).toBe('ACCOUNT_SWITCHED')
    expect(bench.model.calls.map(({ kind }) => kind)).toEqual(['digest'])
    bench.model.beforeHandOver = null
    await bench.service.switchAccount({ ...leaseA, sessionRevision: 3 })
    expect(codeOf(await bench.service.draftReply(input))).toBe('ok')
    expect(bench.errors).toEqual([])
  })

  it('throws memory-only data away when the person changed or signed out', async () => {
    for (const next of [leaseB, null]) {
      const bench = await createConnected(1, { disk: { ...createFakeDisk(), isEncrypted: false } })
      await bench.accept()
      await bench.service.pause()
      await bench.service.switchAccount(next)
      if (next) expect(unwrap(await bench.service.getState())).toMatchObject({ mailboxes: [], reports: [] })
      await bench.service.pause()
      await bench.service.switchAccount(leaseA)
      expect(unwrap(await bench.service.getState())).toMatchObject({ mailboxes: [], reports: [], enabled: false })
    }
  })

  it('does not stop when the same person only renewed the login', async () => {
    const bench = await createConnected()
    let finish = (_answer: string) => { /* 等下面换掉。 */ }
    bench.model.answer = () => new Promise<string>((resolve) => { finish = resolve })
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))
    await bench.until(() => bench.model.calls.length === 1)
    await bench.service.switchAccount({ ...leaseA, sessionRevision: 9 })
    finish(digestAnswer(bench.model.calls[0]!.mails))
    await bench.settle()
    expect((await bench.latest()).status).toBe('ready')
    expect(bench.events.at(-1)!.sessionRevision).toBe(9)
  })

  it('finishes a click that came just before switching', async () => {
    const bench = await createConnected(1)
    await bench.accept()
    const { ref } = await mailOf(bench, '茶杯 1')
    const clicked = bench.service.changeMail({ ...ref, change: { kind: 'done', done: true } })
    await new Promise((resolve) => { setImmediate(resolve) })
    await bench.service.switchAccount(leaseB)
    await clicked
    await bench.service.switchAccount(leaseA)
    expect((await bench.latest()).items[0]!.done).toBe(true)
  })
})

describe('switched off by the server', () => {
  it('reads and sends nothing until it is back, then catches up', async () => {
    const bench = await createConnected()
    await bench.accept()
    bench.featureOff = '功能暂不可用，恢复后可继续使用'
    const { reportId, items } = await bench.latest()
    const results = [
      await bench.service.runNow({ clientRequestId: nextRequestId() }), await bench.service.connectMailbox({ providerId: 'netease', address: 'lin@163.com', credential }),
      await bench.service.draftReply({ reportId, mailId: items[0]!.mailId, source: { instruction: '好的' } }),
    ]
    expect(results.map(codeOf)).toEqual(['FEATURE_OFF', 'FEATURE_OFF', 'FEATURE_OFF'])
    await bench.advance(HOUR)
    arrive(bench, 9)
    await bench.advance(DAY - HOUR)
    expect(bench.model.calls).toHaveLength(1)
    bench.featureOff = null
    await bench.advance(HOUR)
    expect(bench.model.calls).toHaveLength(2)
  })

  it('tells the page when it is switched off and when it is back, and keeps old reports readable', async () => {
    const bench = await createConnected()
    await bench.accept()
    expect(unwrap(await bench.service.getState())).toMatchObject({ switchedOff: false, reports: [{ startedAt: expect.any(String), analyzedCount: expect.any(Number) }] })
    const heard: unknown[] = []
    bench.service.subscribe((event) => { if (event.type === 'state') heard.push(event.state.switchedOff) })
    bench.featureOff = '功能暂不可用'
    await bench.advance(10 * 60_000)
    expect(heard).toEqual([true])
    const { switchedOff, mailboxes, reports } = unwrap(await bench.service.getState())
    expect({ switchedOff, mailboxes: mailboxes.length, reports: reports.length }).toEqual({ switchedOff: true, mailboxes: 1, reports: 1 })
    bench.featureOff = null
    expect(unwrap(await bench.service.getState()).switchedOff).toBe(false)
  })

  it('stops a run that is waiting for the model', async () => {
    const bench = await createConnected()
    bench.model.answer = () => 'hang'
    unwrap(await bench.service.acceptAndStart({ clientRequestId: 'a', aiFamily: 'deepseek' }))
    await bench.until(() => bench.model.calls.length === 1)
    bench.featureOff = '功能暂不可用'
    await bench.advance(10 * 60_000)
    expect(bench.service.countRunning()).toBe(0)
    expect((await bench.latest()).status).toBe('result-unknown')
  })
})

describe('what is reported about failures', () => {
  it('carries no address, subject or password', async () => {
    const bench = await createConnected()
    bench.servers.qq.options.answer = (command) => command === 'UID FETCH' ? '* 1 FETCH (((\r\nOK' : undefined
    await bench.accept()
    bench.disk.isBroken = true
    await bench.service.updateSettings({ expectedRevision: 1, dailyTime: '10:00' })
    expect(bench.errors.length).toBeGreaterThan(0)
    const text = bench.errors.map((error) => error instanceof Error ? `${error.name} ${error.message}` : String(error)).join('\n')
    for (const secret of [credential, addressOf.qq, 'chen@example.test', '茶杯']) expect(text).not.toContain(secret)
  })
})

it('uses a fake mailbox only', () => {
  expect(createFakeMailbox({ mails: [], credential }).hosts).toEqual([])
})
