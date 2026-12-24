import { describe, expect, it } from 'vitest'
import {
  APP_CENTER_APP_IDS,
  APP_CENTER_DISPLAY_NAMES,
  ORCHESTRATION_AUTO_ACCOUNT_SWITCH_ENABLED,
  ORCHESTRATION_COORDINATOR_APPROVAL_ALLOWED,
  ORCHESTRATION_DEDICATED_TOOL_NAMES,
  ORCHESTRATION_EXTERNAL_EDIT_NOTICE,
  ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS,
  ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE,
  ORCHESTRATION_WATCHER_IGNORED_DIRS,
  createMockUiBackend,
  type AppCenterDomainEvent,
  type OrchestrationDomainEvent,
} from '../xingmang/core'

describe('xingmang/core M1-01 PR2 appCenter & orchestration contracts', () => {
  it('appCenter: preserves background tasks on leave, resumes in one call, yields canvas for overlays, uses compare/companion IDs, and clears drafts on account switch', async () => {
    const unauthBackend = createMockUiBackend({ scenario: 'unauthenticated' })
    const unauthApps = await unauthBackend.appCenter.listApps()
    expect(!unauthApps.ok && unauthApps.error.code).toBe('UNAUTHENTICATED')

    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const events: AppCenterDomainEvent[] = []
    backend.appCenter.subscribe((ev) => events.push(ev))

    const appsRes = await backend.appCenter.listApps()
    expect(appsRes.ok).toBe(true)
    if (!appsRes.ok) return
    expect(appsRes.data.map((d) => d.appId)).toEqual([...APP_CENTER_APP_IDS])
    expect(APP_CENTER_APP_IDS).toContain('compare')
    expect(APP_CENTER_APP_IDS).toContain('companion')
    expect(APP_CENTER_DISPLAY_NAMES.compare).toBe('AI 群聊')
    expect(APP_CENTER_DISPLAY_NAMES.mail).toBe('邮件汇报')
    expect(appsRes.data.find((d) => d.appId === 'mail')?.usesAutomationSchedule).toBe(true)
    expect(appsRes.data.find((d) => d.appId === 'canvas')?.isolatedViewSurface).toBe(true)

    // 先在对话域发起一轮运行中请求，并在画布、群聊(compare)、邮件(mail)放入后台运行任务与待确认事项
    const convRes = await backend.chat.createConversation({ providerId: 'claude', title: '后台不中断测试' })
    expect(convRes.ok).toBe(true)
    if (!convRes.ok) return
    await backend.chat.sendMessage({ conversationId: convRes.data.conversationId, text: '生成结构说明' })

    backend.mockAppCenter.upsertSyntheticTask({
      taskId: 'canvas-job-1',
      appId: 'canvas',
      title: '海报出图',
      phase: 'running',
      currentStepLabel: '正在渲染第 2/4 张',
      startedAt: '2026-12-24T10:00:00.000Z',
      updatedAt: '2026-12-24T10:00:05.000Z',
      elapsedMs: 5000,
      continuesInBackground: true,
    })
    backend.mockAppCenter.upsertSyntheticApproval({
      approvalId: 'compare-apr-1',
      appId: 'compare',
      kind: 'plan-confirm',
      title: '选择一版继续改',
      summary: '两家已完成输出，等你挑选。',
      stepLabel: '待挑选',
      createdAt: '2026-12-24T10:00:06.000Z',
    })
    const pushedAlert = backend.mockAppCenter.pushBackgroundAlert({
      alertId: 'mail-alert-1',
      appId: 'mail',
      severity: 'info',
      customerMessage: '今日邮件汇总草稿已生成，等待你去邮箱确认发送。',
      createdAt: '2026-12-24T10:00:07.000Z',
    })

    // 切去别的页面（离开 chat 与 canvas）：绝不能取消后台任务
    const leaveChat = await backend.appCenter.notifyViewVisibility({ appId: 'chat', visible: false })
    expect(leaveChat.ok).toBe(true)
    if (!leaveChat.ok) return
    expect(leaveChat.data.backgroundTasksPreserved).toBe(true)
    expect(leaveChat.data.cancelledCount).toBe(0)
    expect(leaveChat.data.resumeSnapshot.activeTasks.length).toBeGreaterThanOrEqual(1)

    // 切换到画布并打开充值盖层 -> 画布让位且绝不新增能力；关闭盖层后恢复
    await backend.appCenter.notifyViewVisibility({ appId: 'canvas', visible: true })
    const overlayOpen = await backend.appCenter.setOverlayState({ overlay: 'billing' })
    expect(overlayOpen.ok).toBe(true)
    if (overlayOpen.ok) {
      expect(overlayOpen.data.canvasYieldedForOverlay).toBe(true)
      expect(overlayOpen.data.canvasCapabilitiesChanged).toBe(false)
    }
    const overlayClose = await backend.appCenter.setOverlayState({ overlay: 'none' })
    expect(overlayClose.ok && overlayClose.data.canvasYieldedForOverlay).toBe(false)

    // 切回 compare 与 mail：一次拿到正在做的、做到哪一步、等客户点头的与提醒
    const backToCompare = await backend.appCenter.notifyViewVisibility({ appId: 'compare', visible: true })
    expect(backToCompare.ok).toBe(true)
    if (backToCompare.ok) {
      expect(backToCompare.data.resumeSnapshot.pendingApprovals).toHaveLength(1)
      expect(backToCompare.data.resumeSnapshot.draftPolicy).toEqual({
        ownedByRenderer: true,
        clearOnSessionRevisionChange: true,
      })
    }

    const ackMail = await backend.appCenter.acknowledgeAlert({ appId: 'mail', alertId: pushedAlert.alertId })
    expect(ackMail.ok && ackMail.data.recentAlerts[0]?.acknowledged).toBe(true)

    const overview = await backend.appCenter.getOverviewSnapshot()
    expect(overview.ok && overview.data.totalActiveTaskCount).toBeGreaterThanOrEqual(2)
    expect(overview.ok && overview.data.totalPendingApprovalCount).toBeGreaterThanOrEqual(1)

    // 切换账号：发出 clearRendererDrafts: true，并隔离上一个账号的后台状态
    backend.switchAccount({ siteId: 'api', userId: 20002, sessionRevision: 2 })
    expect(events.some((e) => e.type === 'account-scope-reset' && e.clearRendererDrafts === true && e.sessionRevision === 2)).toBe(true)
    const afterSwitchCanvas = await backend.appCenter.getAppResumeSnapshot({ appId: 'canvas' })
    expect(afterSwitchCanvas.ok && afterSwitchCanvas.data.activeTasks).toHaveLength(0)

    await backend.flushTurns()
  })

  it('orchestration: provides normalized dispatchTargetHandle, excludes external desktop apps, validates 3 required fields, project boundary, install precheck, and parallel/serial rules', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const events: OrchestrationDomainEvent[] = []
    backend.orchestration.subscribe((ev) => events.push(ev))

    const projectsRes = await backend.orchestration.listProjects()
    expect(projectsRes.ok).toBe(true)
    if (!projectsRes.ok) return
    const gitProj = projectsRes.data.find((p) => p.kind === 'git')!
    const folderProj = projectsRes.data.find((p) => p.kind === 'folder')!
    expect(gitProj.supportsGitWorktrees).toBe(true)
    expect(folderProj.supportsGitWorktrees).toBe(false)
    expect(gitProj.sessions.every((s) => s.dispatchTargetHandle.length > 0)).toBe(true)

    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle

    // 1. 缺三要素 -> PLAN_MISSING_REQUIRED_FIELDS
    const missingGoal = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 't1',
          title: '缺目标任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: ' ',
          requirements: '必须跑单测',
          writeScope: { mode: 'targeted', targetFiles: ['src/a.ts'], onlyListedFiles: false },
        },
      ],
    })
    expect(!missingGoal.ok && missingGoal.error.code).toBe('PLAN_MISSING_REQUIRED_FIELDS')

    // 2. 项目以外目录 -> OUTSIDE_PROJECT_SCOPE
    const outsideRes = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 't1',
          title: '越界改外部文件',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '修改配置',
          requirements: '验证边界',
          writeScope: { mode: 'targeted', targetFiles: ['../outside.ts'], onlyListedFiles: false },
        },
      ],
    })
    expect(!outsideRes.ok && outsideRes.error.code).toBe('OUTSIDE_PROJECT_SCOPE')

    // 3. 外部独立桌面端不能出现在可派活或传话目标中
    const desktopPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 't1',
          title: '错误指向外部桌面端',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '尝试发送',
          requirements: '应拒收',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
          targetSessionHandle: 'claude-desktop:ext-1',
        },
      ],
    })
    expect(!desktopPlan.ok && desktopPlan.error.code).toBe('CHANNEL_UNSUPPORTED')

    const desktopMsg = await backend.orchestration.sendMessageToSession({
      projectId: gitProj.projectId,
      recipientHandle: 'codex-desktop:ext-1',
      text: '你好',
    })
    expect(!desktopMsg.ok && desktopMsg.error.code).toBe('CHANNEL_UNSUPPORTED')

    // 4. 安装状态 precheck 与取消确认（零子会话创建）
    backend.mockOrchestration.setProviderInstallStatus('codex', 'not-installed')
    const uninstalledPlan = await backend.orchestration.submitTaskPlan({
      projectId: folderProj.projectId,
      coordinatorSessionHandle: folderProj.sessions[0]!.dispatchTargetHandle,
      enableGitWorktrees: true, // 普通文件夹强制关闭
      items: [
        {
          taskId: 't1',
          title: '待安装 Codex 任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '整理接口',
          requirements: '通过类型检查',
          writeScope: { mode: 'targeted', targetFiles: ['docs/a.md'], onlyListedFiles: false },
        },
      ],
    })
    expect(uninstalledPlan.ok).toBe(true)
    if (!uninstalledPlan.ok) return
    expect(uninstalledPlan.data.worktreesEnabled).toBe(false)
    expect(uninstalledPlan.data.items[0]?.installPrecheck.installStatus).toBe('not-installed')

    const blockedConfirm = await backend.orchestration.confirmTaskPlan({
      runId: uninstalledPlan.data.runId,
      planId: uninstalledPlan.data.planId,
      receiptId: uninstalledPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(!blockedConfirm.ok && blockedConfirm.error.code).toBe('TOOL_NOT_INSTALLED')

    const cancelledConfirm = await backend.orchestration.confirmTaskPlan({
      runId: uninstalledPlan.data.runId,
      planId: uninstalledPlan.data.planId,
      receiptId: uninstalledPlan.data.pendingReceipt.receiptId,
      confirmed: false,
    })
    expect(cancelledConfirm.ok && cancelledConfirm.data.workers).toHaveLength(0)

    backend.mockOrchestration.setProviderInstallStatus('codex', 'installed')

    // 5. 同目录不重叠（无论普通目录还是 Git）默认并行 vs 忽略目录 / 监控降级 / dsh 串行
    expect(ORCHESTRATION_WATCHER_IGNORED_DIRS).toHaveLength(15)
    expect(ORCHESTRATION_DEDICATED_TOOL_NAMES).toHaveLength(5)
    expect(ORCHESTRATION_COORDINATOR_APPROVAL_ALLOWED).toBe(false)
    expect(ORCHESTRATION_AUTO_ACCOUNT_SWITCH_ENABLED).toBe(false)

    const parallelPlan = await backend.orchestration.submitTaskPlan({
      projectId: folderProj.projectId,
      coordinatorSessionHandle: folderProj.sessions[0]!.dispatchTargetHandle,
      items: [
        {
          taskId: 'p1',
          title: '并行写文档 A',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '补 A 文档',
          requirements: '无冲突',
          writeScope: { mode: 'targeted', targetFiles: ['docs/a.md'], onlyListedFiles: false },
        },
        {
          taskId: 'p2',
          title: '并行写文档 B',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '补 B 文档',
          requirements: '无冲突',
          writeScope: { mode: 'targeted', targetFiles: ['docs/b.md'], onlyListedFiles: false },
        },
        {
          taskId: 'p3',
          title: '触及 dist 忽略目录强制排队',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '检查构建产物',
          requirements: '须排队',
          writeScope: { mode: 'targeted', targetFiles: ['dist/out.js'], onlyListedFiles: false },
        },
        {
          taskId: 'p4',
          title: 'DeepSeek 同目录写默认串行',
          ownerRole: 'worker',
          providerId: 'dsh',
          goal: '整理总结',
          requirements: '等前面完成后写',
          writeScope: { mode: 'targeted', targetFiles: ['docs/c.md'], onlyListedFiles: false },
        },
      ],
    })
    expect(parallelPlan.ok).toBe(true)
    if (!parallelPlan.ok) return
    expect(parallelPlan.data.items[0]?.executionMode).toBe('parallel')
    expect(parallelPlan.data.items[1]?.executionMode).toBe('parallel')
    expect(parallelPlan.data.items[2]?.forcedSerialReasons).toContain('ignored-directory')
    expect(parallelPlan.data.items[3]?.forcedSerialReasons).toContain('provider-serial-only')
    expect(parallelPlan.data.items[3]?.askPermissionBlockedReason).toBeTruthy()
  })

  it('orchestration: enforces host single-use receipts, coordinator self-row 3 checks + 1 reminder, unlisted idle files vs strict lock, external edits, and 2-round rework limit', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projectsRes = await backend.orchestration.listProjects()
    if (!projectsRes.ok) return
    const gitProj = projectsRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const coordSessionId = gitProj.sessions[0]!.sessionId

    // 场景 A：主会话自改 A.ts -> 子任务 t2 再改 A.ts（自动强制排队） + 子任务 t3（严格锁）
    const planRes = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'self-1',
          title: '主会话自改 A',
          ownerRole: 'coordinator-self',
          providerId: 'claude',
          goal: '定义公共接口',
          requirements: '完成 src/a.ts',
          writeScope: { mode: 'targeted', targetFiles: ['src/a.ts'], onlyListedFiles: false },
        },
        {
          taskId: 't2',
          title: '子任务重用 A',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '补充 src/a.ts 调用',
          requirements: '通过单测',
          writeScope: { mode: 'targeted', targetFiles: ['src/a.ts'], onlyListedFiles: false },
        },
        {
          taskId: 't3',
          title: '严格限定文件任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '只改 strict.ts',
          requirements: '不准碰其他文件',
          writeScope: { mode: 'targeted', targetFiles: ['src/strict.ts'], onlyListedFiles: true },
        },
      ],
    })
    expect(planRes.ok).toBe(true)
    if (!planRes.ok) return
    expect(planRes.data.items[1]?.executionMode).toBe('serial')
    expect(planRes.data.items[1]?.forcedSerialReasons).toContain('file-overlap')

    const runRes = await backend.orchestration.confirmTaskPlan({
      runId: planRes.data.runId,
      planId: planRes.data.planId,
      receiptId: planRes.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(runRes.ok).toBe(true)
    if (!runRes.ok) return
    const runId = runRes.data.runId
    expect(runRes.data.workers.find((w) => w.taskId === 'self-1')?.status).toBe('running')
    expect(runRes.data.workers.find((w) => w.taskId === 't2')?.status).toBe('queued')
    expect(runRes.data.workers.find((w) => w.taskId === 't3')?.status).toBe('running')

    // 1. 主会话忘记收尾自改行：第 1 次先提醒，第 2 次转为等客户问是否继续，且不自动放行 t2
    expect(backend.mockOrchestration.triggerCoordinatorSelfEndOfTurn(runId, 'self-1')).toBe(true)
    expect(backend.mockOrchestration.triggerCoordinatorSelfEndOfTurn(runId, 'self-1')).toBe(true)
    const afterRemind = await backend.orchestration.queryProgress({ runId })
    expect(afterRemind.ok && afterRemind.data.coordinatorSelfReminderCount).toBe(1)
    expect(afterRemind.ok && afterRemind.data.coordinatorSelfNeedsCustomerPrompt).toBe(true)

    // 2. 主会话多改了未占用的空闲文件 src/extra.ts（未勾严格锁 -> 不停，记入查进度）
    backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 'self-1',
      relativeFile: 'src/extra.ts',
      attribution: 'task-record',
    })
    // 还落在忽略目录的一次修改：绝不能标已留前版
    const ignoredChange = backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 't3',
      relativeFile: 'dist/bundle.js',
      attribution: 'task-record',
    })
    expect(ignoredChange?.inIgnoredDir).toBe(true)
    expect(ignoredChange?.previousVersionStatus).toBe('not-tracked-ignored-dir')

    const selfReceipt = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'self-1', '主会话自改完成', {
      formal: true,
    })!
    expect(selfReceipt).not.toBeNull()

    // 3. 主会话绝不能代批权限
    const forbidGrant = await backend.orchestration.handleSubtaskDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'grant-permission',
      decisionSource: 'coordinator-tool',
    })
    expect(!forbidGrant.ok && forbidGrant.error.code).toBe('COORDINATOR_APPROVAL_FORBIDDEN')

    // 4. 错回执编号被拒；正在跑写入时被拒 COORDINATOR_SELF_ROW_BUSY；未写多改文件理由被拒 EXTRA_FILES_REASON_REQUIRED
    const badReceipt = await backend.orchestration.handleSubtaskDecision({
      receiptId: 'wrong-rcpt',
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      decisionSource: 'coordinator-tool',
      extraFilesReason: '补理由',
    })
    expect(!badReceipt.ok && badReceipt.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    backend.mockOrchestration.setCoordinatorSelfBusy(runId, true)
    const busyReject = await backend.orchestration.handleSubtaskDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      decisionSource: 'coordinator-tool',
      extraFilesReason: '补理由',
    })
    expect(!busyReject.ok && busyReject.error.code).toBe('COORDINATOR_SELF_ROW_BUSY')
    backend.mockOrchestration.setCoordinatorSelfBusy(runId, false)

    const missingReasonReject = await backend.orchestration.handleSubtaskDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      decisionSource: 'coordinator-tool',
    })
    expect(!missingReasonReject.ok && missingReasonReject.error.code).toBe('EXTRA_FILES_REASON_REQUIRED')

    // 5. 条件齐全后签发有效回执：释放写锁并由宿主启动下游 t2；旧回执立刻失效不能重放
    const selfPass = await backend.orchestration.handleSubtaskDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      decisionSource: 'coordinator-tool',
      reason: '公共接口已就绪',
      extraFilesReason: '同步补了同域类型声明',
    })
    expect(selfPass.ok).toBe(true)
    if (selfPass.ok) {
      expect(selfPass.data.writeLockReleased).toBe(true)
      expect(selfPass.data.startedNextTaskIds).toContain('t2')
    }
    const replaySelf = await backend.orchestration.handleSubtaskDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      decisionSource: 'coordinator-tool',
      extraFilesReason: '重复提交',
    })
    expect(!replaySelf.ok && replaySelf.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // 6. t3 勾了「只许改列出的文件」，多改未列文件直接拦停并等客户确认
    backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 't3',
      relativeFile: 'src/unlisted.ts',
      attribution: 'task-record',
    })
    const afterStrictViolation = await backend.orchestration.getRunDetail({ runId })
    expect(afterStrictViolation.ok && afterStrictViolation.data.workers.find((w) => w.taskId === 't3')?.status).toBe(
      'awaiting-customer',
    )

    // 7. 外部未知修改标「不是这几个任务改的，可能是你或别的软件」，客户重读后再写则不撞车
    const extBlocked = backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 't2',
      relativeFile: 'src/a.ts',
      attribution: 'external-unknown',
      customerReReadAfterExternalEdit: false,
    })
    expect(extBlocked?.attributionNotice).toBe(ORCHESTRATION_EXTERNAL_EDIT_NOTICE)

    const shellLost = backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 't2',
      relativeFile: 'src/shell-target.ts',
      attribution: 'task-record',
      previousVersionLost: true,
    })
    expect(shellLost?.previousVersionNotice).toBe(ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE)

    // 8. 自动退回最多 2 次上限（第 3 次触发 REWORK_LIMIT_REACHED）
    expect(ORCHESTRATION_MAX_AUTO_REWORK_ROUNDS).toBe(2)
    for (let round = 1; round <= 2; round += 1) {
      const r = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 't2', `t2 提交 ${round}`)!
      const rw = await backend.orchestration.handleSubtaskDecision({
        receiptId: r.receiptId,
        runId,
        taskId: 't2',
        dispatchId: r.dispatchId,
        round: r.round,
        coordinatorSessionId: coordSessionId,
        action: 'rework',
        decisionSource: 'coordinator-tool',
        reason: `第 ${round} 次修改要求`,
      })
      expect(rw.ok && rw.data.reworkCount).toBe(round)
    }
    const r3 = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 't2', 't2 第 3 次提交')!
    const limitErr = await backend.orchestration.handleSubtaskDecision({
      receiptId: r3.receiptId,
      runId,
      taskId: 't2',
      dispatchId: r3.dispatchId,
      round: r3.round,
      coordinatorSessionId: coordSessionId,
      action: 'rework',
      decisionSource: 'coordinator-tool',
      reason: '尝试第 3 次退回',
    })
    expect(!limitErr.ok && limitErr.error.code).toBe('REWORK_LIMIT_REACHED')
  })

  it('orchestration: tracks single message 5-states strictly (failed-turn/pointer-only remain queued), informal fallback + late report dedup, auto-close retention on intervene, borrowed stop & unconfirmed stop, and fresh reopen confirm', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projectsRes = await backend.orchestration.listProjects()
    if (!projectsRes.ok) return
    const gitProj = projectsRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const namedHandle = gitProj.sessions[1]!.dispatchTargetHandle

    const plan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'w-new',
          title: '临时新建子会话',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '调研结构',
          requirements: '产出调研摘要',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
        {
          taskId: 'w-named',
          title: '点名借用已有会话',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '补测用例',
          requirements: '保留已有历史',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
          targetSessionHandle: namedHandle,
        },
      ],
    })
    if (!plan.ok) return
    const run = await backend.orchestration.confirmTaskPlan({
      runId: plan.data.runId,
      planId: plan.data.planId,
      receiptId: plan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!run.ok) return
    const runId = run.data.runId

    // 1. 直接插话自动保活，点名会话永不自动倒计时关闭
    const intervene = await backend.orchestration.interveneInWorker({
      runId,
      taskId: 'w-new',
      message: '请顺便核对这一条',
    })
    expect(intervene.ok && intervene.data.autoRetained).toBe(true)
    expect(backend.mockOrchestration.simulateAutoCloseCountdownElapsed(runId, 'w-new')).toBe(false)
    expect(backend.mockOrchestration.simulateAutoCloseCountdownElapsed(runId, 'w-named')).toBe(false)

    // 2. 未正式交回提取最后一段话标注「没有正式交回」+ 晚到正式交回幂等去重
    backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w-new', '最后回复片段', {
      formal: false,
      reportId: 'rep-shared-1',
    })
    const lateDup = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w-new', '正式补充', {
      formal: true,
      reportId: 'rep-shared-1',
    })
    expect(lateDup).toBeNull()
    const afterFallback = await backend.orchestration.getRunDetail({ runId })
    const wNew = afterFallback.ok && afterFallback.data.workers.find((w) => w.taskId === 'w-new')
    expect(wNew && wNew.informalFallbackReport).toBe(true)
    expect(wNew && wNew.reportSummary).toContain('没有正式交回')

    // 3. 单条消息五态严格映射（pointer-only 与 failed-turn 必须留在 queued）
    const sent = await backend.orchestration.sendMessageToSession({
      projectId: gitProj.projectId,
      recipientHandle: namedHandle,
      runId,
      taskId: 'w-named',
      text: '传话测试正文',
    })
    expect(sent.ok && sent.data.state).toBe('dispatched')
    if (!sent.ok) return

    const pointerOnly = backend.mockOrchestration.updateMessageDeliveryState(sent.data.messageId, namedHandle, {
      state: 'delivered',
      holdReason: 'pointer-only',
      deliveredWholeConfirmed: false,
    })
    expect(pointerOnly?.state).toBe('queued')

    const failedTurn = backend.mockOrchestration.updateMessageDeliveryState(sent.data.messageId, namedHandle, {
      state: 'failed',
      holdReason: 'failed-turn',
      deliveredWholeConfirmed: false,
    })
    expect(failedTurn?.state).toBe('queued')

    const wholeDelivered = backend.mockOrchestration.updateMessageDeliveryState(sent.data.messageId, namedHandle, {
      state: 'delivered',
      holdReason: null,
      deliveredWholeConfirmed: true,
    })
    expect(wholeDelivered?.state).toBe('delivered')

    const checkedMsg = await backend.orchestration.getMessageStatus({
      messageId: sent.data.messageId,
      recipientHandle: namedHandle,
    })
    expect(checkedMsg.ok && checkedMsg.data.state).toBe('delivered')

    // 4. started_fresh 重开先拦停（effectsApplied: false），确认新开绝不叫原对话
    backend.mockOrchestration.simulatePendingFreshReopen(runId, 'w-new', 'started-fresh')
    const reopened = await backend.orchestration.confirmFreshReopen({
      runId,
      taskId: 'w-new',
      dispatchId: wNew ? wNew.dispatchId : '',
      confirmed: true,
    })
    expect(reopened.ok).toBe(true)
    if (reopened.ok) {
      expect(reopened.data.startedNewSession).toBe(true)
      expect(reopened.data.labeledAsOriginalConversation).toBe(false)
      expect(reopened.data.customerNotice).toContain('非原对话')
    }

    // 5. 借用原会话单停护栏 + 未停清不得报全部已停止
    const stopNamed = await backend.orchestration.stopRunOrWorker({
      runId,
      taskId: 'w-named',
      stopDispatchOnlyForBorrowedSession: true,
    })
    expect(stopNamed.ok).toBe(true)
    if (stopNamed.ok) {
      expect(stopNamed.data.originalConversationPreserved).toBe(true)
      expect(stopNamed.data.coordinatorNotifiedOfWorkerStop).toBe(true)
    }

    backend.mockOrchestration.simulateWorkerStoppingUnconfirmed(runId, 'w-new')
    const partialStop = await backend.orchestration.stopRunOrWorker({ runId, includeActiveWorkers: true })
    expect(partialStop.ok).toBe(true)
    if (partialStop.ok) {
      expect(partialStop.data.allWorkersConfirmedStopped).toBe(false)
      expect(partialStop.data.unconfirmedTaskIds).toContain('w-new')
    }
  })

  it('orchestration: computes 1/2/3/4/5+ split layouts, enforces interruption button policy, explicit M1-11 provider switch bounds, same-second refusal hold, and account switch revocation', async () => {
    const backend = createMockUiBackend({ scenario: 'zero-balance', siteId: 'xm' })
    const projectsRes = await backend.orchestration.listProjects()
    if (!projectsRes.ok) return
    const gitProj = projectsRes.data.find((p) => p.kind === 'git')!

    // 1. 分屏 1 / 2 / 3 / 4 / 5+ 与过窄提示
    const s3 = await backend.orchestration.computeSplitLayout({
      projectId: gitProj.projectId,
      paneSessionIds: ['a', 'b', 'c'],
      availableWidthPx: 1200,
    })
    expect(s3.ok && s3.data.presetLabel).toBe('3-coordinator-left-two-right')
    const s5 = await backend.orchestration.computeSplitLayout({
      projectId: gitProj.projectId,
      paneSessionIds: ['a', 'b', 'c', 'd', 'e'],
      availableWidthPx: 600,
    })
    expect(s5.ok).toBe(true)
    if (s5.ok) {
      expect(s5.data.visiblePaneCount).toBe(4)
      expect(s5.data.overflowSessionIds).toEqual(['e'])
      expect(s5.data.narrowPaneWarning).toContain('建议改用标签页')
    }

    // 2. 本机断网禁用换一家；星芒零余额仅列不扣星芒余额候选
    const offline = await backend.orchestration.classifyInterruption({
      category: 'local-network-offline',
      detailSummary: 'net down',
      currentProviderId: 'codex',
      currentBillingSourceKind: 'xingmang-account',
    })
    expect(offline.ok).toBe(true)
    if (offline.ok) {
      expect(offline.data.allowSwitchProvider).toBe(false)
      expect(offline.data.allowTopup).toBe(false)
      expect(offline.data.autoSwitched).toBe(false)
    }

    const lowBalance = await backend.orchestration.classifyInterruption({
      category: 'insufficient-balance',
      detailSummary: '余额不足',
      currentProviderId: 'codex',
      currentBillingSourceKind: 'xingmang-account',
    })
    expect(lowBalance.ok).toBe(true)
    if (lowBalance.ok) {
      expect(lowBalance.data.allowTopup).toBe(true)
      expect(lowBalance.data.switchCandidates.every((c) => !c.billingSource.deductsXingmangBalance)).toBe(true)
    }

    // 3. M1-11 必须由客户确认，且权限只收不放、终端无 transcript 只传回卷文本
    const needConfirm = await backend.orchestration.switchProviderContinue({
      projectId: gitProj.projectId,
      sourceSessionHandle: gitProj.sessions[0]!.dispatchTargetHandle,
      fromProviderId: 'claude',
      toProviderId: 'codex',
      toBillingSourceKind: 'xingmang-account',
      requestedPermissionMode: 'accept-edits',
      confirmedByCustomer: false,
    })
    expect(!needConfirm.ok && needConfirm.error.code).toBe('CUSTOMER_CONFIRMATION_REQUIRED')

    const switchedChat = await backend.orchestration.switchProviderContinue({
      projectId: gitProj.projectId,
      sourceSessionHandle: gitProj.sessions[0]!.dispatchTargetHandle,
      fromProviderId: 'claude',
      toProviderId: 'codex',
      toBillingSourceKind: 'xingmang-account',
      requestedPermissionMode: 'accept-edits',
      confirmedByCustomer: true,
      hadHistoricalImages: true,
      transcriptTotalChars: 42_000,
    })
    expect(switchedChat.ok).toBe(true)
    if (switchedChat.ok) {
      expect(switchedChat.data.continuationMode).toBe('same-conversation')
      expect(switchedChat.data.permissionModeApplied).toBe('ask') // Codex 无 accept-edits，保守降到 ask
      expect(switchedChat.data.permissionDowngraded).toBe(true)
      expect(switchedChat.data.omittedEarlyHistory).toBe(true)
      expect(switchedChat.data.droppedItems.some((d) => d.includes('图片'))).toBe(true)
    }

    const switchedTerm = await backend.orchestration.switchProviderContinue({
      projectId: gitProj.projectId,
      sourceSessionHandle: gitProj.sessions[2]!.dispatchTargetHandle,
      fromProviderId: 'claude',
      toProviderId: 'codex',
      toBillingSourceKind: 'official-account',
      requestedPermissionMode: 'ask',
      confirmedByCustomer: true,
      terminalHasTranscript: false,
    })
    expect(switchedTerm.ok).toBe(true)
    if (switchedTerm.ok) {
      expect(switchedTerm.data.continuationMode).toBe('new-session-with-summary')
      expect(switchedTerm.data.terminalContinuationSource).toBe('screen-scrollback-only')
      expect(switchedTerm.data.customerNotice).toContain('非原对话')
    }

    // 4. 同秒正式交回被拒保留成果不自动重跑；切换账号旧回执作废
    const p2 = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: gitProj.sessions[0]!.dispatchTargetHandle,
      items: [
        {
          taskId: 's-1',
          title: '同秒核对任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '核对归属',
          requirements: '禁止自动重跑',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
        {
          taskId: 's-2',
          title: '下游依赖任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '等待 s-1',
          requirements: '未确认前禁启动',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
          dependsOnTaskIds: ['s-1'],
        },
      ],
    })
    if (!p2.ok) return
    const r2 = await backend.orchestration.confirmTaskPlan({
      runId: p2.data.runId,
      planId: p2.data.planId,
      receiptId: p2.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!r2.ok) return
    backend.mockOrchestration.simulateWorkerSubmitResult(r2.data.runId, 's-1', '已写入摘要', {
      formal: true,
      sameSecondRefusal: true,
    })
    const heldDetail = await backend.orchestration.getRunDetail({ runId: r2.data.runId })
    expect(heldDetail.ok).toBe(true)
    if (heldDetail.ok) {
      expect(heldDetail.data.workers.find((w) => w.taskId === 's-1')?.unconfirmedReportHold).toBe(true)
      expect(heldDetail.data.workers.find((w) => w.taskId === 's-2')?.status).toBe('queued')
    }

    // 换账号再切回原账号 -> 旧运行回执均已作废
    backend.switchAccount({ siteId: 'api', userId: 20002, sessionRevision: 2 })
    const crossRun = await backend.orchestration.getRunDetail({ runId: r2.data.runId })
    expect(!crossRun.ok && crossRun.error.code).toBe('RUN_NOT_FOUND')
  })
})
