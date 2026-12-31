import assert from 'node:assert/strict'

// 画布接上真数据以后，做好的东西会不会丢。用的是假接口：不联网，不碰真文件夹。

/**
 * 在页面里跑。「硬盘」记在 sessionStorage 里，重新打开页面等于关掉星芒再打开：
 * 硬盘上有的还在，只在手上的就没了。
 */
function installFakeBridge() {
  if (!window.location.pathname.includes('/panels/host/')) return
  const setup = JSON.parse(window.name || '{}')
  if (setup.kind !== 'canvas-host') return
  const ok = (data) => ({ ok: true, data })
  const fail = (code, customerMessage) => ({ ok: false, error: { code, customerMessage, retryable: true } })
  const disk = JSON.parse(sessionStorage.getItem('canvas-host-disk') ?? 'null') ?? { folder: 'ready', place: 'C 盘 · 星芒AI素材', full: false, refused: false, projects: [], ...setup.disk }
  const change = (next) => { Object.assign(disk, next); sessionStorage.setItem('canvas-host-disk', JSON.stringify(disk)) }
  change({})
  const calls = []
  const listeners = { account: new Set(), window: new Set(), closeWindow: new Set(), storage: new Set(), canvas: new Set(), updates: new Set() }
  const listen = (name) => (listener) => { listeners[name].add(listener); return () => listeners[name].delete(listener) }
  const emit = (name, event) => { for (const listener of [...listeners[name]]) listener(event) }
  const quiet = () => () => undefined
  // 让读盘或导入等到按完快捷键才回来，不靠机器碰巧够慢。
  let release
  const held = new Promise((resolve) => { release = resolve })
  const record = (name, act) => async (...args) => {
    calls.push([name, ...args])
    if (disk.hold === name) await held
    return act(...args)
  }
  const capabilities = { accountKind: 'xingmang', supportsPasswordLogin: true, supportsSavedAccountSwitch: true, passwordMinLength: 8, passwordMaxLength: 20 }
  const session = (change) => ({ authenticated: true, sessionRevision: 1, pendingNewPasswordSetup: false, pendingTwoFactor: null, account: { userId: 7, username: 'demo', displayName: '示例', group: null }, capabilities, ...change })
  const folderSnapshot = () => ({ sessionRevision: 1, state: disk.folder, displayLocation: disk.folder === 'missing' ? null : disk.place, missingWorks: 0, createdByDefault: false, earlierFolder: null, progress: null, lastMove: null, waitingWorks: 0, needsReviewWorks: 0 })
  const setFolder = (next) => { change(next); emit('storage', { type: 'storage-changed', sessionRevision: 1, snapshot: folderSnapshot() }) }
  /** 主进程真去读文件夹，读不了就都是这一句。 */
  const usable = () => disk.folder === 'ready' && !disk.gone
  const onDisk = (act) => async (input) => usable() ? act(input) : fail('FOLDER_NOT_READY', '素材文件夹还不能用，请到「设置 › 数据隐私」看一下。')
  /** 盘上的读回来总要一会儿。页面这时候没了，等着读完再存的那一笔就没有了。 */
  const late = (act) => async (input) => {
    const answer = await act(input)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    return answer
  }
  const writing = (act) => onDisk(async (input) => {
    if (disk.writeFailure) return fail('WRITE_FAILED', disk.writeFailure)
    return disk.full ? fail('WRITE_FAILED', '没有存上，请看看硬盘空间，再试一次。') : act(input)
  })
  const summary = ({ projectId, name, updatedAt, document }) => ({ projectId, name, createdAt: updatedAt, updatedAt, nodeCount: document.nodes.length })
  /** 跟主进程一样按内容给，不是改过几次。 */
  const revisionOf = (document) => [...JSON.stringify(document)].reduce((sum, letter) => (sum * 31 + letter.codePointAt(0)) % 2_147_483_647, 0) + 1
  const snapshotOf = (project) => ({ ...project, revision: revisionOf(project.document) })
  const find = (projectId) => disk.projects.find((project) => project.projectId === projectId && project.place === disk.place)
  const missing = () => fail('NOT_FOUND', '没有找到这个画布，可能已经删掉了。')
  const picture = (assetId, title) => ({ assetId, kind: 'image', title, origin: 'generated', width: 320, height: 180, createdAt: new Date().toISOString() })
  const putTurn = (turn) => change({ video: { ...disk.video, turns: [...disk.video.turns.filter(({ turnId }) => turnId !== turn.turnId), turn] } })
  /** 最后那一段变成什么样，跟主进程一样整轮发一次。 */
  const settleVideo = (output) => {
    const last = disk.video.turns.at(-1)
    const turn = { ...last, outputs: [{ ...last.outputs[0], ...output }] }
    putTurn(turn)
    emit('canvas', { type: 'turn-changed', sessionRevision: 1, turn })
    return turn.outputs[0].outputId
  }
  const readModels = () => { disk.video.modelsUnread = false }
  let unsavedBoardCount = 0
  let failDrafts = () => undefined
  const draftsUnreadable = new Promise((resolve) => { failDrafts = () => resolve(fail('READ_FAILED', '没有读到')) })
  /** `draftsHeld` 时一直不回，等用例叫 failDrafts，好让那句“读不出来”在想要的时候才出现。 */
  const readDrafts = async () => disk.draftsHeld ? draftsUnreadable : ok({ owner: { siteId: 'xm', userId: 7 }, maxTextLength: 100000, drafts: [] })
  window.xingmangUi = {
    account: {
      getSession: async () => ok(session()),
      getProfile: async () => ok({ userId: 7, username: 'demo', displayName: '示例', email: null, group: null, updatedAt: new Date().toISOString() }),
      getRememberedLogin: async () => ok({ identifier: 'demo', hasStoredCredential: false }),
      listSavedAccounts: async () => ok([
        { savedAccountId: 's7', username: 'demo', displayName: '示例', isCurrent: true, sessionExpired: false },
        { savedAccountId: 's8', username: 'lin', displayName: '小林', isCurrent: false, sessionExpired: false },
      ]),
      switchSavedAccount: record('switchAccount', async () => {
        const lease = { siteId: 'xm', userId: 8, sessionRevision: 2 }
        emit('account', { type: 'account-scope-reset', sessionRevision: 2, lease })
        emit('account', { type: 'session-changed', sessionRevision: 2, session: session({ sessionRevision: 2, lease, account: { userId: 8, username: 'lin', displayName: '小林', group: null } }) })
        return ok({ switched: true })
      }),
      reauthenticate: record('reauthenticate', async ({ loginPassword }) => ok(loginPassword === 'needs-code'
        ? { status: 'two-factor-required', expiresAt: new Date(Date.now() + 300_000).toISOString(), customerMessage: '请输入验证码' }
        : { status: 'authenticated', session: session({ sessionRevision: 3 }) })),
      sendPasswordResetCode: async () => ok({}),
      resetPassword: async () => ok({ status: 'needs-two-factor' }),
      submitTwoFactorCode: async ({ twoFactorCode }) => {
        if (disk.withUpdate) return twoFactorCode === '123456'
          ? ok(session({ sessionRevision: 3 }))
          : fail('TWO_FACTOR_INVALID_CODE', '验证码不正确')
        // 临时密码登录成功的会话通知先到，设置新密码的结果却未能确认。
        signIn(true)
        return fail('PASSWORD_CHANGE_UNCONFIRMED', '未能确认新密码是否生效')
      },
      cancelTwoFactorLogin: record('cancelTwoFactorLogin', async () => ok({ cancelled: true })),
      logout: record('logout', async () => {
        emit('account', { type: 'session-changed', sessionRevision: 2, session: session({ authenticated: false, account: null, sessionRevision: 2 }) })
        return ok({ loggedOut: true, sessionRevision: 2 })
      }),
      subscribe: listen('account'),
    },
    chat: { listProviders: async () => fail('UNSUPPORTED', '没有'), getToolColumnPreferences: async () => fail('UNSUPPORTED', '没有'), listDrafts: record('listDrafts', readDrafts), saveDraft: async () => ok({ kept: true }), listProjects: async () => ok({ items: [], nextCursor: null, hasMore: false }), getConversationStatus: async () => ok({ items: [], tools: [] }), listConversations: async () => ok({ items: [], nextCursor: null }), subscribe: quiet },
    window: {
      getState: async () => ok({ platform: 'windows', maximized: false, theme: 'light' }),
      reportReady: async () => ok({ recorded: true }),
      // 设置里选的是「每次询问」。
      close: record('close', async () => {
        emit('closeWindow', { type: 'close-asked', requestId: `close-${calls.length}`, runningTaskCount: 0, unsavedBoardCount })
        return ok({ closed: true })
      }),
      subscribe: listen('window'),
    },
    billing: { getBalance: async () => fail('NETWORK_ERROR', '没有'), getCapabilities: async () => fail('NETWORK_ERROR', '没有'), subscribe: quiet },
    domains: {
      list: async () => ok({ ready: ['canvas', 'closeWindow', 'storage'], failed: [] }),
      forSession: () => ({
        canvas: {
          getOverview: async () => ok({ features: { image: true, video: Boolean(disk.video), kit: false, upscale: false, cutout: false, prompts: Boolean(disk.prompts), templates: false, assistant: Boolean(disk.prompts), classicImport: false }, folderReady: usable(), maximumNodes: 500 }),
          listPrompts: onDisk(async () => ok({ prompts: disk.prompts ?? [] })),
          setPromptFavorite: record('setPromptFavorite', writing(async ({ promptId, favorite }) => {
            change({ prompts: disk.prompts.map((item) => item.promptId === promptId ? { ...item, favorite } : item) })
            return ok(null)
          })),
          deletePrompt: record('deletePrompt', writing(async ({ promptId }) => {
            change({ prompts: disk.prompts.filter((item) => item.promptId !== promptId) })
            return ok(null)
          })),
          savePrompt: record('savePrompt', writing(async ({ afterPromptId, ...input }) => {
            const known = disk.prompts.find((item) => item.origin === 'mine' && item.text === input.text)
            if (known) return ok(known)
            const saved = { ...input, origin: 'mine', favorite: true, promptId: crypto.randomUUID() }
            const prompts = [...disk.prompts]
            prompts.splice(prompts.findIndex((item) => item.promptId === afterPromptId) + 1, 0, saved)
            change({ prompts })
            return ok(saved)
          })),
          getGenerationOptions: async () => disk.video?.modelsUnread ? fail('READ_FAILED', '没有读到能用的模型，请检查网络后再试。') : ok({ image: [], video: disk.video?.providers ?? [], ...(disk.video?.unavailable ? { videoUnavailable: disk.video.unavailable } : {}) }),
          listProjects: onDisk(async () => ok(disk.projects.filter(({ place }) => place === disk.place).map(summary).reverse())),
          listClassicProjects: async () => ok([]),
          listTurns: async ({ place }) => ok(place === 'video' ? disk.video?.turns ?? [] : []),
          generateVideo: record('generateVideo', async ({ clientRequestId, prompt, ratio, seconds, resolution, firstFrameAssetId, retryOutputId, startNew }) => {
            // 跟主进程一样：扣没扣还说不准的那一段，没说「重新生成」不收。
            const earlier = disk.video.turns.flatMap(({ outputs }) => outputs).find(({ outputId }) => outputId === retryOutputId)
            if (earlier?.charge === 'unknown' && !startNew) return fail('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。')
            const turn = {
              turnId: clientRequestId, place: 'video', createdAt: new Date().toISOString(), prompt, modelId: 'h3', modelName: 'MiniMax H3 Base', ratio, resolution, referenceAssetIds: [],
              video: { seconds, ...(firstFrameAssetId ? { firstFrameAssetId } : {}) }, outputs: [{ outputId: crypto.randomUUID(), status: 'running' }],
            }
            putTurn(turn)
            return ok(turn)
          }),
          checkOutput: record('checkOutput', async () => ok(disk.video.turns.at(-1))),
          getAssetImage: async ({ assetId }) => disk.picturesElsewhere
            ? fail('PICTURE_ELSEWHERE', '图片在原来的素材文件夹里，接上那块硬盘后再试。')
            : disk.video
              ? disk.video.gone?.includes(assetId) ? fail('NOT_FOUND', '没有找到这段视频，可能已经移走了。') : ok({ assetId, dataUrl: disk.video.cover, width: 320, height: 180, ...(assetId.startsWith('film') ? { video: { mediaUrl: disk.video.film, durationSeconds: 5 } } : {}) })
              : ok({ assetId, dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=', width: 240, height: 180 }),
          importPictures: record('importPictures', async () => ok({ assets: [picture('frame-1', '首帧图')], skipped: 0 })),
          importPictureBytes: record('importPictureBytes', async ({ name, bytes }) => disk.badPicture
            ? fail('PICTURE_UNSUPPORTED', `“${name}”打不开，请换成 PNG、JPG 或 WebP 再试。`)
            : ok({ ...picture('grabbed', name), bytes: bytes.length })),
          exportPictures: record('exportPictures', async ({ assetIds }) => ok({ saved: assetIds.length, failed: 0 })),
          listTemplates: async () => ok([]),
          listAssets: async () => ok({ assets: disk.video?.turns.flatMap(({ prompt, outputs }) => outputs.flatMap(({ assetId }) => assetId ? [{ ...picture(assetId, prompt), kind: 'video', durationSeconds: 5 }] : [])) ?? [] }),
          createProject: writing(async ({ name }) => {
            const project = { projectId: crypto.randomUUID(), place: disk.place, name: name ?? `画布 ${disk.projects.length + 1}`, updatedAt: new Date().toISOString(), document: { nodes: [], edges: [] } }
            change({ projects: [...disk.projects, project] })
            return ok(snapshotOf(project))
          }),
          openProject: record('openProject', late(onDisk(async ({ projectId }) => find(projectId) ? ok(snapshotOf(find(projectId))) : missing()))),
          renameProject: record('renameProject', writing(async ({ projectId, name }) => {
            const project = find(projectId)
            if (!project) return missing()
            const renamed = { ...project, name, updatedAt: new Date().toISOString() }
            change({ projects: disk.projects.map((other) => other === project ? renamed : other) })
            return ok({ projectId, revision: revisionOf(renamed.document), updatedAt: renamed.updatedAt })
          })),
          saveProject: writing(async ({ projectId, baseRevision, document }) => {
            const project = find(projectId)
            if (!project) return missing()
            if (revisionOf(project.document) !== baseRevision) return fail('CHANGED_ELSEWHERE', '文件夹里已经有另一份，这次没有存。')
            const saved = { ...project, updatedAt: new Date().toISOString(), document }
            change({ projects: disk.projects.map((other) => other.projectId === projectId ? saved : other) })
            return ok({ projectId, revision: revisionOf(document), updatedAt: saved.updatedAt })
          }),
          subscribe: listen('canvas'),
        },
        closeWindow: {
          confirmShown: record('confirmShown', async () => ok({ shown: true })),
          answer: record('answerClose', async () => ok({ accepted: true })),
          reportUnsaved: async ({ boardCount }) => { unsavedBoardCount = boardCount; return ok({ noted: true }) },
          subscribe: listen('closeWindow'),
        },
        storage: {
          getState: async () => disk.folderReadFails ? fail('UNAVAILABLE', '暂时读不到素材目录') : ok(folderSnapshot()),
          recheck: record('recheck', async () => { setFolder(disk.gone === 'lost' ? { folder: 'unavailable' } : {}); return ok(folderSnapshot()) }),
          listPlaces: async () => ok([{ placeId: 'place-d', displayLocation: 'D 盘 · 星芒AI素材', availableBytes: 412 * 1024 ** 3, onSystemDisk: false, syncedBy: null }]),
          browseForPlace: async () => ok(null),
          browseForExistingFolder: async () => ok(null),
          chooseFolder: record('chooseFolder', async () => {
            if (disk.refused) return fail('FOLDER_REJECTED', '素材位置或清单无法核实，请核对。')
            setFolder({ folder: 'ready', place: 'D 盘 · 星芒AI素材' })
            return ok(folderSnapshot())
          }),
          measureOlderCopies: async () => ok({ bytes: 0 }),
          subscribe: listen('storage'),
        },
      }),
    },
  }
  /**
   * 点了会花钱的画布，只给用得上的用例：`disk.paid.turns` 是早先那几次的记录，全都没查清，
   * 没说「重新生成」的一次也不收。`asks` 是说了以后还要再问几遍。指定 `board` 的用例单独模拟画布的出图结果。
   */
  const refusePaid = ({ startNew }) => {
    if (startNew && !(disk.paid.asks > 0)) return false
    if (startNew) change({ paid: { ...disk.paid, asks: disk.paid.asks - 1 } })
    return true
  }
  const paidWork = (name, placeOf, toOutputs) => record(name, async (input) => {
    const board = input.projectId && disk.paid.board
    if (board === 'interrupt-retry' && input.retryOutputId) {
      change({ paid: { ...disk.paid, board: 'fail-first' } })
      return fail('ACCOUNT_SWITCHED', '请先核对结果。')
    }
    if (!board && !disk.paid.acceptImmediately && refusePaid(input)) return fail('PREVIOUS_UNRESOLVED', '上一次的结果还没核对清楚。')
    const { clientRequestId, projectId, prompt = '', modelId, referenceAssetIds = [input.productAssetId] } = input
    const turn = { turnId: clientRequestId, place: placeOf(input), ...(projectId ? { projectId } : {}), createdAt: new Date().toISOString(), prompt, modelId, modelName: modelId, referenceAssetIds, outputs: toOutputs(input).map((output) => ({ outputId: crypto.randomUUID(), status: 'running', ...output })) }
    if (!board) return ok(turn)
    // 主进程已经记下结果。窗口在等回话时关掉，重开只能靠盘上的记录找回这次生成。
    for (const output of turn.outputs) Object.assign(output, (board === 'fail-first' || board === 'interrupt-retry') && !input.retryOutputId
      ? { status: 'failed', charge: 'not-charged' }
      : board === 'queue-retry' ? { status: 'queued' } : { status: 'done', assetId: crypto.randomUUID() })
    change({ paid: { ...disk.paid, turns: [...disk.paid.turns, turn] } })
    if (board === 'miss-once') {
      change({ paid: { ...disk.paid, missRead: true } })
      return fail('UNAVAILABLE', '请先核对结果。')
    }
    if (board === 'lose-reply') return new Promise(() => {})
    return ok(turn)
  })
  const paidCanvas = {
    getOverview: async () => ok({ features: { image: true, video: false, kit: true, upscale: false, cutout: false, prompts: true, templates: false, assistant: false, classicImport: false }, folderReady: true, maximumNodes: 500 }),
    getGenerationOptions: record('getGenerationOptions', async (input) => {
      if (disk.modelsUnread) return fail('READ_FAILED', '没有读到能用的模型，请检查网络后再试。')
      if (disk.needsPreparation && !input?.prepareForGeneration) return fail('MODEL_UNAVAILABLE', '请点「生成」准备模型。')
      return ok({ image: [{ id: 'openai', name: 'OpenAI', logo: 'openai', models: [{ id: 'gpt-image-2', name: 'GPT Image 2', resolutions: [], tasks: ['image', 'edit'] }] }], video: [] })
    }),
    listPrompts: async () => ok({
      prompts: [{ promptId: 'orange', origin: 'official', category: '商品图', title: '暖橙水果', text: '暖橙背景，橙子切片', favorite: false }],
      recovery: disk.promptRecovery,
    }),
    listTurns: async ({ place, projectId }) => {
      if (disk.paid.missRead) {
        change({ paid: { ...disk.paid, missRead: false } })
        return fail('READ_FAILED', '没有读到')
      }
      return ok(disk.paid.turns.filter((turn) => turn.place === place && turn.projectId === projectId))
    },
    importPictures: async () => ok({ assets: [{ assetId: 'product', kind: 'image', title: '商品', origin: 'imported', width: 320, height: 320, createdAt: new Date().toISOString() }], skipped: 0 }),
    ...(disk.paid?.board ? {} : { getAssetImage: async () => fail('NOT_FOUND', '没有找到这张图片。') }),
    generateImages: paidWork('generateImages', ({ projectId }) => projectId ? 'board' : 'image', ({ count }) => Array.from({ length: count }, () => ({}))),
    generateKit: paidWork('generateKit', () => 'kit', ({ items }) => items.map((kitItem) => ({ kitItem }))),
    checkOutput: record('checkOutput', async ({ turnId, outputId, projectId }) => {
      const target = disk.paid.turns.find((turn) => turn.turnId === turnId && turn.projectId === projectId)
      if (!target?.outputs.some((output) => output.outputId === outputId)) return fail('NOT_FOUND', '没有找到这一次生成。')
      const outputs = target.outputs.map((output) => output.outputId === outputId ? { outputId, status: 'done', assetId: 'recovered' } : output)
      const updated = { ...target, outputs }
      change({ paid: { ...disk.paid, turns: disk.paid.turns.map((turn) => turn === target ? updated : turn) } })
      return ok(updated)
    }),
    stopTurn: record('stopTurn', async ({ turnId, projectId, outputId }) => {
      const target = disk.paid.turns.find((turn) => turn.turnId === turnId && turn.projectId === projectId)
      if (!target?.outputs.some((output) => output.outputId === outputId)) return fail('NOT_FOUND', '没有找到这一次生成。')
      const outputs = target.outputs.map((output) => output.outputId === outputId && output.status === 'queued'
        ? { ...output, status: 'failed', charge: 'not-charged', cancelled: true }
        : output)
      const updated = { ...target, outputs }
      change({ paid: { ...disk.paid, turns: disk.paid.turns.map((turn) => turn === target ? updated : turn) } })
      emit('canvas', { type: 'turn-changed', sessionRevision: 1, turn: updated })
      return ok(updated)
    }),
  }
  if (disk.paid) {
    const { forSession } = window.xingmangUi.domains
    window.xingmangUi.domains.forSession = () => {
      const domains = forSession()
      return { ...domains, canvas: { ...domains.canvas, ...paidCanvas } }
    }
  }
  const expire = (sessionRevision = 2) => emit('account', { type: 'session-expired', sessionRevision, notice: { expiredUserId: 7, identifierHint: 'demo', reason: 'sessionExpired', customerMessage: '登录已过期' } })
  /** 在登录页登好了，还是原来那个人。 */
  const signIn = (pendingNewPasswordSetup = false) => emit('account', { type: 'session-changed', sessionRevision: 3, session: session({ sessionRevision: 3, pendingNewPasswordSetup }) })
  const requestHome = () => emit('window', { type: 'page-requested', page: 'home' })
  const turnChanged = (turn) => emit('canvas', { type: 'turn-changed', sessionRevision: 1, turn })
  window.fakeHost = { calls, change, setFolder, expire, signIn, requestHome, failDrafts, settleVideo, readModels, turnChanged, release }
  if (disk.withUpdate) {
    let snapshot = { currentVersion: '1.0.0', required: true, releases: [], needsSystemInstaller: false, installNote: null, state: { status: 'current' } }
    window.fakeHost.requireUpdate = (version) => {
      snapshot = { ...snapshot, state: { status: 'ready', version } }
      emit('updates', { type: 'update-changed', snapshot })
    }
    const { list, forSession } = window.xingmangUi.domains
    window.xingmangUi.domains.list = async () => ok({ ready: [...(await list()).data.ready, 'updates'], failed: [] })
    window.xingmangUi.domains.forSession = (revision) => {
      const domains = forSession()
      return {
        ...domains,
        canvas: { ...domains.canvas, saveProject: record('saveProject', (input) => {
          return disk.renew && revision !== 3 ? fail('UNAUTHENTICATED', '请先登录') : domains.canvas.saveProject(input)
        }) },
        updates: {
          getState: async () => ok(snapshot),
          subscribe: listen('updates'),
          install: record('install', async () => ok({ started: true })),
        },
      }
    }
  }
}

export default function register({ check, open, visit }) {
  let installed = false

  /** `disk` 是打开星芒时硬盘的样子。 */
  async function openHost(page, disk = {}) {
    if (!installed) {
      await page.addInitScript(installFakeBridge)
      installed = true
    }
    await open('首页5_消息')
    await page.evaluate(() => sessionStorage.removeItem('canvas-host-disk'))
    await visit(page, '/xingmang/panels/host/index.html', '.composer', () => page.evaluate((value) => { window.name = value }, JSON.stringify({ kind: 'canvas-host', disk })))
  }
  /** 关掉星芒再打开，到画布里看看。 */
  async function reopen(page) {
    const name = await page.evaluate(() => window.name)
    await visit(page, page.url(), '.composer', () => page.evaluate((value) => { window.name = value }, name))
    await openCanvas(page)
  }
  const openCanvas = (page) => page.getByRole('button', { name: '无限画布' }).first().click()
  const newBoard = (page) => page.getByRole('button', { name: '新建画布' })
  const allBoards = (page) => page.locator('.xm-column').getByRole('button', { name: '全部画布' })
  const folderPage = (page) => page.locator('.canvas-folder')
  const saveFailed = (page) => page.getByRole('button', { name: '未能保存，点此重试' })
  const cards = (page) => page.locator('.canvas-board-card')
  const words = (page) => page.locator('[data-node] .canvas-node-text')
  const closeWindow = (page) => page.locator('.xm-window-controls').getByRole('button', { name: '关闭' }).click()
  const closeQuestion = (page) => page.getByRole('dialog', { name: '关闭窗口' })
  const called = (page, name) => page.evaluate((wanted) => window.fakeHost.calls.filter(([other]) => other === wanted).map(([, ...args]) => args), name)
  const setDisk = (page, change) => page.evaluate((next) => window.fakeHost.change(next), change)

  async function write(page, text) {
    await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '文字' }).click()
    const node = page.locator('[data-node]').last()
    await node.dblclick()
    await page.keyboard.type(text)
    await page.keyboard.press('Escape')
    await words(page).getByText(text).waitFor()
  }

  /** 新建一块、写几个字。 */
  async function draw(page, text) {
    await allBoards(page).click()
    await newBoard(page).click()
    await write(page, text)
  }

  async function savedWords(page) {
    return page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects.map(({ document }) => document.nodes.map(({ text }) => text).join()))
  }

  // 用浏览器自己的剪贴板和快捷键，粘贴事件落在哪里由浏览器决定。
  async function copyPicture(page, text) {
    // 无头 Chromium 不能弹出写入许可框，只在准备测试图片时允许本地页面写。
    const context = page.context()
    await context.grantPermissions(['clipboard-write'], { origin: new URL(page.url()).origin })
    try {
      await page.evaluate(async (words) => {
        const canvas = new OffscreenCanvas(2, 2)
        canvas.getContext('2d').fillRect(0, 0, 2, 2)
        const picture = await canvas.convertToBlob()
        const item = { 'image/png': picture }
        if (words) item['text/plain'] = new Blob([words], { type: 'text/plain' })
        await navigator.clipboard.write([new ClipboardItem(item)])
      }, text)
    } finally {
      await context.clearPermissions()
    }
  }

  check('canvas pastes a clipboard image once after a toolbar click and again from the side column', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await newBoard(page).click()
    await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '移动' }).click()
    await copyPicture(page)
    await page.keyboard.press('ControlOrMeta+v')
    const pictures = page.locator('[data-node] img')
    await pictures.first().waitFor()
    assert.equal((await called(page, 'importPictureBytes')).length, 1)

    await page.locator('.canvas-recent').first().click()
    assert.equal(await page.locator('.canvas-board').evaluate((board) => board.contains(document.activeElement)), false)
    await page.keyboard.press('ControlOrMeta+v')
    await pictures.nth(1).waitFor({ timeout: 5000 })
    assert.equal((await called(page, 'importPictureBytes')).length, 2)
    assert.equal((await called(page, 'importPictures')).length, 0)
    await page.keyboard.press('ControlOrMeta+z')
    assert.equal(await pictures.count(), 1)
  })

  check('canvas names a rejected clipboard image and leaves text editing and dialogs alone', async (page) => {
    await openHost(page, { badPicture: true })
    await openCanvas(page)
    await newBoard(page).click()
    await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '文字' }).click()
    const typing = page.locator('[data-node] textarea')
    await typing.waitFor()
    await copyPicture(page, '只粘这一句话')
    await page.keyboard.press('ControlOrMeta+v')
    assert.equal(await typing.inputValue(), '只粘这一句话')
    await page.keyboard.press('Escape')
    await closeWindow(page)
    await closeQuestion(page).waitFor()
    await copyPicture(page)
    await page.keyboard.press('ControlOrMeta+v')
    await closeQuestion(page).getByRole('button', { name: '取消' }).click()
    await closeQuestion(page).waitFor({ state: 'detached' })
    assert.equal((await called(page, 'importPictureBytes')).length, 0)
    await page.keyboard.press('ControlOrMeta+v')
    await page.getByText(/“.+\.png”打不开/).waitFor({ timeout: 5000 })
    assert.equal((await called(page, 'importPictureBytes')).length, 1)
    assert.equal(await page.locator('[data-node]').count(), 1)
  })

  check('canvas paste leaves menus, their focus and the selection alone until they close', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await draw(page, '保留')
    const note = page.locator('[data-node]').first()
    await note.click()
    await copyPicture(page)
    for (const show of [
      () => page.locator('.canvas-board-name').click(),
      () => note.click({ button: 'right' }),
      () => page.getByRole('button', { name: '示例' }).first().click(),
    ]) {
      await show()
      const menu = page.getByRole('menu')
      await menu.waitFor()
      await page.keyboard.press('ControlOrMeta+v')
      assert.ok(await menu.evaluate((panel) => panel.contains(document.activeElement)))
      await page.keyboard.press('Delete')
      assert.equal(await page.locator('[data-node].selected').count(), 1)
      assert.deepEqual(await called(page, 'importPictureBytes'), [])
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'detached' })
    }
    await page.keyboard.press('ControlOrMeta+v')
    await page.locator('[data-node] img').waitFor()
    assert.equal((await called(page, 'importPictureBytes')).length, 1)
    assert.equal(await words(page).textContent(), '保留')
  })

  check('canvas paste stays out of both account confirmations', async (page) => {
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '没存上')
    await saveFailed(page).waitFor()
    await page.getByRole('button', { name: '示例' }).first().click()
    await page.getByTitle('切换账号').click()
    await copyPicture(page)
    for (const action of [page.getByTitle('移除账号'), page.getByRole('menuitemradio', { name: /小林/ })]) {
      await action.click()
      const ask = page.getByRole('alertdialog')
      await ask.waitFor()
      await page.keyboard.press('ControlOrMeta+v')
      assert.ok(await ask.evaluate((panel) => panel.contains(document.activeElement)))
      assert.deepEqual(await called(page, 'importPictureBytes'), [])
      await ask.getByRole('button', { name: '取消' }).click()
    }
    assert.equal(await words(page).textContent(), '没存上')
  })

  const other = { projectId: 'slow', place: 'C 盘 · 星芒AI素材', name: '乙', updatedAt: '2026-12-27T00:00:00.000Z', document: { nodes: [], edges: [] } }

  async function leaveDeletionNotice(page, hold) {
    await openHost(page, { hold, projects: [other] })
    await openCanvas(page)
    await draw(page, '甲')
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[1]?.document.nodes[0]?.text === '甲')
    await page.locator('[data-node]').click()
    await page.keyboard.press('ControlOrMeta+d')
    await page.keyboard.press('Delete')
    const restore = page.locator('.xm-toast').getByRole('button', { name: '撤销' })
    await restore.waitFor()
    await copyPicture(page)
    return restore
  }

  for (const next of ['retry', 'leave', 'wait']) {
    check(`canvas queued paste notice follows the intended board and the next paste: ${next}`, async (page) => {
      const restore = await leaveDeletionNotice(page, 'openProject')
      await page.locator('.canvas-recent', { hasText: '乙' }).click()
      await page.keyboard.press('ControlOrMeta+v')
      await page.evaluate(() => window.fakeHost.release())
      await page.getByRole('region', { name: '画布，乙' }).waitFor()
      assert.deepEqual(await called(page, 'importPictureBytes'), [])
      if (next === 'retry') {
        await page.keyboard.press('ControlOrMeta+v')
        await page.locator('[data-node] img').waitFor()
        await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document.nodes.length === 1)
      } else if (next === 'leave') await allBoards(page).click()
      // 「已删除」只属于原来那张画布，换到乙就收起来，后面排着的才轮得到。
      await restore.waitFor({ state: 'detached' })
      if (next === 'wait') await page.locator('.xm-toast', { hasText: /刚才.*没.*贴.*重新粘贴/ }).waitFor()
      else assert.deepEqual(await page.locator('.xm-toast').allTextContents(), [])
      assert.deepEqual(await savedWords(page), ['', '甲'])
      const pasted = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document.nodes.map(({ assetId }) => assetId))
      assert.deepEqual(pasted, next === 'retry' ? ['grabbed'] : [])
      assert.equal((await called(page, 'importPictureBytes')).length, next === 'retry' ? 1 : 0)
    })
  }

  check('canvas queued undo notice expires when the image is undone without losing the delete action', async (page) => {
    const restore = await leaveDeletionNotice(page, 'importPictureBytes')
    await page.keyboard.press('ControlOrMeta+v')
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'importPictureBytes'))
    await page.keyboard.press('ControlOrMeta+z')
    assert.deepEqual(await words(page).allTextContents(), ['甲'])
    await page.evaluate(() => window.fakeHost.release())
    const image = page.locator('[data-node] img')
    await image.waitFor()
    await page.keyboard.press('ControlOrMeta+z')
    await image.waitFor({ state: 'detached' })
    assert.deepEqual(await words(page).allTextContents(), ['甲'])
    await restore.click()
    assert.deepEqual(await page.locator('.xm-toast').allTextContents(), [])
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[1]?.document.nodes.length === 2)
    assert.deepEqual(await savedWords(page), ['', '甲,甲'])
  })

  check('canvas drops a picture on the chosen board even while the previous one is still visible', async (page) => {
    await openHost(page, { hold: 'openProject', projects: [other] })
    await openCanvas(page)
    await draw(page, '甲')
    await page.locator('.canvas-recent', { hasText: '乙' }).click()
    await page.locator('.canvas-board').evaluate((element) => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(['picture'], '拖入.png', { type: 'image/png' }))
      element.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true, clientX: 700, clientY: 400 }))
    })
    await page.evaluate(() => window.fakeHost.release())
    await page.getByRole('region', { name: '画布，乙' }).waitFor()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects.some(({ document }) => document.nodes.some(({ assetId }) => assetId === 'grabbed')))
    assert.equal(await page.locator('[data-node] img').count(), 1)
    assert.deepEqual(await savedWords(page), ['', '甲'])
    assert.equal((await called(page, 'importPictureBytes')).length, 1)
  })

  check('canvas puts a dropped or chosen picture into the empty box it was meant for', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await newBoard(page).click()
    const boxes = page.locator('[data-node]')
    const drop = (target) => target.evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect()
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(['picture'], '拖入.png', { type: 'image/png' }))
      element.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true, clientX: x + width / 2, clientY: y + height / 2 }))
    })
    await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '图片' }).click()
    assert.equal(await boxes.count(), 1)
    await drop(boxes.first().getByText('拖入图片，或在下方描述'))
    await boxes.locator('img').first().waitFor()
    assert.equal(await boxes.count(), 1)
    // 有图的格子不换掉，再拖一张放在旁边。
    await drop(boxes.first())
    await boxes.nth(1).locator('img').waitFor()
    assert.equal(await boxes.count(), 2)
    await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '图片' }).click()
    assert.equal(await boxes.count(), 3)
    await boxes.filter({ hasText: '拖入图片，或在下方描述' }).getByText('拖入图片，或在下方描述').dblclick()
    await boxes.nth(2).locator('img').waitFor()
    assert.equal(await boxes.count(), 3)
    assert.equal((await called(page, 'importPictures')).length, 1)
  })

  check('canvas paste waits for the chosen board instead of writing to the previous one', async (page) => {
    await openHost(page, { hold: 'openProject', projects: [other] })
    await openCanvas(page)
    await draw(page, '甲')
    await page.locator('[data-node]').click()
    await page.keyboard.press('ControlOrMeta+c')
    await page.locator('.canvas-recent', { hasText: '乙' }).click()
    assert.deepEqual(await called(page, 'openProject'), [[{ projectId: 'slow' }]])
    await page.keyboard.press('ControlOrMeta+v')
    assert.equal(await page.locator('[data-node]').count(), 1)
    await copyPicture(page)
    await page.keyboard.press('ControlOrMeta+v')
    await page.getByText('刚才画布还没打开，没能贴上。请在画布打开后重新粘贴。').waitFor({ timeout: 5000 })
    await page.evaluate(() => window.fakeHost.release())
    await page.getByRole('region', { name: '画布，乙' }).waitFor()
    assert.deepEqual(await called(page, 'importPictureBytes'), [])
    assert.equal(await page.locator('[data-node]').count(), 0)
    await page.keyboard.press('ControlOrMeta+v')
    await page.locator('[data-node] img').waitFor()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document.nodes.length === 1)
    assert.equal((await called(page, 'importPictureBytes')).length, 1)
    assert.deepEqual(await savedWords(page), ['', '甲'])
  })

  check('canvas paste protects saved words from undo until the image has arrived', async (page) => {
    await openHost(page, { hold: 'importPictureBytes' })
    await openCanvas(page)
    await draw(page, '存好了')
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '存好了')
    await page.locator('.canvas-recent').first().click()
    await copyPicture(page)
    await page.keyboard.press('ControlOrMeta+v')
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'importPictureBytes'))
    await page.keyboard.press('ControlOrMeta+z')
    assert.deepEqual(await words(page).allTextContents(), ['存好了'])
    await page.getByText('图片正在导入，请等导入完成后再撤销。').waitFor({ timeout: 5000 })
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await page.evaluate(() => window.fakeHost.release())
    const image = page.locator('[data-node] img')
    await image.waitFor()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document.nodes.length === 2)
    await page.keyboard.press('ControlOrMeta+z')
    await image.waitFor({ state: 'detached' })
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document.nodes.length === 1)
    assert.deepEqual(await savedWords(page), ['存好了'])
    await reopen(page)
    await cards(page).first().click()
    await words(page).getByText('存好了').waitFor()
    assert.equal(await page.locator('[data-node]').count(), 1)
  })

  for (const recovery of ['online', 'manual']) {
    check('canvas model recovery keeps the prompt and never generates on ' + recovery + ' retry', async (page) => {
      await openHost(page, { paid: { turns: [] }, modelsUnread: true })
      await openCanvas(page)
      const retry = page.getByRole('button', { name: '重新读取', exact: true })
      await retry.waitFor()
      await page.locator('.xm-column').getByRole('button', { name: '生成图片' }).click()
      const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
      await prompt.fill('雨后的小路')
      await setDisk(page, { modelsUnread: false })
      if (recovery === 'manual') await retry.click()
      else await page.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
        window.dispatchEvent(new Event('offline'))
        delete navigator.onLine
        window.dispatchEvent(new Event('online'))
        window.dispatchEvent(new Event('online'))
      })
      await retry.waitFor({ state: 'detached' })
      assert.deepEqual(await called(page, 'getGenerationOptions'), [[], []])
      assert.equal(await prompt.inputValue(), '雨后的小路')
      assert.equal(await page.locator('.canvas-prompt-tools > .xm-button').isEnabled(), true)
      assert.deepEqual(await called(page, 'generateImages'), [])
    })
  }

  check('canvas model recovery waits for Generate before preparing a legacy account and never submits the draft', async (page) => {
    await openHost(page, { paid: { turns: [] }, needsPreparation: true })
    await openCanvas(page)
    const retry = page.getByRole('button', { name: '重新读取', exact: true })
    await retry.click()
    await page.locator('.xm-column').getByRole('button', { name: '生成图片' }).click()
    const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
    await prompt.fill('窗前的猫')
    assert.deepEqual(await called(page, 'getGenerationOptions'), [[], []])
    const bar = page.locator('.canvas-prompt')
    await bar.getByText(/不会直接出图/).waitFor()
    const generate = bar.getByRole('button', { name: '生成', exact: true })
    await generate.dblclick()
    await retry.waitFor({ state: 'detached' })
    await bar.getByRole('button', { name: 'GPT Image 2', exact: true }).waitFor()
    assert.deepEqual(await called(page, 'getGenerationOptions'), [[], [], [{ prepareForGeneration: true }]])
    assert.deepEqual(await called(page, 'generateImages'), [])
    assert.equal(await prompt.inputValue(), '窗前的猫')
  })

  check('a failed canvas folder read shows its cause and retries without reopening the page', async (page) => {
    await openHost(page, { folder: 'missing', folderReadFails: true })
    await openCanvas(page)
    const view = folderPage(page)
    await view.getByText('暂时读不到素材目录').waitFor()
    await view.getByRole('heading', { name: '未能读取素材文件夹' }).waitFor()
    assert.equal(await view.getByText('正在检查素材文件夹').count(), 0)
    assert.equal(await view.getByText('正在读取').count(), 0)
    await page.evaluate(() => window.fakeHost.change({ folderReadFails: false }))
    await view.getByRole('button', { name: '重试', exact: true }).click()
    await view.getByRole('heading', { name: '先选好素材文件夹' }).waitFor()
    await view.getByRole('button', { name: '选择位置' }).waitFor()
    assert.equal(await view.getByText('暂时读不到素材目录').count(), 0)
  })

  check('canvas shows a paste that finished after returning home and reopening the board', async (page) => {
    await openHost(page, { hold: 'importPictureBytes' })
    await openCanvas(page)
    await draw(page, '保留')
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '保留')
    await copyPicture(page)
    await page.keyboard.press('ControlOrMeta+v')
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'importPictureBytes'))
    await page.getByRole('button', { name: '首页' }).first().click()
    await page.locator('.composer').waitFor()
    await openCanvas(page)
    await page.locator('.canvas-recent').first().click()
    await words(page).getByText('保留').waitFor()
    await page.evaluate(() => window.fakeHost.release())
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document.nodes.length === 2)
    assert.equal(await page.locator('[data-node] img').count(), 1)
    assert.equal(await saveFailed(page).count(), 0)
    await reopen(page)
    await cards(page).first().click()
    await page.locator('[data-node] img').waitFor()
    assert.deepEqual(await words(page).allTextContents(), ['保留'])
  })

  check('the canvas asks for a folder before anything can be drawn, and opens once there is one', async (page) => {
    await openHost(page, { folder: 'missing' })
    await openCanvas(page)
    await folderPage(page).getByRole('heading', { name: '先选好素材文件夹' }).waitFor()
    assert.equal(await newBoard(page).count(), 0)
    await folderPage(page).getByRole('button', { name: '选择位置' }).click()
    await page.getByRole('dialog', { name: '选择素材文件夹' }).getByRole('button', { name: '使用此位置' }).click()
    await newBoard(page).waitFor()
    assert.equal(await folderPage(page).count(), 0)
    await draw(page, '第一块')
    await draw(page, '第二块')
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects.every(({ document }) => document.nodes.length === 1))
    await reopen(page)
    await cards(page).nth(1).waitFor()
    await cards(page).nth(1).click()
    await words(page).getByText('第一块').waitFor()
  })

  check('a copied canvas selection survives a standard clipboard round trip and reopening a crowded board', async (page) => {
    const place = 'C 盘 · 星芒AI素材'
    const project = (projectId, nodes, edges = []) => ({
      projectId, place, name: projectId, updatedAt: '2026-12-26T02:00:00.000Z', document: { nodes, edges },
    })
    const note = { id: 'note', kind: 'text', title: '文字', text: '蓝色 & <海报>\n一张', x: 0, y: 0, width: 264, height: 120 }
    const photo = { id: 'photo', kind: 'image', title: '图片', assetId: 'product', x: 350, y: 10, width: 240, height: 180 }
    const crowded = Array.from({ length: 84 }, (_, i) => ({ ...note, id: `old-${i}`, x: i * 28, y: i * 28 }))
    await openHost(page, { place, projects: [
      project('画布 1', crowded), project('画布 2', [note, photo], [{ id: 'link', from: note.id, to: photo.id }]),
    ] })
    await openCanvas(page)
    await allBoards(page).click()
    await cards(page).filter({ hasText: '画布 2' }).click()
    await page.locator('[data-node="note"]').click()
    await page.keyboard.press('ControlOrMeta+a')
    // 经系统剪贴板中转，丢掉应用自己的格式，保留标准格式。
    await page.evaluate(() => document.addEventListener('copy', (event) => event.clipboardData.clearData('application/x-xingmang-board'), { once: true }))
    await page.keyboard.press('ControlOrMeta+c')
    await allBoards(page).click()
    await cards(page).filter({ hasText: '画布 1' }).click()
    await page.locator('[data-node="old-83"]').waitFor({ state: 'attached' })
    await page.locator('.canvas-board').focus()
    await page.keyboard.press('ControlOrMeta+v')
    assert.equal(await page.locator('[data-node].selected').count(), 2)
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document.nodes.length === 86)
    const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document)
    const [left, right] = saved.nodes.slice(-2)
    assert.deepEqual([left.text, left.width, left.height, right.assetId], [note.text, note.width, note.height, photo.assetId])
    assert.deepEqual([right.x - left.x, right.y - left.y], [350, 10])
    assert.deepEqual(saved.edges.map(({ from, to }) => [from, to]), [[left.id, right.id]])
    await reopen(page)
    await allBoards(page).click()
    await cards(page).filter({ hasText: '画布 1' }).click()
    await page.locator('[data-edge]').waitFor({ state: 'attached' })
    assert.equal(await page.locator('[data-node]').count(), 86)
  })

  for (const viaLibrary of [true, false]) {
    check(`canvas drops the old deletion notice when switching via ${viaLibrary ? 'all boards' : 'a recent board'} and undoing`, async (page) => {
      const place = 'C 盘 · 星芒AI素材'
      const project = (projectId) => ({
        projectId, place, name: projectId, updatedAt: '2026-12-26T02:00:00.000Z',
        document: {
          nodes: ['left', 'right'].map((id, index) => ({
            id, kind: 'text', title: '文字', text: id, x: index * 340, y: 0, width: 200, height: 120,
          })),
          edges: [{ id: 'link', from: 'left', to: 'right' }],
        },
      })
      await openHost(page, { place, projects: [project('画布甲'), project('画布乙')] })
      await openCanvas(page)
      await allBoards(page).click()
      await cards(page).filter({ hasText: '画布甲' }).click()
      const left = page.locator('[data-node="left"]')
      const right = page.locator('[data-node="right"]')
      const notice = page.locator('.xm-toast', { hasText: '已删除' })
      await left.click()
      const x = () => left.evaluate((item) => item.offsetLeft)
      const start = await x()
      await page.keyboard.press('ArrowRight')
      await page.keyboard.press('Delete')
      await notice.getByRole('button', { name: '撤销' }).waitFor()
      assert.equal(await left.count(), 0)
      if (viaLibrary) {
        await allBoards(page).click()
        await cards(page).filter({ hasText: '画布甲' }).click()
      } else {
        await page.locator('.canvas-recent', { hasText: '画布乙' }).click()
        await left.waitFor()
        await page.locator('.canvas-recent', { hasText: '画布甲' }).click()
        await left.waitFor({ state: 'detached' })
      }
      await right.click()
      if (viaLibrary) await page.keyboard.press('Control+z')
      else await page.locator('.canvas-board-header').getByRole('button', { name: '撤销' }).click()
      assert.equal(await x(), start + 4)
      assert.equal(await page.locator('[data-edge="link"]').count(), 1)
      assert.equal(await notice.count(), 0)
    })
  }

  check('a failed first save explains why the board kept its name and allows another rename', async (page) => {
    const writeFailure = '没有存上，请看看硬盘空间，再试一次。'
    await openHost(page, { writeFailure })
    await openCanvas(page)
    await draw(page, '海报内容')
    await saveFailed(page).waitFor()
    const title = page.locator('.canvas-board-name')
    async function rename() {
      await title.click()
      await page.getByRole('menuitem', { name: '重命名' }).click()
      const input = page.getByRole('textbox', { name: '画布名称' })
      await input.fill('夏日海报')
      await input.press('Enter')
    }
    await rename()
    const notice = page.locator('.xm-toast').getByText(/名字没有改/)
    await notice.waitFor()
    assert.equal(await notice.textContent(), '名字没有改。' + writeFailure)
    assert.equal(await title.textContent(), '新画布')
    assert.equal((await called(page, 'renameProject')).length, 0)
    await setDisk(page, { writeFailure: null })
    await rename()
    await title.getByText('夏日海报').waitFor()
    assert.equal((await called(page, 'renameProject')).length, 1)
    assert.deepEqual(await savedWords(page), ['海报内容'])
  })

  check('boards that could not be saved are all kept, and closing the app asks first', async (page) => {
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '第一块')
    await saveFailed(page).waitFor()
    await draw(page, '第二块')
    await saveFailed(page).click()
    await page.getByText('没有存上，请看看硬盘空间，再试一次。').waitFor()

    await closeWindow(page)
    await closeQuestion(page).getByText('有 2 个画布还没存上，退出星芒 AI 后就没了').waitFor()
    await closeQuestion(page).getByRole('button', { name: '取消' }).click()
    await closeQuestion(page).waitFor({ state: 'detached' })
    assert.deepEqual((await called(page, 'answerClose')).map(([{ choice }]) => choice), ['cancel'])

    await allBoards(page).click()
    assert.deepEqual(await cards(page).locator('small').allTextContents(), ['还没存上', '还没存上'])
    assert.deepEqual(await cards(page).locator('b').allTextContents(), ['新画布', '新画布 2'])
    await page.locator('.xm-column').getByRole('button', { name: '新画布 2' }).waitFor()
    await cards(page).first().click()
    await words(page).getByText('第一块').waitFor()

    // 腾出地方，回到星芒：不用再点什么，两块都存上，再关就不问画布了。
    await setDisk(page, { full: false })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await saveFailed(page).waitFor({ state: 'detached' })
    assert.deepEqual((await savedWords(page)).sort(), ['第一块', '第二块'])
    await closeWindow(page)
    await closeQuestion(page).waitFor()
    assert.equal(await closeQuestion(page).getByText('还没存上').count(), 0)
    await page.keyboard.press('Escape')
    await reopen(page)
    await cards(page).nth(1).waitFor()
    assert.equal(await cards(page).count(), 2)
  })

  check('the last stroke is on the disk however quickly the customer goes', async (page) => {
    const account = () => page.getByRole('button', { name: '示例', exact: false }).first().click()
    const ways = {
      '窗口直接没了': () => page.reload(),
      '点关闭': () => closeWindow(page),
      '退出登录': async () => { await account(); await page.getByRole('menuitem', { name: '退出登录' }).click() },
      '换账号': async () => {
        await account()
        await page.getByTitle('切换账号').click()
        await page.getByRole('menuitemradio', { name: /小林/ }).click()
      },
    }
    const done = { '点关闭': 'close', '退出登录': 'logout', '换账号': 'switchAccount' }
    for (const [way, go] of Object.entries(ways)) {
      await openHost(page)
      await openCanvas(page)
      await draw(page, '先画的')
      await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '先画的')
      await write(page, way)
      await go()
      if (done[way]) await page.waitForFunction((name) => window.fakeHost.calls.some(([other]) => other === name), done[way])
      assert.deepEqual(await savedWords(page), [`先画的,${way}`], way)
    }
  })

  check('a board prompt survives going home and reopening the window, and stays cleared', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await draw(page, '画布文字')
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '画布文字')
    const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
    await prompt.fill('画布半句')
    await page.getByRole('button', { name: '首页' }).first().click()
    await page.locator('.composer').waitFor()
    await openCanvas(page)
    await cards(page).first().click()
    assert.equal(await prompt.inputValue(), '画布半句')
    await reopen(page)
    await cards(page).first().click()
    assert.equal(await prompt.inputValue(), '画布半句')
    await prompt.fill('')
    await page.getByRole('button', { name: '首页' }).first().click()
    await page.locator('.composer').waitFor()
    await reopen(page)
    await cards(page).first().click()
    assert.equal(await prompt.inputValue(), '')
    await words(page).getByText('画布文字').waitFor()
  })

  check('closing immediately after typing just a board prompt saves it without generating', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await newBoard(page).click()
    const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
    await prompt.fill('只有描述')
    await closeWindow(page)
    await closeQuestion(page).waitFor()
    assert.deepEqual(await savedWords(page), [''])
    assert.equal((await called(page, 'generateImages')).length, 0)
    await reopen(page)
    await cards(page).first().click()
    assert.equal(await prompt.inputValue(), '只有描述')
  })

  check('a board recovers the picture without generating again when the window missed the reply', async (page) => {
    await openHost(page, { paid: { turns: [], board: 'lose-reply' } })
    await openCanvas(page)
    await newBoard(page).click()
    const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
    await prompt.fill('一杯咖啡')
    await page.locator('.canvas-prompt-tools > .xm-button').click()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).paid.turns.length > 0)
    assert.equal((await called(page, 'generateImages')).length, 1)

    await reopen(page)
    await cards(page).first().click()
    await page.locator('[data-node] .canvas-node-body > img').waitFor()
    assert.equal(await page.locator('[data-node]').count(), 1)
    assert.equal(await page.locator('[data-node] .canvas-node-state.problem').count(), 0)
    assert.equal(await page.getByRole('button', { name: '重试' }).count(), 0)
    assert.equal(await prompt.inputValue(), '')
    assert.equal((await called(page, 'generateImages')).length, 0)
  })

  check('a library prompt checks the missing board ticket before generating again', async (page) => {
    await openHost(page, { paid: { turns: [], board: 'miss-once' } })
    await openCanvas(page)
    await page.locator('.xm-column').getByRole('button', { name: '提示词库' }).click()
    await page.getByRole('button', { name: '添加到画布，暖橙水果' }).click()
    const generate = page.locator('.canvas-prompt-tools > .xm-button')
    await generate.click()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).paid.missRead === false)
    await stopClicking(page)
    await generate.click()
    await page.waitForFunction(() => document.querySelector('[data-node] .canvas-node-body > img')
      || window.fakeHost.calls.filter(([name]) => name === 'generateImages').length > 1)
    assert.equal((await called(page, 'generateImages')).length, 1)
    assert.equal(await page.locator('[data-node] .canvas-node-body > img').count(), 1)
    await reopen(page)
    await cards(page).first().click()
    await page.locator('[data-node] .canvas-node-body > img').waitFor()
    assert.equal(await page.locator('[data-node] .canvas-node-body > img').count(), 1)
  })

  check('a board reopened after a refused retry shows the original charge and lets the customer retry once', async (page) => {
    await openHost(page, { paid: { turns: [], board: 'interrupt-retry' } })
    await openCanvas(page)
    await newBoard(page).click()
    await page.getByRole('textbox', { name: '描述你想生成的图片' }).fill('咖啡')
    await page.locator('.canvas-prompt-tools > .xm-button').click()
    const retry = page.locator('[data-node]').getByRole('button', { name: '重试' })
    await retry.click()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).paid.board === 'fail-first')
    await reopen(page)
    await cards(page).first().click()
    const label = page.locator('[data-node] .canvas-node-state small')
    await label.waitFor()
    assert.equal(await label.textContent(), '未扣费')
    assert.equal((await called(page, 'generateImages')).length, 0)
    await retry.click()
    await page.locator('[data-node] .canvas-node-body > img').waitFor()
    assert.equal((await called(page, 'generateImages')).length, 1)
    assert.equal(await page.locator('[data-node]').count(), 1)
  })

  check('Generate points to the restored retry button instead of a vanished query after checking', async (page) => {
    await openHost(page, { paid: { turns: [], board: 'interrupt-retry' } })
    await openCanvas(page)
    await newBoard(page).click()
    const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
    const generate = page.locator('.canvas-prompt-tools > .xm-button')
    await prompt.fill('咖啡')
    await generate.click()
    const node = page.locator('[data-node]')
    const retry = node.getByRole('button', { name: '重试' })
    await retry.click()
    await node.getByRole('button', { name: '查询结果' }).waitFor()
    await prompt.fill('改成茶')
    await stopClicking(page)
    await generate.click()
    await page.getByText(/没有受理.*「重试」/).first().waitFor()
    assert.equal(await retry.isVisible(), true)
    assert.equal(await node.locator('small').textContent(), '未扣费')
    assert.equal(await page.locator('.canvas-unresolved').count(), 0)
    assert.equal(await prompt.inputValue(), '改成茶')
    assert.equal((await called(page, 'generateImages')).length, 2)
  })

  check('a backup without the retry keeps its query button and retrieves only the exact picture', async (page) => {
    await openHost(page, { paid: { turns: [], board: 'interrupt-retry' } })
    await openCanvas(page)
    await newBoard(page).click()
    await page.getByRole('textbox', { name: '描述你想生成的图片' }).fill('咖啡')
    await page.locator('.canvas-prompt-tools > .xm-button').click()
    const node = page.locator('[data-node]')
    await node.getByRole('button', { name: '重试' }).click()
    const query = node.getByRole('button', { name: '查询结果' })
    await query.waitFor()
    const disk = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')))
    const [original] = disk.paid.turns
    const [pending] = disk.projects[0].document.pendingTurns
    assert.equal(pending.retryOutputId, original.outputs[0].outputId)
    await setDisk(page, { paid: { ...disk.paid, turns: [{ ...original, historyIncomplete: true }] } })
    await reopen(page)
    await cards(page).first().click()
    await query.click()
    await page.getByText('没有找到这一次的记录，请到用量明细里看有没有扣费。').first().waitFor()
    assert.equal(await query.isVisible(), true)
    assert.equal(await node.getByRole('button', { name: '重试' }).count(), 0)
    assert.doesNotMatch(await node.textContent(), /未扣费/)
    const paid = { ...original, turnId: pending.turnId, outputs: [{ outputId: 'retry', status: 'done', assetId: 'made' }] }
    await setDisk(page, { paid: { ...disk.paid, turns: [original, paid] } })
    await stopClicking(page)
    await query.click()
    await node.locator('.canvas-node-body > img').waitFor()
    assert.equal(await node.count(), 1)
    assert.equal((await called(page, 'generateImages')).length, 0)
  })

  check('a gap for the left picture does not trap a refused right retry behind the query button', async (page) => {
    await openHost(page, { paid: { turns: [], board: 'interrupt-retry' } })
    await openCanvas(page)
    await newBoard(page).click()
    const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
    await prompt.fill('两杯咖啡')
    await page.locator('.canvas-board-prompt .canvas-chip').first().click()
    await page.getByRole('menu').getByRole('radio', { name: '2 张' }).click()
    await page.keyboard.press('Escape')
    const generate = page.locator('.canvas-prompt-tools > .xm-button')
    await generate.click()
    const right = page.locator('[data-node]').nth(1)
    const retry = right.getByRole('button', { name: '重试' })
    await retry.click()
    await right.getByRole('button', { name: '查询结果' }).waitFor()
    const disk = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')))
    const [turn] = disk.paid.turns
    assert.equal(disk.projects[0].document.pendingTurns[0].retryOutputId, turn.outputs[1].outputId)
    // 中断重试后夹具会拒绝每一次新生成。模拟空间恢复，让换过描述的下一次请求能正常完成。
    await setDisk(page, { paid: { ...disk.paid, board: 'success', turns: [{ ...turn, historyIncomplete: [turn.outputs[0].outputId] }] } })
    await reopen(page)
    await cards(page).first().click()
    await retry.waitFor()
    assert.equal(await right.locator('small').textContent(), '未扣费')
    assert.equal((await called(page, 'generateImages')).length, 0)
    await prompt.fill('换成茶')
    await generate.click()
    await page.locator('[data-node] .canvas-node-body > img').first().waitFor()
    assert.equal(await page.locator('.canvas-unresolved').count(), 0)
    const requests = await called(page, 'generateImages')
    assert.equal(requests.length, 1)
    assert.equal(requests[0][0].prompt, '换成茶')
    assert.equal(requests[0][0].retryOutputId, undefined)
  })

  check('retrying one of two failed pictures keeps the board prompt for the other one', async (page) => {
    await openHost(page, { paid: { turns: [], board: 'fail-first' } })
    await openCanvas(page)
    await newBoard(page).click()
    const prompt = page.getByRole('textbox', { name: '描述你想生成的图片' })
    await prompt.fill('两杯咖啡')
    await page.locator('.canvas-board-prompt .canvas-chip').first().click()
    await page.getByRole('menu').getByRole('radio', { name: '2 张' }).click()
    await page.keyboard.press('Escape')
    await page.locator('.canvas-prompt-tools > .xm-button').click()
    const retry = page.locator('[data-node]').getByRole('button', { name: '重试' })
    await retry.nth(1).waitFor()
    await retry.first().click()
    await page.locator('[data-node] .canvas-node-body > img').waitFor()
    assert.equal(await retry.count(), 1)
    assert.equal(await prompt.inputValue(), '两杯咖啡')
    assert.deepEqual((await called(page, 'generateImages')).map(([{ count }]) => count), [2, 1])
  })

  check('leaving the canvas page keeps an unsaved board and offers the way back', async (page) => {
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '还没存')
    await saveFailed(page).waitFor()
    await page.getByRole('button', { name: '首页' }).first().click()
    await page.locator('.composer').waitFor()
    await page.getByText('有 1 个画布还没存上').waitFor()
    await page.getByRole('button', { name: '回到画布' }).click()
    await words(page).getByText('还没存').waitFor()
    await setDisk(page, { full: false })
    await saveFailed(page).click()
    await saveFailed(page).waitFor({ state: 'detached' })
    assert.deepEqual(await savedWords(page), ['还没存'])
  })

  async function requireUpdateWithBoard(page) {
    await openHost(page, { full: true, withUpdate: true })
    await openCanvas(page)
    await draw(page, '更新前的画布')
    await saveFailed(page).waitFor()
    await page.evaluate(() => window.fakeHost.requireUpdate('1.0.1'))
    const dialog = page.getByRole('dialog', { name: '需要更新' })
    await dialog.waitFor()
    return dialog
  }

  check('a required update retries a failed canvas save and waits for the board before installing once', async (page) => {
    const dialog = await requireUpdateWithBoard(page)
    await dialog.getByRole('button', { name: '重启更新' }).click()
    assert.deepEqual(await called(page, 'install'), [])
    await dialog.getByText(/1 个画布还没存上/).waitFor()
    const retry = dialog.getByRole('button', { name: '重新保存并更新' })
    await setDisk(page, { full: false, hold: 'saveProject' })
    await retry.dblclick()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'saveProject'))
    assert.equal(await retry.isDisabled(), true)
    assert.deepEqual(await called(page, 'install'), [])
    await page.evaluate(() => window.fakeHost.release())
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'install'))
    assert.deepEqual(await savedWords(page), ['更新前的画布'])
    assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.1' }]])
    assert.equal((await called(page, 'saveProject')).length, 1)
  })

  for (const scenario of ['password', 'two factors', 'a background board']) {
    check(`a required update renews the expired canvas owner with ${scenario} without leaving the update`, async (page) => {
      await openHost(page, { withUpdate: true })
      await openCanvas(page)
      await draw(page, '原稿')
      await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '原稿')
      await setDisk(page, { renew: true })
      await write(page, '新的一行')
      if (scenario === 'a background board') {
        await saveFailed(page).waitFor()
        await page.getByRole('button', { name: '首页' }).first().click()
        await page.locator('.composer').waitFor()
      }
      await page.evaluate(() => window.fakeHost.expire())
      const login = page.getByRole('dialog', { name: '重新登录' })
      await login.waitFor()
      await page.evaluate(() => window.fakeHost.requireUpdate('1.0.1'))
      const update = page.getByRole('dialog', { name: '需要更新' })
      const restart = update.getByRole('button', { name: '重启更新' })
      await restart.click()
      await update.getByText(/1 个画布还没存上/).waitFor()
      assert.match(await update.textContent(), /登录已过期/)
      assert.doesNotMatch(await update.textContent(), /检查硬盘/)
      assert.deepEqual(await savedWords(page), ['原稿'])
      const renew = update.getByRole('button', { name: '重新登录' })
      await renew.click()
      await login.waitFor()
      assert.equal(await login.evaluate((node) => !!node.closest('.xm-dialog-nested') && node.contains(document.activeElement)), true)
      assert.equal(await login.getByRole('button', { name: /切换账号|忘记密码/ }).count(), 0)
      await login.getByRole('button', { name: '返回更新' }).click()
      await renew.click()
      await login.getByRole('textbox', { name: '密码' }).fill(scenario === 'two factors' ? 'needs-code' : 'demo-password')
      await login.getByRole('button', { name: '登录', exact: true }).click()
      if (scenario === 'two factors') {
        const code = login.getByRole('textbox', { name: /验证码/ })
        await code.fill('000000')
        await code.press('Enter')
        await login.getByText('验证码不正确').waitFor()
        assert.deepEqual(await called(page, 'install'), [])
        await code.fill('123456')
        await code.press('Enter')
      }
      await login.waitFor({ state: 'detached' })
      assert.equal(await page.locator('main.xm-main').evaluate((main) => main.inert), true)
      // 登录按钮和重启按钮位置接近，useLeftoverClicks 会挡掉登录后 600 毫秒内原处的连点。
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 600)))))
      assert.deepEqual(await called(page, 'install'), [])
      await restart.click()
      await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'install')
        || document.querySelector('.settings-required')?.textContent.includes('重新保存并更新'))
      assert.deepEqual(await savedWords(page), ['原稿,新的一行'])
      assert.deepEqual(await called(page, 'install'), [[{ version: '1.0.1' }]])
    })
  }

  for (const interruption of ['a replacement package', 'going offline']) {
    check(`a required update discards consent after ${interruption} during a canvas save`, async (page) => {
      const dialog = await requireUpdateWithBoard(page)
      await setDisk(page, { full: false, hold: 'saveProject' })
      const restart = dialog.getByRole('button', { name: '重启更新' })
      await restart.click()
      assert.deepEqual(await called(page, 'install'), [])
      await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'saveProject'))
      if (interruption === 'going offline') {
        await page.context().setOffline(true)
        try {
          await dialog.waitFor({ state: 'detached' })
        } finally {
          await page.context().setOffline(false)
        }
        await dialog.waitFor()
      } else {
        await page.evaluate(() => window.fakeHost.requireUpdate('1.0.2'))
      }
      await page.evaluate(() => window.fakeHost.release())
      await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '更新前的画布')
      assert.deepEqual(await called(page, 'install'), [])
      await restart.click()
      assert.deepEqual(await called(page, 'install'), [[{ version: interruption === 'going offline' ? '1.0.1' : '1.0.2' }]])
    })
  }

  check('signing out and switching account say what would be lost and can be cancelled', async (page) => {
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '还没存')
    await saveFailed(page).waitFor()
    const openAccount = () => page.getByRole('button', { name: '示例', exact: false }).first().click()
    await openAccount()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    const signOut = page.getByRole('dialog', { name: '退出登录' })
    await signOut.getByText('有 1 个画布还没存上，退出登录后就没了').waitFor()
    await signOut.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await called(page, 'logout'), [])

    await openAccount()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /小林/ }).click()
    const ask = page.getByRole('alertdialog', { name: '切换账号' })
    await ask.getByText('有 1 个画布还没存上，切换账号后就没了').waitFor()
    await ask.getByRole('button', { name: '取消' }).click()
    assert.deepEqual(await called(page, 'switchAccount'), [])
    await page.keyboard.press('Escape')
    await words(page).getByText('还没存').waitFor()

    // 腾出地方以后，退出前先替他存好，不再问。
    await setDisk(page, { full: false })
    await openAccount()
    await page.getByRole('menuitem', { name: '退出登录' }).click()
    await page.waitForFunction(() => window.fakeHost.calls.some(([name]) => name === 'logout'))
    assert.deepEqual(await savedWords(page), ['还没存'])
  })

  check('an expired sign-in keeps the board, and switching account from there asks first', async (page) => {
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '还没存')
    await saveFailed(page).waitFor()
    await page.evaluate(() => window.fakeHost.expire())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.getByRole('button', { name: '切换账号' }).click()
    const ask = page.getByRole('dialog', { name: '切换账号' })
    await ask.getByText('有 1 个画布还没存上，切换账号后就没了').waitFor()
    await ask.getByRole('button', { name: '取消' }).click()
    // 找回密码、输验证码都要去登录页，在那里也能登成别的账号。
    const goOn = page.getByRole('dialog', { name: '继续登录' })
    await relogin.getByRole('button', { name: '忘记密码' }).click()
    await goOn.getByText('有 1 个画布还没存上，登录别的账号后就没了').waitFor()
    await goOn.getByRole('button', { name: '取消' }).click()
    await relogin.getByRole('textbox', { name: '密码' }).fill('needs-code')
    await relogin.getByRole('button', { name: '登录', exact: true }).click()
    await goOn.getByText('有 1 个画布还没存上，登录别的账号后就没了').waitFor()
    await goOn.getByRole('button', { name: '取消' }).click()
    assert.equal((await called(page, 'cancelTwoFactorLogin')).length, 1)
    await words(page).getByText('还没存').waitFor()
    await setDisk(page, { full: false })
    await relogin.getByRole('textbox', { name: '密码' }).fill('demo-password')
    await relogin.getByRole('button', { name: '登录', exact: true }).click()
    await relogin.waitFor({ state: 'detached' })
    await words(page).getByText('还没存').waitFor()
    await saveFailed(page).waitFor({ state: 'detached' })
    assert.deepEqual(await savedWords(page), ['还没存'])
  })

  check('a finished board on the screen is written into the new folder too', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await draw(page, '画好了')
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '画好了')
    await page.evaluate(() => window.fakeHost.setFolder({ place: 'D 盘 · 星芒AI素材' }))
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[1]?.document.nodes[0]?.text === '画好了')
    const [first, copy] = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects)
    assert.deepEqual([first.place, copy.place, copy.name], ['C 盘 · 星芒AI素材', 'D 盘 · 星芒AI素材', first.name])
    await words(page).getByText('画好了').waitFor()
    await reopen(page)
    await cards(page).first().click()
    await words(page).getByText('画好了').waitFor()
  })

  check('an older copy in the folder that was found again never takes away what is at hand', async (page) => {
    for (const click of [
      () => page.locator('.canvas-save-failed').click(),
      () => page.locator('.xm-column').getByRole('button', { name: '画布 1' }).click(),
    ]) {
      await openHost(page)
      await openCanvas(page)
      await draw(page, '甲')
      const diskHas = (count) => page.waitForFunction((wanted) => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes.length === wanted, count)
      const readDisk = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects)
      await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.text === '甲')
      const backup = await readDisk()
      await write(page, '乙')
      await write(page, '丙')
      await diskHas(3)
      // 盘坏了接着画，再找回以前备份的那个文件夹。
      await page.evaluate(() => window.fakeHost.setFolder({ folder: 'unavailable' }))
      await write(page, '丁')
      await saveFailed(page).waitFor()
      await page.evaluate((projects) => window.fakeHost.setFolder({ folder: 'ready', projects }), backup)
      await saveFailed(page).waitFor({ state: 'detached' })
      await page.locator('.canvas-save-failed').waitFor()
      await click()
      await page.locator('.canvas-save-failed').waitFor({ state: 'detached' })
      assert.deepEqual((await words(page).allTextContents()).sort(), ['丁', '丙', '乙', '甲'].sort())
      await page.getByText('刚才画的已另存为「画布 1（刚才画的）」，原来的「画布 1」也还在。').waitFor()
      await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[1]?.document.nodes.length === 4)
      const [kept, apart] = await readDisk()
      assert.deepEqual(kept, backup[0])
      assert.equal(apart.name, '画布 1（刚才画的）')

      await allBoards(page).click()
      await cards(page).nth(1).waitFor()
      assert.deepEqual((await cards(page).locator('b').allTextContents()).sort(), ['画布 1', '画布 1（刚才画的）'])
      await cards(page).filter({ hasNotText: '刚才画的' }).click()
      await page.waitForFunction(() => document.querySelectorAll('[data-node]').length === 1)
    }
  })

  check('going on to the login page and signing in as the same person leads back to the unsaved board', async (page) => {
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '还没存')
    await saveFailed(page).waitFor()
    await page.evaluate(() => window.fakeHost.expire())
    await page.getByRole('dialog', { name: '重新登录' }).getByRole('button', { name: '忘记密码' }).click()
    await page.getByRole('dialog', { name: '继续登录' }).getByRole('button', { name: '继续' }).click()
    await page.getByRole('heading', { name: '找回密码' }).waitFor()
    assert.equal(await page.getByRole('dialog').count(), 0)
    await setDisk(page, { full: false })
    await page.evaluate(() => window.fakeHost.signIn())
    await words(page).getByText('还没存').waitFor()
    await saveFailed(page).waitFor({ state: 'detached' })
    assert.deepEqual(await savedWords(page), ['还没存'])
  })

  check('a restored session accepts tray navigation even when the final password change is unconfirmed', async (page) => {
    await openHost(page)
    await page.evaluate(() => window.fakeHost.expire())
    await page.getByRole('dialog', { name: '重新登录' }).getByRole('button', { name: '忘记密码' }).click()
    await page.locator('[data-login-field="u"]').fill('member@example.test')
    await page.getByRole('button', { name: '发送邮件' }).click()
    await page.locator('[data-login-field="lnk"]').fill('https://example.test/user/reset?token=example-reset')
    await page.locator('[data-login-field="npw"]').fill('example-password')
    await page.getByRole('button', { name: '保存并登录' }).click()
    await page.getByRole('textbox', { name: '6 位验证码' }).fill('123456')
    await page.locator('.composer').waitFor()
    await openCanvas(page)
    await newBoard(page).waitFor()
    await page.evaluate(() => window.fakeHost.requestHome())
    await page.locator('.composer').or(page.getByText('请先完成登录或切换账号')).waitFor()
    assert.equal(await page.locator('.composer').isVisible(), true)
  })

  check('a second expiry asks again before leaving an unsaved board after password recovery', async (page) => {
    await openHost(page, { full: true })
    await page.evaluate(() => window.fakeHost.expire())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.getByRole('button', { name: '忘记密码' }).click()
    await page.getByRole('heading', { name: '找回密码' }).waitFor()
    await page.evaluate(() => window.fakeHost.signIn())
    await openCanvas(page)
    await draw(page, '还没存')
    await saveFailed(page).waitFor()
    await page.evaluate(() => window.fakeHost.expire(4))
    await relogin.or(page.getByRole('heading', { name: '找回密码' })).waitFor()
    assert.equal(await relogin.isVisible(), true)
    await relogin.getByRole('button', { name: '忘记密码' }).click()
    const ask = page.getByRole('dialog', { name: '继续登录' })
    await ask.getByText('有 1 个画布还没存上，登录别的账号后就没了').waitFor()
    await ask.getByRole('button', { name: '取消' }).click()
    await words(page).getByText('还没存').waitFor()
  })

  check('a new expiry before the next paint does not reuse the password recovery step', async (page) => {
    await openHost(page)
    await page.evaluate(() => window.fakeHost.expire())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.getByRole('button', { name: '忘记密码' }).click()
    await page.getByRole('heading', { name: '找回密码' }).waitFor()
    await page.evaluate(() => {
      window.fakeHost.signIn(true)
      window.fakeHost.expire(4)
    })
    await relogin.waitFor()
    assert.equal(await page.getByRole('heading', { name: '找回密码' }).count(), 0)
  })

  check('an expiry confirmation still open when the session recovers is not reused on the next expiry', async (page) => {
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '还没存')
    await saveFailed(page).waitFor()
    await page.evaluate(() => window.fakeHost.expire())
    const relogin = page.getByRole('dialog', { name: '重新登录' })
    await relogin.getByRole('button', { name: '忘记密码' }).click()
    const ask = page.getByRole('dialog', { name: '继续登录' })
    await ask.waitFor()
    await page.evaluate(() => window.fakeHost.signIn())
    await ask.waitFor({ state: 'detached' })
    await page.evaluate(() => window.fakeHost.expire(4))
    await relogin.or(ask).first().waitFor()
    assert.equal(await ask.count(), 0)
    await relogin.getByRole('button', { name: '切换账号' }).click()
    await page.getByRole('dialog', { name: '切换账号' }).getByText('有 1 个画布还没存上，切换账号后就没了').waitFor()
  })

  check('a computer that refuses every folder says why and does not keep asking', async (page) => {
    await openHost(page, { folder: 'missing', refused: true })
    await openCanvas(page)
    await folderPage(page).getByRole('button', { name: '选择位置' }).click()
    const dialog = page.getByRole('dialog', { name: '选择素材文件夹' })
    await dialog.getByRole('button', { name: '使用此位置' }).click()
    await dialog.getByText('素材位置或清单无法核实，请核对。').waitFor()
    await dialog.getByRole('button', { name: '关闭' }).click()
    await folderPage(page).getByRole('alert').getByText('素材位置或清单无法核实，请核对。').waitFor()
    await folderPage(page).getByText('选好以前画布打不开').waitFor()
    await allBoards(page).click()
    assert.equal(await dialog.count(), 0)
    assert.equal((await called(page, 'chooseFolder')).length, 1)
    assert.equal(await newBoard(page).count(), 0)
  })

  // ---- 「上一次的结果还没核对清楚」：「重新生成」会再扣一次，刚出来时手可能还在连点。 ----

  /** 两张没做成的图，早先那一次扣没扣还说不准，所以点「重试」会先问。 */
  function unclearWork(asks = 0) {
    const place = 'C 盘 · 星芒AI素材'
    const turn = { projectId: 'b1', place: 'board', createdAt: '2026-12-26T02:00:00.000Z', prompt: '一杯咖啡', modelId: 'gpt-image-2', modelName: 'GPT Image 2', referenceAssetIds: [] }
    const { projectId, ...pageTurn } = turn
    const node = { kind: 'image', y: 0, width: 240, height: 180, state: 'failed' }
    return {
      place,
      projects: [{ projectId, place, name: '海报', updatedAt: turn.createdAt, document: { nodes: [{ ...node, id: 'n1', title: '左', x: 0, operationId: 'o1' }, { ...node, id: 'n2', title: '右', x: 400, operationId: 'o2' }], edges: [] } }],
      paid: {
        asks,
        turns: [
          { ...turn, turnId: 't1', outputs: [{ outputId: 'o1', status: 'failed', charge: 'unknown' }, { outputId: 'o2', status: 'failed', charge: 'unknown' }] },
          { ...pageTurn, turnId: 't2', place: 'kit', referenceAssetIds: ['product'], outputs: [{ outputId: 'o3', status: 'failed', charge: 'unknown', kitItem: 'main' }] },
          { ...pageTurn, turnId: 't3', place: 'image', outputs: [{ outputId: 'o4', status: 'failed', charge: 'unknown' }, { outputId: 'o5', status: 'failed', charge: 'unknown' }] },
        ],
      },
    }
  }
  const unclear = (page) => page.locator('.canvas-unresolved')
  const startNew = (page) => unclear(page).getByRole('button', { name: '重新生成' })
  const retryOf = (page, title) => page.locator('[data-node]', { hasText: title }).getByRole('button', { name: '重试' })
  /** 真发出去、会扣费的那几次。 */
  const paidFor = async (page) => [...await called(page, 'generateImages'), ...await called(page, 'generateKit')].filter(([input]) => input.startNew).length
  async function centerOf(target, timeout) {
    const { x, y, width, height } = await target.boundingBox({ timeout })
    return [Math.round(x + width / 2), Math.round(y + height / 2)]
  }
  /** 跟客户的手一样，两下隔 0.16 秒，鼠标不动。第二下要等弹窗在了再点，不然测不到它。 */
  async function clickTwice(page, [x, y]) {
    await page.mouse.click(x, y)
    await page.waitForTimeout(160)
    await unclear(page).waitFor()
    await page.mouse.click(x, y)
  }
  /** 按钮还灰着就点：`click()` 会等到它能点为止，客户的手不会等。 */
  const clickNow = async (page) => page.mouse.click(...await centerOf(startNew(page), 1_000))
  const focused = (page) => page.evaluate(() => document.activeElement.textContent)
  /** 让页面卡一秒半。这期间点的、按的都排在后面，等它缓过来才轮到。 */
  async function getStuck(page) {
    await page.evaluate(() => { setTimeout(() => { for (const until = performance.now() + 1500; performance.now() < until;); }, 0) })
    await page.waitForTimeout(60)
  }
  /** 停手一秒，再多给一点：慢机器上弹窗画出来得晚。 */
  const stopClicking = (page) => page.waitForTimeout(1500)
  async function openUnclearBoard(page, asks) {
    await openHost(page, unclearWork(asks))
    await openCanvas(page)
    await cards(page).first().click()
    await retryOf(page, '左').waitFor()
  }
  /**
   * `act` 里弹窗出来，又马上点了它。机器卡住、前后真的过了一秒的那次不算，重来。
   * 过了一秒按钮就亮了，点下去弹窗会关，后面的几下找不到它而报错：那也是没赶上，不是软件不对。
   */
  async function withinOneSecond(prepare, act) {
    let late
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const ready = await prepare()
      const began = performance.now()
      try {
        await act(ready)
        if (performance.now() - began < 1000) return
      } catch (error) {
        if (performance.now() - began < 1000) throw error
        late = error
      }
    }
    throw new Error('the machine was never quick enough to click within a second', { cause: late })
  }

  function queuedWork() {
    const disk = unclearWork()
    for (const node of disk.projects[0].document.nodes) node.state = 'running'
    const [board, kit] = disk.paid.turns
    board.outputs = [{ outputId: 'o1', status: 'queued' }, { outputId: 'o2', status: 'running' }]
    kit.outputs = [{ outputId: 'o3', status: 'queued', kitItem: 'main' }, { outputId: 'o6', status: 'running', kitItem: 'banner' }]
    return disk
  }

  for (const place of ['board', 'kit']) {
    check(`cancelling a queued ${place} picture never resubmits it or stops the running one`, async (page) => {
      await openHost(page, queuedWork())
      await openCanvas(page)
      if (place === 'board') await cards(page).first().click()
      else await page.locator('.xm-column').getByRole('button', { name: '商品套图' }).click()
      const cancel = page.getByRole('button', { name: '取消排队' })
      await cancel.waitFor()
      const submitted = page.getByText('已提交，做好后扣费')
      await submitted.waitFor()
      await cancel.click()
      await page.getByText('已取消，未扣费').waitFor()
      const again = page.getByRole('button', { name: '重新生成', exact: true })
      assert.equal(await again.getAttribute('aria-disabled'), 'true')
      await page.mouse.click(...await centerOf(again))
      assert.deepEqual(await called(page, 'stopTurn'), [[place === 'board' ? { projectId: 'b1', turnId: 't1', outputId: 'o1' } : { turnId: 't2', outputId: 'o3' }]])
      assert.equal(await cancel.count(), 0)
      assert.equal(await submitted.count(), 1)
      assert.equal((await called(page, place === 'board' ? 'generateImages' : 'generateKit')).length, 0)
    })
  }

  check('a rejected board picture focuses the description without resending or losing a newer draft', async (page) => {
    const disk = unclearWork()
    disk.paid.turns[0].outputs[0] = { outputId: 'o1', status: 'rejected', charge: 'unknown' }
    disk.paid.turns[0].outputs[1].customerMessage = '参考图过大，请换一张。'
    await openHost(page, disk)
    await openCanvas(page)
    await cards(page).first().click()
    const left = page.locator('[data-node="n1"]')
    const edit = left.getByRole('button', { name: '改描述' })
    const prompt = page.locator('.canvas-board-prompt textarea')
    await edit.waitFor()
    assert.match(await left.innerText(), /描述没通过审核，换个说法再试/)
    assert.match(await left.innerText(), /可能已扣费/)
    assert.equal(await retryOf(page, '左').count(), 0)
    await edit.click()
    assert.equal(await prompt.inputValue(), '一杯咖啡')
    assert.equal(await prompt.evaluate((field) => document.activeElement === field), true)
    await prompt.fill('另一句还没写完')
    await edit.click()
    assert.equal(await prompt.inputValue(), '另一句还没写完')
    assert.deepEqual(await called(page, 'generateImages'), [])
    const right = page.locator('[data-node="n2"]')
    assert.match(await right.innerText(), /参考图过大，请换一张。/)
    await retryOf(page, '右').click()
    await unclear(page).getByText(/上一次可能已经扣费，再生成一次？/).waitFor()
    await unclear(page).getByRole('button', { name: '先不生成' }).click()
    await unclear(page).waitFor({ state: 'detached' })
    assert.equal(await paidFor(page), 0)
    assert.equal(await prompt.inputValue(), '另一句还没写完')
  })

  check('the first cancel right after a board retry stops only that new picture once', async (page) => {
    const disk = queuedWork()
    disk.paid.board = 'queue-retry'
    disk.projects[0].document.nodes[0].state = 'failed'
    disk.paid.turns[0].outputs[0] = { outputId: 'o1', status: 'failed', charge: 'not-charged' }
    disk.hold = 'stopTurn'
    const left = page.locator('[data-node="n1"]')
    const cancel = left.getByRole('button', { name: '取消排队' })
    let first
    await withinOneSecond(async () => {
      await openHost(page, disk)
      await openCanvas(page)
      await cards(page).first().click()
      await retryOf(page, '左').waitFor()
    }, async () => {
      await retryOf(page, '左').click()
      await cancel.click()
      first = await called(page, 'stopTurn')
      // 还没收到回话就又点了一次。
      await cancel.click()
    })
    const retry = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).paid.turns.at(-1))
    assert.deepEqual(first, [[{ projectId: 'b1', turnId: retry.turnId, outputId: retry.outputs[0].outputId }]])
    assert.deepEqual(await called(page, 'stopTurn'), first)
    await page.evaluate(() => window.fakeHost.release())
    await left.getByText('已取消，未扣费').waitFor()
    await page.locator('[data-node="n2"]').getByText('已提交，做好后扣费').waitFor()
    const requests = await called(page, 'generateImages')
    assert.equal(requests.length, 1)
    assert.equal(requests[0][0].retryOutputId, 'o1')
  })

  check('deleting a queued board node cancels its picture and undo never queues it again', async (page) => {
    await openHost(page, queuedWork())
    await openCanvas(page)
    await cards(page).first().click()
    const left = page.locator('[data-node="n1"]')
    await left.getByText('排队中').click()
    await page.keyboard.press('Delete')
    await left.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'stopTurn'), [[{ projectId: 'b1', turnId: 't1', outputId: 'o1' }]])
    await page.keyboard.press('Control+z')
    await left.getByText('已取消，未扣费').waitFor()
    assert.equal((await called(page, 'generateImages')).length, 0)
  })

  check('cutting a queued board node explains cancellation and how to move it instead', async (page) => {
    await openHost(page, queuedWork())
    await openCanvas(page)
    await cards(page).first().click()
    const left = page.locator('[data-node="n1"]')
    await left.getByText('排队中').click()
    await page.keyboard.press('ControlOrMeta+x')
    await left.waitFor({ state: 'detached' })
    const notice = page.locator('.xm-toast')
    assert.match(await notice.innerText(), /剪切.*取消排队.*拖动/)
    await notice.getByRole('button', { name: '撤销' }).click()
    await left.getByText('已取消，未扣费').waitFor()
    assert.deepEqual(await called(page, 'stopTurn'), [[{ projectId: 'b1', turnId: 't1', outputId: 'o1' }]])
    assert.equal((await called(page, 'generateImages')).length, 0)
  })

  for (const count of [2, 3]) {
    check(`undoing deletion keeps all ${count} cancelled board pictures in place after reopening`, async (page) => {
      const disk = queuedWork()
      const [turn] = disk.paid.turns
      turn.outputs[1].status = 'queued'
      if (count === 3) {
        const { nodes } = disk.projects[0].document
        nodes.push({ ...nodes[0], id: 'n3', title: '下', y: 280, operationId: 'third' })
        turn.outputs.push({ outputId: 'third', status: 'queued' })
      }
      await openHost(page, disk)
      await openCanvas(page)
      await cards(page).first().click()
      const nodes = page.locator('[data-node]')
      const positions = () => nodes.evaluateAll((items) => items.map(({ dataset, style }) => [dataset.node, style.left, style.top]))
      const label = nodes.first().getByText('排队中')
      await label.click()
      await page.keyboard.press('Control+a')
      const before = await positions()
      if (count === 2) {
        await label.click({ button: 'right' })
        await page.getByRole('menuitem', { name: '删除' }).click()
      } else await page.keyboard.press('Delete')
      await nodes.first().waitFor({ state: 'detached' })
      if (count === 2) await page.locator('.xm-toast').getByRole('button', { name: '撤销' }).click()
      else await page.keyboard.press('Control+z')
      const restored = nodes.getByText('已取消，未扣费').nth(count - 1)
      await restored.waitFor()
      assert.deepEqual(await positions(), before)
      assert.deepEqual(await called(page, 'stopTurn'), turn.outputs.map(({ outputId }) => [{ projectId: 'b1', turnId: 't1', outputId }]))
      assert.equal((await called(page, 'generateImages')).length, 0)
      await page.waitForFunction((count) => {
        const { nodes } = JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0].document
        return nodes.length === count && nodes.every(({ state }) => state === 'failed')
      }, count)
      await reopen(page)
      await cards(page).first().click()
      await restored.waitFor()
      assert.deepEqual(await positions(), before)
      assert.equal((await called(page, 'generateImages')).length, 0)
      assert.equal((await called(page, 'stopTurn')).length, 0)
    })
  }

  check('double clicking a retry on the board never pays, even with the paid button right under the mouse', async (page) => {
    await withinOneSecond(async () => {
      await openUnclearBoard(page)
      await retryOf(page, '左').click()
      const under = await centerOf(startNew(page))
      await page.keyboard.press('Escape')
      await unclear(page).waitFor({ state: 'detached' })
      // 把画布滚到「重试」正好在那个位置。
      const [x, y] = await centerOf(retryOf(page, '左'))
      await page.locator('[data-node]', { hasText: '左' }).hover({ position: { x: 12, y: 12 } })
      await page.mouse.wheel(x - under[0], y - under[1])
      await page.waitForFunction(([left, top]) => document.elementFromPoint(left, top)?.closest('button')?.textContent === '重试', under)
      await stopClicking(page)
      return under
    }, (under) => clickTwice(page, under))
    assert.equal(await paidFor(page), 0)

    // 停手看过了再点就算，只发一次。
    await stopClicking(page)
    await startNew(page).click()
    await unclear(page).waitFor({ state: 'detached' })
    assert.equal(await paidFor(page), 1)
  })

  check('a click made while the computer was stuck drawing the question does not pay when its turn comes', async (page) => {
    let clicks = []
    await withinOneSecond(async () => {
      await Promise.all(clicks)
      await openUnclearBoard(page)
      await retryOf(page, '左').click()
      const under = await centerOf(startNew(page))
      await page.keyboard.press('Escape')
      await unclear(page).waitFor({ state: 'detached' })
      await stopClicking(page)
      await page.evaluate(() => new MutationObserver((changes, observer) => {
        if (!document.querySelector('.canvas-unresolved')) return
        observer.disconnect()
        const until = performance.now() + 1500
        while (performance.now() < until);
      }).observe(document.body, { childList: true, subtree: true }))
      return [await centerOf(retryOf(page, '左')), under]
    }, async ([retry, under]) => {
      // 页面卡着就不回话，第一下不能等。
      clicks = [page.mouse.click(...retry)]
      await page.waitForTimeout(160)
      clicks.push(page.mouse.click(...under))
    })
    await Promise.all(clicks)
    assert.equal(await unclear(page).count(), 1)
    assert.equal(await paidFor(page), 0)
  })

  /** 弹窗已经在屏幕上了电脑才卡住，这时候点「重新生成」。`aim` 先对准，回来的那个才真点。 */
  async function pressWhileStuck(page, aim) {
    let pressed
    await withinOneSecond(async () => {
      await pressed
      await openUnclearBoard(page)
    }, async () => {
      await retryOf(page, '左').click()
      await unclear(page).waitFor()
      const press = await aim()
      await getStuck(page)
      // 页面卡着就不回话，不能等。
      pressed = press()
    })
    await pressed
    assert.equal(await paidFor(page), 0)
    await startNew(page).click()
    assert.equal(await paidFor(page), 1)
  }

  check('a click while the computer is stuck behind the question does not pay when its turn comes', (page) => pressWhileStuck(page, async () => {
    const under = await centerOf(startNew(page))
    return () => page.mouse.click(...under)
  }))

  check('Enter while the computer is stuck behind the question does not pay when its turn comes', (page) => pressWhileStuck(page, async () => {
    await page.keyboard.press('Tab')
    assert.equal(await focused(page), '重新生成')
    return () => page.keyboard.press('Enter')
  }))

  check('the paid button is grey while it does not count, and can still be reached and read out', async (page) => {
    const look = () => startNew(page).evaluate((element) => {
      const { color, cursor } = getComputedStyle(element)
      return { grey: element.getAttribute('aria-disabled'), disabled: element.disabled, color, cursor }
    })
    let waiting
    await withinOneSecond(() => openUnclearBoard(page), async () => {
      await retryOf(page, '左').click()
      await unclear(page).waitFor()
      waiting = await look()
      await page.keyboard.press('Tab')
      assert.equal(await focused(page), '重新生成')
    })
    assert.deepEqual({ ...waiting, color: '' }, { grey: 'true', disabled: false, color: '', cursor: 'default' })
    await page.waitForFunction(() => !document.querySelector('.canvas-unresolved [aria-disabled]'))
    // 变亮的时候光标还在上面，不用再挪一次。
    assert.equal(await focused(page), '重新生成')
    await stopClicking(page)
    const ready = await look()
    assert.equal(ready.cursor, 'pointer')
    assert.notEqual(ready.color, waiting.color)
    await page.keyboard.press('Enter')
    assert.equal(await paidFor(page), 1)
  })

  check('clicking the grey button over and over does not put it off', async (page) => {
    await withinOneSecond(() => openUnclearBoard(page), async () => {
      await retryOf(page, '左').click()
      await unclear(page).waitFor()
      for (let count = 0; count < 4; count += 1) {
        await page.waitForTimeout(150)
        await clickNow(page)
      }
    })
    assert.equal(await paidFor(page), 0)
    // 一变亮就能点，不用再等一秒。
    await startNew(page).click()
    assert.equal(await paidFor(page), 1)
  })

  check('a deleted running picture can be saved from generation history without sending it again', async (page) => {
    const disk = unclearWork()
    const turn = disk.paid.turns[0]
    disk.paid.board = 'success'
    disk.projects[0].document.nodes[0].state = 'running'
    turn.outputs[0] = { outputId: 'o1', status: 'running' }
    await openHost(page, disk)
    await openCanvas(page)
    await cards(page).first().click()
    const left = page.locator('[data-node="n1"]')
    await left.getByText('已提交', { exact: false }).click()
    await page.keyboard.press('Delete')
    await left.waitFor({ state: 'detached' })
    assert.equal(await page.getByText(/已删除.*生成记录/).count(), 1)
    await page.getByRole('button', { name: '生成记录' }).click()
    const history = page.getByRole('dialog', { name: '生成记录' })
    await history.getByText('正在生成').waitFor()
    turn.outputs[0].status = 'unsaved'
    await page.evaluate((changed) => window.fakeHost.turnChanged(changed), turn)
    await history.getByRole('button', { name: '重新保存' }).click()
    await history.getByRole('button', { name: '添加到画布' }).click()
    await history.waitFor({ state: 'detached' })
    await page.locator('[data-node] img').first().waitFor()
    assert.deepEqual(await called(page, 'checkOutput'), [[{ turnId: 't1', outputId: 'o1', projectId: 'b1' }]])
    assert.deepEqual(await called(page, 'generateImages'), [])
  })

  check('edit generation history keeps recovery available without the source drive', async (page) => {
    const disk = unclearWork()
    const turn = { ...disk.paid.turns[2], place: 'edit', referenceAssetIds: ['source'], outputs: [{ outputId: 'o6', status: 'unsaved' }] }
    disk.paid.turns = [turn]
    await openHost(page, disk)
    await openCanvas(page)
    await page.locator('.xm-column').getByRole('button', { name: '修改图片' }).click()
    await page.getByText('选择要修改的图片').waitFor()
    assert.equal(await page.getByRole('button', { name: '生成记录' }).count(), 1)
    await page.getByRole('button', { name: '生成记录' }).click()
    const history = page.getByRole('dialog', { name: '生成记录' })
    await history.getByRole('button', { name: '重新保存' }).click()
    await history.getByRole('button', { name: '下载' }).waitFor()
    assert.deepEqual(await called(page, 'checkOutput'), [[{ turnId: 't3', outputId: 'o6' }]])
    assert.deepEqual(await called(page, 'generateImages'), [])
  })

  check('two quick image retries only retire the accepted output even with identical prompts', async (page) => {
    const disk = unclearWork()
    disk.hold = 'generateImages'
    disk.paid.acceptImmediately = true
    await openHost(page, disk)
    await openCanvas(page)
    await page.locator('.xm-column').getByRole('button', { name: '生成图片' }).click()
    const retry = (index) => page.locator('.canvas-output').nth(index).getByRole('button', { name: '重试' })
    await retry(0).click()
    await retry(1).evaluate((button) => button.click())
    await page.evaluate(() => window.fakeHost.release())
    await page.locator('.canvas-output', { hasText: '正在生成' }).waitFor()
    assert.deepEqual((await called(page, 'generateImages')).map(([input]) => input.retryOutputId), ['o4'])
    assert.deepEqual([await retry(0).count(), await retry(1).count()], [0, 1])
  })

  check('a picture that is being made again keeps no old retry behind the question', async (page) => {
    await openHost(page, unclearWork())
    await openCanvas(page)
    await page.locator('.xm-column').getByRole('button', { name: '生成图片' }).click()
    const retry = (index) => page.locator('.canvas-output').nth(index).getByRole('button', { name: '重试' })
    // 说了先不生成的，还能再重试。
    await retry(0).click()
    await unclear(page).waitFor()
    await page.keyboard.press('Escape')
    await unclear(page).waitFor({ state: 'detached' })
    assert.equal(await retry(0).count(), 1)

    // 弹窗关了，光标回到点它出来的那个「重试」上：连按两下回车，第二下不能又问一遍。
    await retry(1).click()
    await unclear(page).waitFor()
    await page.keyboard.press('Tab')
    await stopClicking(page)
    await page.keyboard.press('Enter')
    await page.waitForTimeout(160)
    await page.keyboard.press('Enter')
    await page.locator('.canvas-output', { hasText: '正在生成' }).waitFor()
    assert.equal(await unclear(page).count(), 0)
    assert.equal(await retry(1).count(), 0)
    assert.deepEqual((await called(page, 'generateImages')).map(([{ retryOutputId, startNew: insisted }]) => [retryOutputId, insisted]), [['o4', undefined], ['o5', undefined], ['o5', true]])

    // 同一轮里另一张没重做的不受影响，它也重做了以后两张都没有。
    await retry(0).click()
    await startNew(page).click()
    await page.locator('.canvas-output', { hasText: '正在生成' }).nth(1).waitFor()
    assert.equal(await page.locator('.canvas-output').getByRole('button', { name: '重试' }).count(), 0)
    assert.equal(await paidFor(page), 2)
  })

  check('the kit asks the same way, and a hurried click on the paid button does not count', async (page) => {
    await withinOneSecond(async () => {
      await openHost(page, unclearWork())
      await openCanvas(page)
      await page.locator('.xm-column').getByRole('button', { name: '商品套图' }).click()
      await page.locator('.canvas-kit-form button').first().click()
      await page.locator('.canvas-kit-result').getByRole('button', { name: '重试' }).waitFor()
    }, async () => {
      await page.locator('.canvas-kit-result').getByRole('button', { name: '重试' }).click()
      await clickNow(page)
    })
    assert.equal(await paidFor(page), 0)
    await stopClicking(page)
    await startNew(page).click()
    await unclear(page).waitFor({ state: 'detached' })
    assert.deepEqual((await called(page, 'generateKit')).map(([input]) => input.startNew), [undefined, true])
  })

  check('Enter on the paid button does not count either in the first second', async (page) => {
    await withinOneSecond(() => openUnclearBoard(page), async () => {
      await retryOf(page, '左').click()
      await unclear(page).waitFor()
      // 一出来停在「先不生成」上，要自己挪过去才按得到。
      assert.equal(await focused(page), '先不生成')
      await page.keyboard.press('Tab')
      assert.equal(await focused(page), '重新生成')
      await page.keyboard.press('Enter')
    })
    assert.equal(await paidFor(page), 0)
    await stopClicking(page)
    await page.keyboard.press('Enter')
    await unclear(page).waitFor({ state: 'detached' })
    assert.equal(await paidFor(page), 1)
  })

  check('each new question counts its own second, however long the one before was open', async (page) => {
    await withinOneSecond(async () => {
      await openUnclearBoard(page)
      await retryOf(page, '左').click()
      await unclear(page).waitFor()
      await stopClicking(page)
      await unclear(page).getByRole('button', { name: '先不生成' }).click()
      await unclear(page).waitFor({ state: 'detached' })
    }, async () => {
      await retryOf(page, '右').click()
      await clickNow(page)
    })
    assert.equal(await paidFor(page), 0)
  })

  check('double clicking the paid button pays once when the same question comes straight back', async (page) => {
    // 又问一遍的那个「重新生成」就在同一个地方。
    await withinOneSecond(async () => {
      await openUnclearBoard(page, 1)
      await retryOf(page, '左').click()
      await unclear(page).waitFor()
      await stopClicking(page)
      return centerOf(startNew(page))
    }, (under) => clickTwice(page, under))
    // 第一下算了，又问了一遍；第二下落在新出来的弹窗上，不算，弹窗还开着。
    assert.equal(await paidFor(page), 1)
    assert.equal(await unclear(page).count(), 1)
  })

  check('not generating again answers at once, by mouse, by Enter and by Escape', async (page) => {
    const ways = {
      '先不生成': () => unclear(page).getByRole('button', { name: '先不生成' }).click(),
      Enter: () => page.keyboard.press('Enter'),
      Escape: () => page.keyboard.press('Escape'),
    }
    await openUnclearBoard(page)
    for (const [way, leave] of Object.entries(ways)) {
      // 「重试」自己也数着一秒。
      await page.waitForTimeout(1100)
      await retryOf(page, '左').click()
      await unclear(page).waitFor()
      // 点外面不关，也不发。
      await page.mouse.click(5, 300)
      assert.equal(await unclear(page).count(), 1, way)
      await leave()
      await unclear(page).waitFor({ state: 'detached' })
    }
    assert.equal((await called(page, 'generateImages')).length, 3)
    assert.equal(await paidFor(page), 0)
  })

  check('a locked backup explains why the board did not generate and keeps the prompt', async (page) => {
    const writeFailure = '画布没有存上，备份正被占用，请关闭使用它的程序后重试。'
    await openHost(page, { writeFailure, paid: { turns: [], asks: 0 } })
    await openCanvas(page)
    await page.locator('.xm-column').getByRole('button', { name: '提示词库' }).click()
    await page.getByRole('button', { name: '添加到画布，暖橙水果' }).click()
    await saveFailed(page).waitFor()
    await page.locator('.canvas-board-prompt').getByRole('button', { name: /^生成/ }).click()
    await page.locator('.xm-toast').getByText(writeFailure + '这次没有生成。').waitFor()
    assert.equal((await called(page, 'generateImages')).length, 0)
    await setDisk(page, { writeFailure: null })
    await saveFailed(page).click()
    await saveFailed(page).waitFor({ state: 'detached' })
    assert.deepEqual(await savedWords(page), ['暖橙背景，橙子切片'])
  })

  check('a finished picture outside the asset list can be saved from the notice without generating again', async (page) => {
    const { paid } = unclearWork()
    await openHost(page, { paid })
    await openCanvas(page)
    await newBoard(page).waitFor()
    const customerMessage = '图片已生成，暂时没有列入「我的素材」。图片清单没有存上，备份正被占用，请关闭使用它的程序后重试。'
    await page.evaluate((turn) => window.fakeHost.turnChanged(turn), {
      ...paid.turns[0], outputs: [{ outputId: 'o1', assetId: 'stored', status: 'done', customerMessage }],
    })
    const toast = page.locator('.xm-toast')
    await toast.getByText(customerMessage).waitFor()
    assert.equal((await called(page, 'exportPictures')).length, 0)
    await toast.getByRole('button', { name: '保存图片' }).click()
    assert.deepEqual(await called(page, 'exportPictures'), [[{ assetIds: ['stored'] }]])
    assert.equal((await called(page, 'generateImages')).length, 0)
  })

  check('the prompt shelf explains recovery and keeps the available prompts usable', async (page) => {
    for (const [promptRecovery, message] of [['backup', '已从备份读取提示词收藏'], ['damaged', '没有可用的备份']]) {
      await openHost(page, { promptRecovery, paid: { turns: [], asks: 0 } })
      await openCanvas(page)
      await page.locator('.xm-column').getByRole('button', { name: '提示词库' }).click()
      await page.locator('.xm-toast').getByText(message).waitFor()
      await page.getByRole('button', { name: '添加到画布，暖橙水果' }).click()
      await words(page).getByText('暖橙背景，橙子切片').last().waitFor()
      assert.equal((await called(page, 'generateImages')).length, 0)
    }
  })

  check('saved prompts have their own delete action and undo survives a list reload', async (page) => {
    const mine = { promptId: crypto.randomUUID(), origin: 'mine', category: '我的', title: '湖面', text: '湖面\n清晨的雾', favorite: true }
    const preset = { promptId: 'food-cream-cake', origin: 'official', category: '食物', title: '蛋糕', text: '草莓', favorite: true }
    await openHost(page, { prompts: [mine, preset] })
    await openCanvas(page)
    const library = page.locator('.xm-column').getByRole('button', { name: '提示词库' })
    await library.click()
    const saved = page.locator('.canvas-prompts .canvas-card', { hasText: mine.title })
    await saved.waitFor()
    assert.equal(await saved.getByRole('button', { name: '取消收藏' }).count(), 0)
    await page.getByRole('button', { name: '取消收藏' }).click()
    assert.deepEqual(await called(page, 'setPromptFavorite'), [[{ promptId: preset.promptId, favorite: false }]])
    assert.deepEqual(await called(page, 'deletePrompt'), [])
    await saved.getByRole('button', { name: '删除提示词' }).click()
    await saved.waitFor({ state: 'detached' })
    assert.deepEqual(await called(page, 'deletePrompt'), [[{ promptId: mine.promptId }]])
    await allBoards(page).click()
    await library.click()
    await page.getByRole('button', { name: '添加到画布，蛋糕' }).waitFor()
    assert.equal(await saved.count(), 0)
    await page.locator('.xm-toast').getByRole('button', { name: '撤销' }).click()
    await saved.waitFor()
    assert.deepEqual(await called(page, 'savePrompt'), [[{ title: mine.title, text: mine.text, category: mine.category }]])
    await reopen(page)
    await library.click()
    await saved.waitFor()
    assert.equal(await page.getByRole('button', { name: '收藏', exact: true }).count(), 1)
  })

  for (const twice of [true, false]) {
    check(`prompt undo after visiting home restores ${twice ? 'both deletions' : 'the first deletion'} in the current and reopened library`, async (page) => {
      const prompts = ['雨巷', '山水'].map((title) => ({ promptId: crypto.randomUUID(), origin: 'mine', category: '我的', title, text: `${title}\n水墨`, favorite: true }))
      const library = page.locator('.xm-column').getByRole('button', { name: '提示词库' })
      const card = (title) => page.locator('.canvas-prompts .canvas-card', { hasText: title })
      const undo = page.locator('.xm-toast').getByRole('button', { name: '撤销' })
      async function remove(title) {
        await card(title).getByRole('button', { name: '删除提示词' }).click()
        await card(title).waitFor({ state: 'detached' })
        await undo.waitFor()
      }
      await openHost(page, { prompts })
      await openCanvas(page)
      await library.click()
      await remove('雨巷')
      await page.getByRole('button', { name: '首页' }).first().click()
      await page.locator('.composer').waitFor()
      await openCanvas(page)
      await library.click()
      await card('山水').waitFor()
      assert.equal(await undo.isVisible(), true)
      if (twice) {
        await remove('山水')
        assert.match(await page.locator('.xm-toast').innerText(), /已删除 2 条提示词/)
      }
      await undo.click()
      await card('雨巷').waitFor()
      await card('山水').waitFor()
      const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).prompts)
      assert.deepEqual(saved.map(({ title }) => title), ['雨巷', '山水'])
      assert.deepEqual(await called(page, 'savePrompt'), prompts.slice(0, twice ? 2 : 1).map(({ title, text, category }, index) =>
        [{ title, text, category, ...(index ? { afterPromptId: saved[0].promptId } : {}) }]))
      await reopen(page)
      await library.click()
      for (const { title } of prompts) await card(title).waitFor()
      assert.equal(await page.locator('.canvas-prompts .canvas-card').count(), 2)
      assert.deepEqual(await page.locator('.canvas-prompts .canvas-card b').allTextContents(), ['雨巷', '山水'])
    })
  }

  for (const change of ['login expires', 'account changes']) {
    check(`prompt undo disappears when the ${change} away from the canvas`, async (page) => {
      const mine = { promptId: crypto.randomUUID(), origin: 'mine', category: '我的', title: '湖面', text: '湖面', favorite: true }
      await openHost(page, { prompts: [mine] })
      await openCanvas(page)
      await page.locator('.xm-column').getByRole('button', { name: '提示词库' }).click()
      await page.getByRole('button', { name: '删除提示词' }).click()
      const undo = page.locator('.xm-toast button').filter({ hasText: '撤销' })
      await undo.waitFor()
      await page.getByRole('button', { name: '首页' }).first().click()
      await page.locator('.composer').waitFor()
      if (change === 'login expires') {
        await page.evaluate(() => window.fakeHost.expire())
        await page.getByRole('dialog', { name: '重新登录' }).waitFor()
      } else {
        await page.getByRole('button', { name: '示例' }).first().click()
        await page.getByTitle('切换账号').click()
        await page.getByRole('menuitemradio', { name: /小林/ }).click()
        await page.getByRole('button', { name: '小林' }).first().waitFor()
      }
      assert.equal(await undo.count(), 0)
      assert.deepEqual(await called(page, 'savePrompt'), [])
    })
  }

  check('a double click in the creation assistant deletes just one saved prompt and reopening it keeps undo', async (page) => {
    const prompts = ['橙香', '薄荷'].map((title) => ({ promptId: crypto.randomUUID(), origin: 'mine', category: '我的', title, text: title, favorite: true }))
    await openHost(page, { prompts })
    await openCanvas(page)
    await allBoards(page).click()
    await newBoard(page).click()
    const show = page.getByRole('button', { name: '创作助手', exact: true })
    await show.click()
    const assistant = page.locator('.canvas-assistant')
    const first = assistant.getByRole('button', { name: '添加到画布，橙香' })
    const next = assistant.getByRole('button', { name: '添加到画布，薄荷' })
    await first.waitFor()
    assert.equal(await assistant.getByRole('button', { name: '取消收藏' }).count(), 0)
    await assistant.getByRole('button', { name: '删除提示词' }).first().dblclick()
    await first.waitFor({ state: 'detached' })
    await assistant.getByRole('button', { name: '关闭创作助手' }).click()
    await show.click()
    await next.waitFor()
    assert.deepEqual(await called(page, 'deletePrompt'), [[{ promptId: prompts[0].promptId }]])
    await page.locator('.xm-toast').getByRole('button', { name: '撤销' }).click()
    await first.waitFor()
    assert.equal(await assistant.locator('.canvas-assistant-prompt').count(), 2)
    assert.equal(await page.locator('[data-node]').count(), 0)
  })

  const library = (page) => page.locator('.xm-column').getByRole('button', { name: '提示词库' })
  const undoPrompt = (page) => page.locator('.xm-toast').getByRole('button', { name: '撤销' })
  const promptTitles = ['雪山', '野花', '晴空']
  async function removeMiddlePrompt(page) {
    const prompts = promptTitles.map((title) => ({ promptId: crypto.randomUUID(), title, text: title + '水彩', category: '我的', origin: 'mine', favorite: true }))
    prompts.push({ promptId: 'orange', title: '暖橙水果', text: '暖橙背景，橙子切片', category: '商品图', origin: 'official', favorite: false })
    await openHost(page, { prompts })
    await openCanvas(page)
    await library(page).click()
    await page.locator('.canvas-prompts .canvas-card', { hasText: '野花' }).getByRole('button', { name: '删除提示词' }).click()
    await undoPrompt(page).waitFor()
  }

  check('undo restores an own prompt in place after reloading the library and keeps it on reopening', async (page) => {
    await removeMiddlePrompt(page)
    await allBoards(page).click()
    await library(page).click()
    const titles = page.locator('.canvas-prompts .canvas-card b')
    await page.locator('.canvas-prompts b', { hasText: '晴空' }).waitFor()
    await page.locator('.canvas-prompts .canvas-card', { hasText: '野花' }).waitFor({ state: 'detached' })
    assert.deepEqual(await titles.allTextContents(), ['雪山', '晴空', '暖橙水果'])
    await undoPrompt(page).click()
    const restored = page.locator('.canvas-prompts .canvas-card', { hasText: '野花水彩' }).getByRole('button', { name: '删除提示词' })
    await restored.waitFor({ timeout: 5_000 })
    assert.deepEqual(await titles.allTextContents(), [...promptTitles, '暖橙水果'])
    assert.equal((await called(page, 'savePrompt')).length, 1)
    await reopen(page)
    await library(page).click()
    await restored.waitFor()
    assert.deepEqual(await titles.allTextContents(), [...promptTitles, '暖橙水果'])
  })

  check('undo for an own prompt cannot save it after an account switch or a window restart', async (page) => {
    await removeMiddlePrompt(page)
    await page.getByRole('button', { name: '示例', exact: false }).first().click()
    await page.getByTitle('切换账号').click()
    await page.getByRole('menuitemradio', { name: /小林/ }).click()
    await page.locator('.composer').waitFor()
    assert.equal(await undoPrompt(page).count(), 0)
    assert.deepEqual(await called(page, 'savePrompt'), [])

    await removeMiddlePrompt(page)
    await reopen(page)
    await library(page).click()
    await page.locator('.canvas-prompts b', { hasText: '晴空' }).waitFor()
    assert.equal(await undoPrompt(page).count(), 0)
    assert.deepEqual(await page.locator('.canvas-prompts b').allTextContents(), ['雪山', '晴空', '暖橙水果'])
  })

  check('a prompt from the library arrives selected and ready to generate, with no board yet, one not opened and one already open', async (page) => {
    const place = 'C 盘 · 星芒AI素材'
    const stored = [{ projectId: crypto.randomUUID(), place, name: '早先的', updatedAt: '2026-12-27T00:00:00.000Z', document: { nodes: [], edges: [] } }]
    const useFromLibrary = async () => {
      await page.locator('.xm-column').getByRole('button', { name: '提示词库' }).click()
      await page.getByRole('button', { name: '添加到画布，暖橙水果' }).click()
      await words(page).getByText('暖橙背景，橙子切片').last().waitFor()
      // 头一秒灰着，跟别处一样；过了就能点，不用客户自己再去选那一格。
      await page.waitForFunction(() => {
        const button = [...document.querySelectorAll('.canvas-board-prompt button')].find(({ textContent }) => textContent.startsWith('生成'))
        return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true'
      }, null, { timeout: 5_000 })
      assert.equal(await page.locator('[data-node].selected').count(), 1)
      assert.equal((await called(page, 'generateImages')).length, 0)
    }
    for (const projects of [[], stored]) {
      await openHost(page, { projects, paid: { turns: [], asks: 0 } })
      await openCanvas(page)
      await useFromLibrary()
      // 这一张已经开过了，再放一条。
      await useFromLibrary()
    }
  })

  check('a picture left on the old drive says so on the board, and comes up by itself when the drive is back', async (page) => {
    const place = 'C 盘 · 星芒AI素材'
    const node = { kind: 'image', y: 0, width: 240, height: 180, assetId: 'left' }
    await openHost(page, { picturesElsewhere: true, projects: [{ projectId: 'b1', place, name: '海报', updatedAt: '2026-12-26T02:00:00.000Z', document: { nodes: [{ ...node, id: 'n1', title: '左', x: 0 }, { ...node, id: 'n2', title: '小', x: 400, width: 120, height: 90 }], edges: [] } }] })
    await openCanvas(page)
    await cards(page).first().click()
    const said = page.locator('[data-node]', { hasText: '图片在原来的素材文件夹里' })
    await said.first().waitFor()
    assert.equal(await said.count(), 2)
    // 说的话要整句看得见，不能出格。
    assert.equal(await said.first().locator('.canvas-node-state').evaluate((state) => state.scrollHeight <= state.clientHeight && state.scrollWidth <= state.clientWidth), true)

    await page.evaluate(() => {
      window.fakeHost.change({ picturesElsewhere: false })
      window.dispatchEvent(new Event('focus'))
    })
    await page.locator('[data-node] .canvas-node-body > img').nth(1).waitFor()
    assert.equal(await said.count(), 0)
  })

  check('messages stay clear of the title, the search box, the save warning and the column in the smallest window', async (page) => {
    await page.setViewportSize({ width: 960, height: 560 })
    await openHost(page, { full: true })
    await openCanvas(page)
    await draw(page, '还没存')
    const toast = page.locator('.xm-toast')
    async function assertClear(...covered) {
      await toast.evaluate((element) => Promise.all(element.getAnimations().map(({ finished }) => finished.catch(() => undefined))))
      const message = await toast.boundingBox()
      for (const part of covered) {
        const box = await part.boundingBox()
        const apart = message.x >= box.x + box.width || box.x >= message.x + message.width || message.y >= box.y + box.height || box.y >= message.y + message.height
        assert.ok(apart, 'the message covers something')
      }
    }
    await saveFailed(page).click()
    await toast.waitFor()
    await assertClear(saveFailed(page))

    await page.getByRole('button', { name: /^更多操作/ }).click()
    await page.getByRole('menuitem', { name: '删除' }).click()
    await toast.getByRole('button', { name: '撤销' }).hover()
    await assertClear(page.getByRole('heading', { name: '全部画布' }), page.locator('.xm-page-header .canvas-search'))
    // 我的素材多一行筛选，也要让开。
    await page.locator('.xm-column').getByRole('button', { name: '我的素材' }).press('Enter')
    await assertClear(page.getByRole('heading', { name: '我的素材' }), page.locator('.canvas-filters .canvas-search'), page.locator('.canvas-filters').getByRole('button', { name: '上传' }))

    // 写满一整句还带“撤销”的也不压着左栏、不截字；853×498 是最小的窗口把界面大小调到 125%。
    await toast.locator('span').evaluate((element) => { element.textContent = '这个画布的文件坏了，打不开。原文件还留着，可以联系客服帮忙看。' })
    for (const [width, height] of [[960, 560], [853, 498]]) {
      await page.setViewportSize({ width, height })
      for (const section of ['我的素材', '全部画布']) {
        await page.locator('.xm-column').getByRole('button', { name: section }).press('Enter')
        await page.getByRole('heading', { name: section }).waitFor()
        await toast.hover()
        await assertClear(page.locator('.xm-column'), page.getByRole('heading', { name: section }), page.locator('.canvas-section .canvas-search'))
        assert.ok(await toast.locator('span').evaluate((element) => element.scrollWidth <= element.clientWidth), 'the message is cut short')
        const { x, width: length } = await toast.boundingBox()
        assert.ok(x + length <= width, 'the message runs out of the window')
      }
    }
  })

  check('an undo stays until it is used, and the message that came meanwhile follows', async (page) => {
    await openHost(page, { draftsHeld: true, full: true })
    await openCanvas(page)
    await draw(page, '删错了')
    await page.getByRole('button', { name: /^更多操作/ }).click()
    await page.getByRole('menuitem', { name: '删除' }).click()
    const toast = page.locator('.xm-toast')
    const undo = toast.getByRole('button', { name: '撤销' })
    await undo.hover()
    await page.evaluate(() => window.fakeHost.failDrafts())
    await page.waitForFunction(() => window.fakeHost.calls.filter(([name]) => name === 'listDrafts').length >= 2)
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await undo.click()
    await toast.getByText('上次没发出去的文字暂时读不出来').waitFor()
    await words(page).getByText('删错了').waitFor()
  })

  check('a disk that went away unnoticed is named as missing, with the way back in sight', async (page) => {
    // 盘是开着软件时拔的：设置那边还写着一切正常，只有画布读不了。
    await openHost(page, { gone: 'lost' })
    await page.getByRole('button', { name: '无限画布' }).first().click()
    await folderPage(page).getByRole('heading', { name: '素材文件夹找不到了' }).waitFor()
    await folderPage(page).getByText('硬盘可能没有接上').waitFor()
    await folderPage(page).getByRole('button', { name: '找回原文件夹' }).waitFor()
    assert.equal(await folderPage(page).getByText('生成的图片和视频保存在此处').count(), 0)
  })

  check('trying a folder again that still cannot be used says so', async (page) => {
    await openHost(page, { gone: 'stuck' })
    await page.getByRole('button', { name: '无限画布' }).first().click()
    await folderPage(page).getByRole('heading', { name: '素材文件夹还用不了' }).waitFor()
    await folderPage(page).getByRole('alert').getByText('素材文件夹还是用不了').waitFor()
    await page.evaluate(() => window.fakeHost.setFolder({ gone: undefined }))
    // 盘接好了，再试一次就进去。
    await folderPage(page).getByRole('button', { name: '再试一次' }).click().catch(() => undefined)
    await folderPage(page).waitFor({ state: 'detached' })
  })

  check('a folder that disappears while drawing keeps the board, and it is saved into the next folder', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await draw(page, '早先存过')
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes.length === 1)
    await page.evaluate(() => window.fakeHost.setFolder({ folder: 'unavailable' }))
    await write(page, '后来写的')
    await saveFailed(page).click()
    await folderPage(page).getByRole('heading', { name: '素材文件夹找不到了' }).waitFor()
    await folderPage(page).getByRole('button', { name: '先回画布' }).click()
    await words(page).getByText('后来写的').waitFor()

    await allBoards(page).click()
    await folderPage(page).getByText('还有 1 个画布没存上').waitFor()
    await folderPage(page).getByRole('button', { name: '换新位置' }).click()
    await page.getByRole('button', { name: '选择新位置' }).click()
    await page.getByRole('button', { name: '确认更换' }).click()
    await newBoard(page).waitFor()
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects.length === 2)
    const [, moved] = await page.evaluate(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects)
    assert.deepEqual([moved.place, moved.name], ['D 盘 · 星芒AI素材', '画布 1'])
    await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[1].document.nodes.length === 2)
  })

  // ---- 生成视频。正式版里入口还关着，这里用假接口打开来测。 ----

  const videoProviders = [
    { id: 'minimax', name: 'MiniMax', logo: 'minimax', lastFrame: true, models: [{ id: 'h3', name: 'H3 Base', resolutions: ['480p', '720p'], tasks: ['video'] }] },
    { id: 'grok', name: 'Grok', logo: 'grok', models: [{ id: 'imagine', name: 'Grok Imagine Video', resolutions: [], tasks: ['video'] }] },
  ]
  const hostPage = '**/xingmang/panels/host/index.html'

  /** 现画一小段能放的片子，左边红右边蓝。测试用的浏览器放不了 MP4，这里用 WebM。 */
  async function recordFilm(page) {
    const encoded = await page.evaluate(async () => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 })
      const context = canvas.getContext('2d')
      const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm;codecs=vp8' })
      const parts = []
      recorder.ondataavailable = ({ data }) => parts.push(data)
      const stopped = new Promise((resolve) => { recorder.onstop = resolve })
      recorder.start()
      for (let frame = 0; frame < 20; frame += 1) {
        context.fillStyle = '#e02020'
        context.fillRect(0, 0, 160, 180)
        context.fillStyle = '#2040e0'
        context.fillRect(160, 0, 160, 180)
        await new Promise((resolve) => { setTimeout(resolve, 33) })
      }
      recorder.stop()
      await stopped
      const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
      return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    })
    return Buffer.from(encoded, 'base64')
  }

  /** 页面只许放 xingmang-asset: 的片子，测试里没有那个协议，换成从本机这个网址读。 */
  async function openVideoHost(page, video = {}) {
    await open('首页5_消息')
    const film = await recordFilm(page)
    await page.route('**/sample-film.webm', (route) => route.fulfill({ body: film, contentType: 'video/webm', headers: { 'Accept-Ranges': 'none' } }))
    await page.route(hostPage, async (route) => {
      const response = await route.fetch()
      const html = await response.text()
      assert.match(html, /media-src xingmang-asset:;/)
      await route.fulfill({ response, body: html.replace('media-src xingmang-asset:', "media-src 'self'") })
    })
    const cover = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#7a8"/></svg>').toString('base64')}`
    await openHost(page, { video: { providers: videoProviders, turns: [], film: '/sample-film.webm', cover, ...video } })
    await openCanvas(page)
  }
  async function closeVideoHost(page) {
    await page.unroute(hostPage)
    await page.unroute('**/sample-film.webm')
  }
  const videoSection = (page) => page.locator('.xm-column').getByRole('button', { name: '生成视频' })
  const settleVideo = (page, output) => page.evaluate((next) => window.fakeHost.settleVideo(next), output)

  check('a clip is ordered once, plays, gives a frame, goes to the disk and onto a board', async (page) => {
    await openVideoHost(page)
    try {
      await videoSection(page).click()
      const send = page.locator('.canvas-prompt-tools > .xm-button')
      assert.equal(await send.isDisabled(), true)
      await page.getByRole('button', { name: '首尾帧' }).click()
      await page.locator('.canvas-references').getByText('首帧').waitFor()
      await page.getByRole('textbox', { name: '描述你想生成的视频' }).fill('跑鞋慢慢旋转')
      assert.equal(await send.getAttribute('title'), '生成 5 秒视频，按用量扣费')
      await send.dblclick()
      await page.locator('.canvas-video').getByText('正在生成').waitFor()
      const [[order], ...others] = await called(page, 'generateVideo')
      assert.deepEqual(others, [])
      assert.deepEqual({ ...order, clientRequestId: undefined }, { clientRequestId: undefined, prompt: '跑鞋慢慢旋转', modelId: 'h3', ratio: '16:9', seconds: 5, resolution: '480p', firstFrameAssetId: 'frame-1' })
      assert.equal(await page.getByRole('textbox', { name: '描述你想生成的视频' }).inputValue(), '')
      assert.equal(await page.getByRole('button', { name: '停止' }).count(), 0)

      const outputId = await settleVideo(page, { status: 'unconfirmed' })
      await page.locator('.canvas-video').getByText('结果待核对').waitFor()
      assert.deepEqual(await called(page, 'checkOutput'), [])
      await page.getByRole('button', { name: '查询结果' }).click()
      assert.deepEqual(await called(page, 'checkOutput'), [[{ turnId: order.clientRequestId, outputId }]])
      await settleVideo(page, { status: 'unconfirmed', customerMessage: '还没有取到视频，服务端可能还在做。' })
      await page.getByText('还没有取到视频，服务端可能还在做。').waitFor()

      await settleVideo(page, { status: 'done', assetId: 'film-1' })
      await page.locator('.canvas-video .canvas-duration').getByText('0:05').waitFor()
      await page.getByRole('button', { name: '播放视频' }).click()
      await page.waitForFunction(() => document.querySelector('.canvas-video video')?.currentTime > 0)
      await page.getByRole('button', { name: '截取画面' }).dblclick()
      await page.getByText('已截取画面，放进了「我的素材」').waitFor()
      assert.equal((await called(page, 'importPictureBytes')).length, 1)
      const colours = await page.evaluate(async () => {
        const [, { name, bytes }] = window.fakeHost.calls.find(([call]) => call === 'importPictureBytes')
        const picture = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
        const canvas = Object.assign(document.createElement('canvas'), { width: picture.width, height: picture.height })
        const context = canvas.getContext('2d')
        context.drawImage(picture, 0, 0)
        const at = (x) => [...context.getImageData(x, 90, 1, 1).data]
        return { name, size: [picture.width, picture.height], left: at(40), right: at(280) }
      })
      assert.equal(colours.name, '跑鞋慢慢旋转 画面.png')
      assert.deepEqual(colours.size, [320, 180])
      assert.ok(colours.left[0] > 150 && colours.left[2] < 100, `left ${colours.left}`)
      assert.ok(colours.right[2] > 150 && colours.right[0] < 100, `right ${colours.right}`)

      await page.getByRole('button', { name: '导出 MP4' }).click()
      await page.waitForFunction(() => window.fakeHost.calls.some(([call]) => call === 'exportPictures'))
      assert.deepEqual(await called(page, 'exportPictures'), [[{ assetIds: ['film-1'] }]])

      await page.getByRole('button', { name: '添加到画布' }).first().click()
      const node = page.locator('[data-node].video')
      await node.getByText('0:05').waitFor()
      await node.locator('.canvas-play').click()
      await page.waitForFunction(() => document.querySelector('[data-node] video')?.currentTime > 0)
      await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('canvas-host-disk')).projects[0]?.document.nodes[0]?.assetId === 'film-1')
      // 主程序还收不了电脑上的视频，不给一个拖不进去的空格子。
      assert.equal(await page.getByRole('toolbar', { name: '画布工具' }).getByRole('button', { name: '视频' }).count(), 0)

      await page.locator('.xm-column').getByRole('button', { name: '我的素材' }).click()
      await page.getByRole('radio', { name: '视频' }).or(page.getByRole('tab', { name: '视频' })).or(page.locator('.canvas-filters').getByText('视频', { exact: true })).first().click()
      await page.getByRole('button', { name: '查看素材，跑鞋慢慢旋转' }).click()
      const viewer = page.getByRole('dialog', { name: '查看素材' })
      assert.equal(await viewer.getByRole('button', { name: '修改' }).count(), 0)
      await viewer.getByRole('button', { name: '播放' }).click()
      await page.waitForFunction(() => document.querySelector('.canvas-viewer video')?.currentTime > 0)
    } finally {
      await closeVideoHost(page)
    }
  })

  check('a clip that cannot be read says so, and a failed one never claims to be free', async (page) => {
    await openVideoHost(page, { film: '/no-such-film.webm' })
    try {
      await videoSection(page).click()
      await page.getByRole('textbox', { name: '描述你想生成的视频' }).fill('跑鞋')
      await page.locator('.canvas-prompt-tools > .xm-button').click()
      await page.locator('.canvas-video').getByText('正在生成').waitFor()
      await settleVideo(page, { status: 'failed', charge: 'unknown' })
      await page.locator('.canvas-video').getByText('可能已扣费，请到用量明细核对').waitFor()
      await settleVideo(page, { status: 'done', assetId: 'film-1' })
      await page.getByRole('button', { name: '播放视频' }).click()
      await page.getByText('视频打不开，可能已经移走了').waitFor()
      await page.getByRole('button', { name: '截取画面' }).click()
      await page.getByText('没有截到画面，请看看这段视频能不能播放，再试一次。').waitFor()
    } finally {
      await closeVideoHost(page)
    }
  })

  check('double clicking a retry on the video page asks, and only a click on what was asked pays', async (page) => {
    try {
      await withinOneSecond(async () => {
        await openVideoHost(page)
        await videoSection(page).click()
        await page.getByRole('textbox', { name: '描述你想生成的视频' }).fill('跑鞋')
        await page.locator('.canvas-prompt-tools > .xm-button').click()
        await page.locator('.canvas-video').getByText('正在生成').waitFor()
        await settleVideo(page, { status: 'failed', charge: 'unknown' })
        await page.locator('.canvas-video').getByRole('button', { name: '重试' }).waitFor()
        await stopClicking(page)
      }, async () => {
        await page.locator('.canvas-video').getByRole('button', { name: '重试' }).click()
        // 头一秒按钮是灰的，startNew(page).click() 会等它能点了才点：直接在那个位置按鼠标。
        await page.mouse.click(...await centerOf(startNew(page)))
      })
      await unclear(page).getByRole('heading', { name: '上一次可能已经扣费，再生成一次？' }).waitFor()
      assert.match(await unclear(page).innerText(), /上一次没有做成/)
      const asked = async () => (await called(page, 'generateVideo')).map(([input]) => input.startNew)
      assert.deepEqual(await asked(), [undefined, undefined])
      await stopClicking(page)
      await startNew(page).dblclick()
      await unclear(page).waitFor({ state: 'detached' })
      await page.locator('.canvas-video').getByText('正在生成').waitFor()
      assert.deepEqual(await asked(), [undefined, undefined, true])
      // 新的一段在做了，旧的那一段不再给「重试」：弹窗关掉以后，连点会落在它上面，又问一遍。
      assert.equal(await page.locator('.canvas-video').getByRole('button', { name: '重试' }).count(), 0)
    } finally {
      await closeVideoHost(page)
    }
  })

  check('a clip whose file is gone says so when it is played, when a frame is taken and among the own works', async (page) => {
    const turn = {
      turnId: 'turn-gone', place: 'video', createdAt: '2026-12-26T02:00:00.000Z', prompt: '跑鞋慢慢旋转', modelId: 'h3', modelName: 'MiniMax H3 Base', ratio: '16:9', referenceAssetIds: [],
      video: { seconds: 5 }, outputs: [{ outputId: 'output-gone', status: 'done', assetId: 'film-1' }],
    }
    await openVideoHost(page, { turns: [turn], gone: ['film-1'] })
    // 一处一处来：上一句收起来了再点下一处，不然看不出是谁说的。
    async function says(button) {
      await button.click()
      const text = page.getByText('没有找到这段视频，可能已经移走了。')
      await text.waitFor()
      await text.waitFor({ state: 'detached', timeout: 15_000 })
    }
    try {
      await videoSection(page).click()
      await says(page.getByRole('button', { name: '播放视频' }))
      await says(page.getByRole('button', { name: '截取画面' }))
      await page.locator('.xm-column').getByRole('button', { name: '我的素材' }).click()
      await page.getByRole('button', { name: '查看素材，跑鞋慢慢旋转' }).click()
      await says(page.getByRole('dialog', { name: '查看素材' }).getByRole('button', { name: '播放' }))
    } finally {
      await closeVideoHost(page)
    }
  })

  check('a refused clip comes back with its frame and its shape, ready to be described anew', async (page) => {
    await openVideoHost(page)
    try {
      await videoSection(page).click()
      await page.getByRole('button', { name: '首尾帧' }).click()
      await page.locator('.canvas-references').getByText('首帧').waitFor()
      await page.getByRole('button', { name: '比例与时长' }).or(page.locator('.canvas-prompt .canvas-chip').first()).first().click()
      await page.getByRole('radio', { name: '9:16' }).click()
      await page.getByRole('radio', { name: '10 秒' }).click()
      await page.keyboard.press('Escape')
      const words = page.getByRole('textbox', { name: '描述你想生成的视频' })
      const send = page.locator('.canvas-prompt-tools > .xm-button')
      await words.fill('模特穿跑鞋走路')
      // 853×498 是最小的窗口把界面大小调到 125%：「生成」要在框里面，不能被滚动条挡着点不到。
      await page.setViewportSize({ width: 853, height: 498 })
      const [bar, button] = [await page.locator('.canvas-floating-prompt').boundingBox(), await send.boundingBox()]
      assert.ok(button.x + button.width <= bar.x + bar.width && button.y + button.height <= bar.y + bar.height, 'the button sticks out')
      await send.click()
      await page.locator('.canvas-video').getByText('正在生成').waitFor()
      await settleVideo(page, { status: 'rejected', charge: 'unknown', customerMessage: '内容未通过安全审核' })
      assert.equal(await page.locator('.canvas-references').count(), 0)
      await page.getByText('描述没通过审核，换个说法再试', { exact: false }).first().waitFor()
      assert.equal(await page.locator('.canvas-video').getByRole('button', { name: '重试' }).count(), 0)
      await page.getByRole('button', { name: '改描述' }).click()
      await page.locator('.canvas-references').getByText('首帧').waitFor()
      assert.equal(await words.inputValue(), '模特穿跑鞋走路')
      assert.equal(await words.evaluate((field) => field === document.activeElement), true)
      await words.fill('跑鞋走路')
      await page.waitForTimeout(1100)
      await send.click()
      await page.locator('.canvas-video').getByText('正在生成').waitFor()
      const [[first], [second], ...others] = await called(page, 'generateVideo')
      assert.deepEqual(others, [])
      assert.deepEqual({ ...second, clientRequestId: '', prompt: '' }, { ...first, clientRequestId: '', prompt: '' })
      assert.deepEqual([second.prompt, second.ratio, second.seconds, second.firstFrameAssetId], ['跑鞋走路', '9:16', 10, 'frame-1'])
    } finally {
      await closeVideoHost(page)
    }
  })

  check('the video page gives the reason and no button when the account has no model for it', async (page) => {
    await openVideoHost(page, { providers: [], unavailable: '当前账号暂时不能生成视频。' })
    try {
      await videoSection(page).click()
      await page.locator('.canvas-nothing').getByText('当前账号暂时不能生成视频。').waitFor()
      assert.equal(await page.locator('.canvas-prompt').count(), 0)
    } finally {
      await closeVideoHost(page)
    }
  })

  check('the video page that could not read its models names the way back, and that way works', async (page) => {
    await openVideoHost(page, { modelsUnread: true })
    try {
      await page.locator('.canvas-model-problem').getByText('没有读到模型，请检查网络后再试。').waitFor()
      await videoSection(page).click()
      await page.locator('.canvas-nothing').getByText('没有读到能用的视频模型，请检查网络，再点一下左边的「生成视频」。').waitFor()
      assert.equal(await page.locator('.canvas-prompt').count(), 0)
      await page.evaluate(() => window.fakeHost.readModels())
      await videoSection(page).click()
      await page.locator('.canvas-prompt').waitFor()
      await page.locator('.canvas-nothing').getByText('开始生成视频').waitFor()
    } finally {
      await closeVideoHost(page)
    }
  })

  check('there is no way into video while it is switched off', async (page) => {
    await openHost(page)
    await openCanvas(page)
    await newBoard(page).waitFor()
    assert.equal(await videoSection(page).count(), 0)
  })
}
