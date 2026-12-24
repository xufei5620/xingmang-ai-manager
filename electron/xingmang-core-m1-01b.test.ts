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
  createMockAppCenterService,
  createMockUiBackend,
  uiOk,
  type AppCenterDomainEvent,
  type OrchestrationDomainEvent,
  type UiAccountLease,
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

  it('R1-1: isolates cross-account / cross-site / async race state, blocks runId reuse and late message delivery to new account', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', userId: 10001 })
    const appEvents: AppCenterDomainEvent[] = []
    const orcEvents: OrchestrationDomainEvent[] = []
    backend.appCenter.subscribe((ev) => appEvents.push(ev))
    backend.orchestration.subscribe((ev) => orcEvents.push(ev))

    // 1. 不等 notifyViewVisibility 返回就从 xm 切到同号 api -> 必须拒绝 ACCOUNT_SWITCHED 且零广播/零改态
    const inflightVis = backend.appCenter.notifyViewVisibility({ appId: 'canvas', visible: true })
    backend.switchAccount({ siteId: 'api', userId: 10001, sessionRevision: 2 })
    const visRes = await inflightVis
    expect(!visRes.ok && visRes.error.code).toBe('ACCOUNT_SWITCHED')
    expect(appEvents.some((e) => e.type === 'app-resume-updated' || e.type === 'view-visibility-changed')).toBe(false)
    expect(appEvents.filter((e) => e.type === 'account-scope-reset' && e.sessionRevision === 2)).toHaveLength(1)
    const rev2Overview = await backend.appCenter.getOverviewSnapshot()
    expect(rev2Overview.ok && rev2Overview.data.activeAppId).toBe('chat')

    // 2. 用 delayed reader 验证 getAppResumeSnapshot / getOverviewSnapshot / acknowledgeAlert 跨 await 切号竞争同样拒绝
    let mockRev = 1
    let mockLease: UiAccountLease | null = { siteId: 'xm', userId: 10001, sessionRevision: 1 }
    let releaseRead!: () => void
    const customEvents: AppCenterDomainEvent[] = []
    const racedAppCenter = createMockAppCenterService({
      getLease: () => mockLease,
      getSessionRevision: () => mockRev,
      listAllChatConversations: async () => {
        await new Promise<void>((resolve) => {
          releaseRead = resolve
        })
        return uiOk([])
      },
    })
    racedAppCenter.service.subscribe((ev) => customEvents.push(ev))
    racedAppCenter.pushBackgroundAlert({
      alertId: 'a-race-1',
      appId: 'chat',
      severity: 'info',
      customerMessage: '待确认提醒',
      createdAt: '2026-12-24T10:00:00.000Z',
    })
    const overviewPromise = racedAppCenter.service.getOverviewSnapshot()
    mockRev = 2
    mockLease = { siteId: 'api', userId: 10001, sessionRevision: 2 }
    releaseRead()
    const overviewRes = await overviewPromise
    expect(!overviewRes.ok && overviewRes.error.code).toBe('ACCOUNT_SWITCHED')

    mockRev = 2
    const ackPromise = racedAppCenter.service.acknowledgeAlert({ appId: 'chat', alertId: 'a-race-1' })
    mockRev = 3
    mockLease = { siteId: 'xm', userId: 10001, sessionRevision: 3 }
    releaseRead()
    const ackRace = await ackPromise
    expect(!ackRace.ok && ackRace.error.code).toBe('ACCOUNT_SWITCHED')
    expect(customEvents).toHaveLength(0)

    // 3. A 提交计划与传话 -> 切号到 B 后 B 复用 A 的 runId 提交被拒、B 查不到 A 消息、A 迟到回信不得改变 B 或发给 B
    const pARes = await backend.orchestration.listProjects()
    expect(pARes.ok).toBe(true)
    if (!pARes.ok) return
    const gitProjA = pARes.data.find((p) => p.kind === 'git')!
    const coordA = gitProjA.sessions[0]!.dispatchTargetHandle

    const planA = await backend.orchestration.submitTaskPlan({
      projectId: gitProjA.projectId,
      coordinatorSessionHandle: coordA,
      items: [
        {
          taskId: 'a1',
          title: 'A 账号任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '调研结构',
          requirements: '仅属 A',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
      ],
    })
    expect(planA.ok).toBe(true)
    if (!planA.ok) return

    const msgA = await backend.orchestration.sendMessageToSession({
      projectId: gitProjA.projectId,
      recipientHandle: gitProjA.sessions[1]!.dispatchTargetHandle,
      text: 'A 的消息正文',
    })
    expect(msgA.ok).toBe(true)
    if (!msgA.ok) return

    backend.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: 3 })
    orcEvents.length = 0
    const pBRes = await backend.orchestration.listProjects()
    expect(pBRes.ok).toBe(true)
    if (!pBRes.ok) return
    const gitProjB = pBRes.data.find((p) => p.kind === 'git')!
    const coordB = gitProjB.sessions[0]!.dispatchTargetHandle

    const reuseRunIdByB = await backend.orchestration.submitTaskPlan({
      projectId: gitProjB.projectId,
      runId: planA.data.runId,
      coordinatorSessionHandle: coordB,
      items: [
        {
          taskId: 'b1',
          title: 'B 企图复用 runId',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '应被拒绝',
          requirements: '不可覆盖 A',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
      ],
    })
    expect(!reuseRunIdByB.ok && reuseRunIdByB.error.code).toBe('RUN_NOT_FOUND')
    expect(orcEvents).toHaveLength(0)

    const crossMsgRead = await backend.orchestration.getMessageStatus({
      messageId: msgA.data.messageId,
      recipientHandle: msgA.data.recipientHandle,
    })
    expect(!crossMsgRead.ok && crossMsgRead.error.code).toBe('MESSAGE_NOT_FOUND')

    const lateReply = backend.mockOrchestration.updateMessageDeliveryState(
      msgA.data.messageId,
      msgA.data.recipientHandle,
      {
        state: 'replied',
        holdReason: null,
        deliveredWholeConfirmed: true,
        replyText: 'A 的迟到回信',
      },
    )
    expect(lateReply).toBeNull()
    expect(orcEvents).toHaveLength(0)
  })

  it('R1-2: invalidates receipts on stop, round bump, awaiting-review stop, and unconfirmed stop / reopen races', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const coordId = gitProj.sessions[0]!.sessionId

    // 1. 提交计划 -> stopRunOrWorker 已 stopped -> 原 planId + receiptId 不得再启动运行
    const planStop = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 't-stop',
          title: '待停止计划',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '改写文件',
          requirements: '停止后禁止开工',
          writeScope: { mode: 'targeted', targetFiles: ['src/stop.ts'], onlyListedFiles: false },
        },
      ],
    })
    expect(planStop.ok).toBe(true)
    if (!planStop.ok) return
    const stoppedBeforeConfirm = await backend.orchestration.stopRunOrWorker({
      runId: planStop.data.runId,
      includeActiveWorkers: true,
    })
    expect(stoppedBeforeConfirm.ok && stoppedBeforeConfirm.data.run.status).toBe('stopped')

    const replayConfirm = await backend.orchestration.confirmTaskPlan({
      runId: planStop.data.runId,
      planId: planStop.data.planId,
      receiptId: planStop.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(!replayConfirm.ok && (replayConfirm.error.code === 'RECEIPT_INVALID_OR_EXPIRED' || replayConfirm.error.code === 'RUN_NOT_FOUND')).toBe(true)
    const afterReplay = await backend.orchestration.getRunDetail({ runId: planStop.data.runId })
    expect(afterReplay.ok && afterReplay.data.workers).toHaveLength(0)

    // 2. 退回换轮后旧回执失效；awaiting-coordinator-review 被 includeActiveWorkers 停清后作废；等重开撞锁降为排队
    const p2 = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'w1',
          title: '多轮验收任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '写 x.ts',
          requirements: '严格验收',
          writeScope: { mode: 'targeted', targetFiles: ['src/x.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'w2',
          title: '下游依赖 w1',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '读 x.ts',
          requirements: '等 w1 完成后',
          writeScope: { mode: 'targeted', targetFiles: ['src/x.ts'], onlyListedFiles: false },
          dependsOnTaskIds: ['w1'],
        },
        {
          taskId: 'w3',
          title: '等候验收后整体停止任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '写 y.ts',
          requirements: '停清验证',
          writeScope: { mode: 'targeted', targetFiles: ['src/y.ts'], onlyListedFiles: false },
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
    const runId = r2.data.runId
    const w1DispatchId = r2.data.workers.find((w) => w.taskId === 'w1')!.dispatchId

    const staleQReceipt = backend.mockOrchestration.simulateWorkerAskQuestion(runId, 'w1', '第 1 轮普通问题', null)!
    const staleOtherReport = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w1', '第 1 轮初版交回', {
      reportId: 'r1-dup-a',
    })!
    const r1Report = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w1', '第 1 轮正式交回', {
      reportId: 'r1-dup-b',
    })!
    const rework1 = await backend.orchestration.handleSubtaskDecision({
      receiptId: r1Report.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: r1Report.dispatchId,
      round: 1,
      coordinatorSessionId: coordId,
      action: 'rework',
      decisionSource: 'coordinator-tool',
      reason: '第 1 轮需要修改',
    })
    expect(rework1.ok).toBe(true)

    const replayStaleOtherApprove = await backend.orchestration.handleSubtaskDecision({
      receiptId: staleOtherReport.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: w1DispatchId,
      round: 1,
      coordinatorSessionId: coordId,
      action: 'approve',
      decisionSource: 'coordinator-tool',
    })
    expect(!replayStaleOtherApprove.ok && replayStaleOtherApprove.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    const replayOldQ = await backend.orchestration.handleSubtaskDecision({
      receiptId: staleQReceipt.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: w1DispatchId,
      round: 1,
      coordinatorSessionId: coordId,
      questionId: staleQReceipt.questionId,
      action: 'reply-question',
      decisionSource: 'coordinator-tool',
      replyText: '过时答复',
    })
    expect(!replayOldQ.ok && replayOldQ.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    const replayOldApprove = await backend.orchestration.handleSubtaskDecision({
      receiptId: r1Report.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: w1DispatchId,
      round: 1,
      coordinatorSessionId: coordId,
      action: 'approve',
      decisionSource: 'coordinator-tool',
    })
    expect(!replayOldApprove.ok && replayOldApprove.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // awaiting-coordinator-review 与 stopping-unconfirmed 的停清 + 重开锁检查
    const w3Report = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w3', 'w3 提交等待验收')!
    const w1R2Report = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w1', 'w1 第二轮待验收')!
    backend.mockOrchestration.simulatePendingFreshReopen(runId, 'w1', 'started-fresh')
    // w1 正等重开时，之前 w1 第 2 轮待验收回执已失效
    const approveWhileReopen = await backend.orchestration.handleSubtaskDecision({
      receiptId: w1R2Report.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: w1R2Report.dispatchId,
      round: w1R2Report.round,
      coordinatorSessionId: coordId,
      action: 'approve',
      decisionSource: 'coordinator-tool',
    })
    expect(!approveWhileReopen.ok && approveWhileReopen.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // 停 w1 单项前确认整个 run 停止 -> w3 处于 awaiting-coordinator-review 也必须停下并释放写锁且回执作废
    backend.mockOrchestration.simulateWorkerStoppingUnconfirmed(runId, 'w3')
    const stopWhileW3Unconfirmed = await backend.orchestration.stopRunOrWorker({ runId, includeActiveWorkers: true })
    expect(stopWhileW3Unconfirmed.ok && stopWhileW3Unconfirmed.data.allWorkersConfirmedStopped).toBe(false)
    const w3ApproveAfterUnconfirmed = await backend.orchestration.handleSubtaskDecision({
      receiptId: w3Report.receiptId,
      runId,
      taskId: 'w3',
      dispatchId: w3Report.dispatchId,
      round: w3Report.round,
      coordinatorSessionId: coordId,
      action: 'approve',
      decisionSource: 'coordinator-tool',
    })
    expect(!w3ApproveAfterUnconfirmed.ok && w3ApproveAfterUnconfirmed.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // w1 已停下后再调 confirmFreshReopen 应被拒
    const w1State = stopWhileW3Unconfirmed.ok ? stopWhileW3Unconfirmed.data.run.workers.find((w) => w.taskId === 'w1') : undefined
    expect(w1State?.status).toBe('stopped-by-customer')
    const staleReopen = await backend.orchestration.confirmFreshReopen({
      runId,
      taskId: 'w1',
      dispatchId: w1DispatchId,
      confirmed: true,
    })
    expect(!staleReopen.ok).toBe(true)
  })

  it('R1-3: enforces customer-only grant-permission (blocks reply-question bypass) and revokes receipts after scope violation or rework limit', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const coordId = gitProj.sessions[0]!.sessionId

    const plan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'perm-1',
          title: '权限审批测试任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '改 a.ts',
          requirements: '权限须客户点头',
          writeScope: { mode: 'targeted', targetFiles: ['src/a.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'strict-1',
          title: '严格锁越界任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '只改 s.ts',
          requirements: '不准碰别的',
          writeScope: { mode: 'targeted', targetFiles: ['src/s.ts'], onlyListedFiles: true },
        },
        {
          taskId: 'rw-limit-1',
          title: '退回上限作废验收回执任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '写 r.ts',
          requirements: '最多退两次',
          writeScope: { mode: 'targeted', targetFiles: ['src/r.ts'], onlyListedFiles: false },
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

    // 1. permission-approval 停止：只发 grant-permission，reply-question 严禁绕过；客户点 grant-permission 恢复运行
    const permReceipt = backend.mockOrchestration.simulateWorkerAskQuestion(
      runId,
      'perm-1',
      '请求客户批准修改关键脚本权限',
      'permission-approval',
    )!
    expect(permReceipt.expectedActions).toEqual(['grant-permission'])

    const bypassByReply = await backend.orchestration.handleSubtaskDecision({
      receiptId: permReceipt.receiptId,
      runId,
      taskId: 'perm-1',
      dispatchId: permReceipt.dispatchId,
      round: permReceipt.round,
      coordinatorSessionId: coordId,
      questionId: permReceipt.questionId,
      action: 'reply-question',
      decisionSource: 'coordinator-tool',
      replyText: '主会话尝试用普通答复跳过审批',
    })
    expect(!bypassByReply.ok && (bypassByReply.error.code === 'COORDINATOR_APPROVAL_FORBIDDEN' || bypassByReply.error.code === 'RECEIPT_INVALID_OR_EXPIRED')).toBe(true)

    const coordGrant = await backend.orchestration.handleSubtaskDecision({
      receiptId: permReceipt.receiptId,
      runId,
      taskId: 'perm-1',
      dispatchId: permReceipt.dispatchId,
      round: permReceipt.round,
      coordinatorSessionId: coordId,
      questionId: permReceipt.questionId,
      action: 'grant-permission',
      decisionSource: 'coordinator-tool',
    })
    expect(!coordGrant.ok && coordGrant.error.code).toBe('COORDINATOR_APPROVAL_FORBIDDEN')

    const customerGrant = await backend.orchestration.handleSubtaskDecision({
      receiptId: permReceipt.receiptId,
      runId,
      taskId: 'perm-1',
      dispatchId: permReceipt.dispatchId,
      round: permReceipt.round,
      coordinatorSessionId: coordId,
      questionId: permReceipt.questionId,
      action: 'grant-permission',
      decisionSource: 'customer-card',
    })
    expect(customerGrant.ok).toBe(true)
    if (customerGrant.ok) {
      const resumed = customerGrant.data.run.workers.find((w) => w.taskId === 'perm-1')
      expect(resumed?.status).toBe('running')
      expect(resumed?.pendingQuestion).toBeNull()
    }

    // 2. 严格越界后原验收回执立即失效
    const strictApproveRcpt = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'strict-1', '严格任务提交')!
    backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 'strict-1',
      relativeFile: 'src/unlisted-other.ts',
      attribution: 'task-record',
    })
    const staleApproveStrict = await backend.orchestration.handleSubtaskDecision({
      receiptId: strictApproveRcpt.receiptId,
      runId,
      taskId: 'strict-1',
      dispatchId: strictApproveRcpt.dispatchId,
      round: strictApproveRcpt.round,
      coordinatorSessionId: coordId,
      action: 'approve',
      decisionSource: 'coordinator-tool',
    })
    expect(!staleApproveStrict.ok && staleApproveStrict.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // 3. 退回达 2 次上限触发 REWORK_LIMIT_REACHED 后，同张回执也不能再改调 approve 放行
    for (let i = 1; i <= 2; i += 1) {
      const rep = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'rw-limit-1', `提交 ${i}`)!
      await backend.orchestration.handleSubtaskDecision({
        receiptId: rep.receiptId,
        runId,
        taskId: 'rw-limit-1',
        dispatchId: rep.dispatchId,
        round: rep.round,
        coordinatorSessionId: coordId,
        action: 'rework',
        decisionSource: 'coordinator-tool',
        reason: `退回 ${i}`,
      })
    }
    const r3 = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'rw-limit-1', '第 3 次提交')!
    const rwLimit = await backend.orchestration.handleSubtaskDecision({
      receiptId: r3.receiptId,
      runId,
      taskId: 'rw-limit-1',
      dispatchId: r3.dispatchId,
      round: r3.round,
      coordinatorSessionId: coordId,
      action: 'rework',
      decisionSource: 'coordinator-tool',
      reason: '第 3 次退回',
    })
    expect(!rwLimit.ok && rwLimit.error.code).toBe('REWORK_LIMIT_REACHED')
    const approveAfterLimit = await backend.orchestration.handleSubtaskDecision({
      receiptId: r3.receiptId,
      runId,
      taskId: 'rw-limit-1',
      dispatchId: r3.dispatchId,
      round: r3.round,
      coordinatorSessionId: coordId,
      action: 'approve',
      decisionSource: 'coordinator-tool',
    })
    expect(!approveAfterLimit.ok && approveAfterLimit.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')
  })

  it('R1-4: re-verifies dsh ask permission, post-plan uninstall/cross-project handles, preflight on dequeue, duplicate IDs, dangling deps, and empty adjusted plans', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const folderProj = projRes.data.find((p) => p.kind === 'folder')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const coordId = gitProj.sessions[0]!.sessionId

    // 1. 拒绝重复 taskId、悬空依赖、跨项目会话
    const dupPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'dup-1',
          title: '任务 A',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '改 a.ts',
          requirements: '仅改 a',
          writeScope: { mode: 'targeted', targetFiles: ['src/a.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'dup-1',
          title: '重复任务 B',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '改 b.ts',
          requirements: '编号冲突',
          writeScope: { mode: 'targeted', targetFiles: ['src/b.ts'], onlyListedFiles: false },
        },
      ],
    })
    expect(!dupPlan.ok && dupPlan.error.code).toBe('INVALID_INPUT')

    const danglingPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 't-dangling',
          title: '悬空依赖',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '检查依赖',
          requirements: '依赖缺失应拒',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
          dependsOnTaskIds: ['missing-task'],
        },
      ],
    })
    expect(!danglingPlan.ok && danglingPlan.error.code).toBe('INVALID_INPUT')

    const crossProjSessionPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 't-cross',
          title: '跨项目点名会话',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '读目录',
          requirements: '禁止跨项目',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
          targetSessionHandle: folderProj.sessions[0]!.dispatchTargetHandle,
        },
      ],
    })
    expect(!crossProjSessionPlan.ok && crossProjSessionPlan.error.code).toBe('OUTSIDE_PROJECT_SCOPE')

    // 2. dsh 询问模式未核实：confirmTaskPlan 必须拦截 PERMISSION_CEILING_UNVERIFIED
    const dshPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'dsh-w',
          title: 'dsh 写任务',
          ownerRole: 'worker',
          providerId: 'dsh',
          goal: '写 docs/d.md',
          requirements: '先实证询问',
          writeScope: { mode: 'targeted', targetFiles: ['docs/d.md'], onlyListedFiles: false },
        },
      ],
    })
    expect(dshPlan.ok).toBe(true)
    if (!dshPlan.ok) return
    const dshBlocked = await backend.orchestration.confirmTaskPlan({
      runId: dshPlan.data.runId,
      planId: dshPlan.data.planId,
      receiptId: dshPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(!dshBlocked.ok && dshBlocked.error.code).toBe('PERMISSION_CEILING_UNVERIFIED')

    // 删空清单拒绝，删前任保留后任依赖拒绝，补齐实证后成功
    const emptyAdjust = await backend.orchestration.confirmTaskPlan({
      runId: dshPlan.data.runId,
      planId: dshPlan.data.planId,
      receiptId: dshPlan.data.pendingReceipt.receiptId,
      confirmed: true,
      adjustments: [{ taskId: 'dsh-w', removeTask: true }],
    })
    expect(!emptyAdjust.ok && emptyAdjust.error.code).toBe('PLAN_MISSING_REQUIRED_FIELDS')

    backend.mockOrchestration.setProviderAskVerified('dsh', true)
    const dshPass = await backend.orchestration.confirmTaskPlan({
      runId: dshPlan.data.runId,
      planId: dshPlan.data.planId,
      receiptId: dshPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(dshPass.ok && dshPass.data.workers[0]?.status).toBe('running')

    // 3. 出清单后把 Codex 改成未安装（不传 adjustments），确认时必须拦截 TOOL_NOT_INSTALLED
    const uninstallAfterPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'c1',
          title: '先置后卸载检测',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '改写 c.ts',
          requirements: '重查安装状态',
          writeScope: { mode: 'targeted', targetFiles: ['src/c.ts'], onlyListedFiles: false },
        },
      ],
    })
    if (!uninstallAfterPlan.ok) return
    backend.mockOrchestration.setProviderInstallStatus('codex', 'not-installed')
    const blockedAfterUninstall = await backend.orchestration.confirmTaskPlan({
      runId: uninstallAfterPlan.data.runId,
      planId: uninstallAfterPlan.data.planId,
      receiptId: uninstallAfterPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(!blockedAfterUninstall.ok && blockedAfterUninstall.error.code).toBe('TOOL_NOT_INSTALLED')
    backend.mockOrchestration.setProviderInstallStatus('codex', 'installed')

    // 4. 上游完成后模拟预检已变 -> 排队下游 B 不得出队启动
    const queuePlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'qA',
          title: '前置 A',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '写 qa.ts',
          requirements: '完成 A',
          writeScope: { mode: 'targeted', targetFiles: ['src/qa.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'qB',
          title: '排队后置 B',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '读 qa.ts 写 qb.ts',
          requirements: '预检变时禁启动',
          writeScope: { mode: 'targeted', targetFiles: ['src/qb.ts'], onlyListedFiles: false },
          dependsOnTaskIds: ['qA'],
        },
      ],
    })
    if (!queuePlan.ok) return
    const queueRun = await backend.orchestration.confirmTaskPlan({
      runId: queuePlan.data.runId,
      planId: queuePlan.data.planId,
      receiptId: queuePlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!queueRun.ok) return
    backend.mockOrchestration.setPreflightContextChanged(queueRun.data.runId, true)
    const qAReport = backend.mockOrchestration.simulateWorkerSubmitResult(queueRun.data.runId, 'qA', 'A 已完成')!
    const approveA = await backend.orchestration.handleSubtaskDecision({
      receiptId: qAReport.receiptId,
      runId: queueRun.data.runId,
      taskId: 'qA',
      dispatchId: qAReport.dispatchId,
      round: qAReport.round,
      coordinatorSessionId: coordId,
      action: 'approve',
      decisionSource: 'coordinator-tool',
    })
    expect(approveA.ok).toBe(true)
    if (approveA.ok) {
      expect(approveA.data.startedNextTaskIds).toEqual([])
      expect(approveA.data.run.workers.find((w) => w.taskId === 'qB')?.status).toBe('queued')
    }
  })

  it('R1-5: paginates 21+ conversations, surfaces pre-worker plan-confirm/coordinator-self/stopping-unconfirmed/question vs permission, preserves re-entrant reset ordering, and deep-clones snapshots', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })

    // 1. 创建满 21 条以上对话，仅让第 21+ 条处于运行中 -> 总览与 chat 切回快照必须看到
    for (let i = 0; i < 19; i += 1) {
      await backend.chat.createConversation({ providerId: 'claude', title: `常规空闲对话 ${i + 1}` })
    }
    const conv21 = await backend.chat.createConversation({ providerId: 'claude', title: '第 21 条后台运行中对话' })
    expect(conv21.ok).toBe(true)
    if (!conv21.ok) return
    await backend.chat.sendMessage({ conversationId: conv21.data.conversationId, text: '请保持后台跑着' })

    const chatSnap = await backend.appCenter.getAppResumeSnapshot({ appId: 'chat' })
    expect(chatSnap.ok).toBe(true)
    if (chatSnap.ok) {
      expect(chatSnap.data.activeTasks.some((t) => t.resourceRef === conv21.data.conversationId)).toBe(true)
    }
    const ov21 = await backend.appCenter.getOverviewSnapshot()
    expect(ov21.ok && ov21.data.totalActiveTaskCount).toBeGreaterThanOrEqual(1)

    // 2. orchestration 仅有 awaiting-plan-confirm（workers=[]）时总览也能见到待确认
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const pendingPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'unconfirmed-1',
          title: '未确认计划项',
          ownerRole: 'coordinator-self',
          providerId: 'claude',
          goal: '待客户确认',
          requirements: '总览必显',
          writeScope: { mode: 'targeted', targetFiles: ['src/p.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'q-worker',
          title: '提问分支子任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '区分提问和权限',
          requirements: '类型准确',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
      ],
    })
    if (!pendingPlan.ok) return
    const wbBeforeConfirm = await backend.appCenter.getAppResumeSnapshot({ appId: 'workbench' })
    expect(wbBeforeConfirm.ok && wbBeforeConfirm.data.pendingApprovals.some((a) => a.kind === 'plan-confirm')).toBe(true)
    const ovPending = await backend.appCenter.getOverviewSnapshot()
    expect(ovPending.ok && ovPending.data.totalPendingApprovalCount).toBeGreaterThanOrEqual(1)

    // 确认后覆盖 coordinatorSelfNeedsCustomerPrompt、stopping-unconfirmed、普通 question vs 权限 permission
    await backend.orchestration.confirmTaskPlan({
      runId: pendingPlan.data.runId,
      planId: pendingPlan.data.planId,
      receiptId: pendingPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    backend.mockOrchestration.triggerCoordinatorSelfEndOfTurn(pendingPlan.data.runId, 'unconfirmed-1')
    backend.mockOrchestration.triggerCoordinatorSelfEndOfTurn(pendingPlan.data.runId, 'unconfirmed-1')
    backend.mockOrchestration.simulateWorkerAskQuestion(pendingPlan.data.runId, 'q-worker', '普通提问文本', null)
    const wbWithSelfPrompt = await backend.appCenter.getAppResumeSnapshot({ appId: 'workbench' })
    expect(wbWithSelfPrompt.ok).toBe(true)
    if (wbWithSelfPrompt.ok) {
      expect(wbWithSelfPrompt.data.pendingApprovals.some((a) => a.approvalId.startsWith('orc-coord-self-'))).toBe(true)
      expect(wbWithSelfPrompt.data.pendingApprovals.some((a) => a.kind === 'question')).toBe(true)
    }

    backend.mockOrchestration.simulateWorkerStoppingUnconfirmed(pendingPlan.data.runId, 'q-worker')
    const wbUnconfirmed = await backend.appCenter.getAppResumeSnapshot({ appId: 'workbench' })
    expect(
      wbUnconfirmed.ok && wbUnconfirmed.data.activeTasks.some((t) => t.currentStepLabel.includes('停清待确认')),
    ).toBe(true)

    // 3. 对外快照与提醒深拷贝隔离：修改返回对象不能篡改内部态
    const pushed = backend.mockAppCenter.pushBackgroundAlert({
      alertId: 'clone-alert-1',
      appId: 'mail',
      severity: 'info',
      customerMessage: '原始提醒文本',
      createdAt: '2026-12-24T10:10:00.000Z',
    })
    ;(pushed as { customerMessage: string }).customerMessage = '外部篡改文本'
    const mailSnap1 = await backend.appCenter.getAppResumeSnapshot({ appId: 'mail' })
    expect(mailSnap1.ok && mailSnap1.data.recentAlerts[0]?.customerMessage).toBe('原始提醒文本')
    if (mailSnap1.ok && mailSnap1.data.recentAlerts[0]) {
      ;(mailSnap1.data.recentAlerts[0] as { customerMessage: string }).customerMessage = '二次篡改'
      const mailSnap2 = await backend.appCenter.getAppResumeSnapshot({ appId: 'mail' })
      expect(mailSnap2.ok && mailSnap2.data.recentAlerts[0]?.customerMessage).toBe('原始提醒文本')
    }

    await backend.flushTurns()

    // 4. 切号重入：S1 触发 switchAccount(rev+1) 时，后注册的 S2 不得先收版本 3 再收版本 2；chat 触发 setScenario 不丢 clearRendererDrafts
    const s2Revs: number[] = []
    let reentrantOnce = false
    backend.appCenter.subscribe((ev) => {
      if (ev.type === 'account-scope-reset' && ev.sessionRevision === 2 && !reentrantOnce) {
        reentrantOnce = true
        backend.switchAccount({ siteId: 'api', userId: 30003, sessionRevision: 3 })
      }
    })
    backend.appCenter.subscribe((ev) => {
      if (ev.type === 'account-scope-reset') {
        s2Revs.push(ev.sessionRevision)
      }
    })
    backend.switchAccount({ siteId: 'api', userId: 20002, sessionRevision: 2 })
    expect(s2Revs).toEqual([3])

    let clearedOnScenarioRace = false
    let racedScenarioOnce = false
    backend.chat.subscribe((ev) => {
      if (ev.type === 'account-scope-reset' && ev.sessionRevision === 4 && !racedScenarioOnce) {
        racedScenarioOnce = true
        backend.setScenario('zero-balance')
      }
    })
    backend.appCenter.subscribe((ev) => {
      if (ev.type === 'account-scope-reset' && ev.sessionRevision === 4 && ev.clearRendererDrafts) {
        clearedOnScenarioRace = true
      }
    })
    backend.switchAccount({ siteId: 'xm', userId: 40004, sessionRevision: 4 })
    expect(clearedOnScenarioRace).toBe(true)
  })

  it('R1-6: caps switchProviderContinue at source ceiling, detects spawned terminal channel, increments segmentIndex, filters uninstalled/cross-billing candidates on 402, and holds replied under holdReason', async () => {
    const backend = createMockUiBackend({ scenario: 'zero-balance', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle

    // 1. 原会话权限上限为 ask：请求 full-access 切换 Codex 仍必须收紧到 ask
    const cappedSwitch = await backend.orchestration.switchProviderContinue({
      projectId: gitProj.projectId,
      sourceSessionHandle: coordHandle,
      fromProviderId: 'claude',
      toProviderId: 'codex',
      toBillingSourceKind: 'xingmang-account',
      requestedPermissionMode: 'full-access',
      confirmedByCustomer: true,
    })
    expect(cappedSwitch.ok).toBe(true)
    if (cappedSwitch.ok) {
      expect(cappedSwitch.data.permissionModeApplied).toBe('ask')
      expect(cappedSwitch.data.permissionDowngraded).toBe(true)
      expect(cappedSwitch.data.billingSegment.segmentIndex).toBe(2)
    }

    // 2. 新派活的 embedded-terminal 子任务切 AI 必须识别真实终端通道且连续切换递增段号 (2 -> 3)
    const termPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'term-new-1',
          title: '新开终端子任务',
          ownerRole: 'worker',
          providerId: 'claude',
          preferredChannel: 'embedded-terminal',
          goal: '终端验证',
          requirements: '保留终端真实通道',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
      ],
    })
    if (!termPlan.ok) return
    const termRun = await backend.orchestration.confirmTaskPlan({
      runId: termPlan.data.runId,
      planId: termPlan.data.planId,
      receiptId: termPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!termRun.ok) return
    const termWorker = termRun.data.workers[0]!
    expect(termWorker.channel).toBe('embedded-terminal')

    const sw1 = await backend.orchestration.switchProviderContinue({
      projectId: gitProj.projectId,
      sourceSessionHandle: termWorker.targetSessionHandle,
      runId: termRun.data.runId,
      taskId: termWorker.taskId,
      fromProviderId: 'claude',
      toProviderId: 'codex',
      toBillingSourceKind: 'official-account',
      requestedPermissionMode: 'full-access',
      confirmedByCustomer: true,
    })
    expect(sw1.ok).toBe(true)
    if (!sw1.ok) return
    expect(sw1.data.channel).toBe('embedded-terminal')
    expect(sw1.data.continuationMode).toBe('new-session-with-summary')
    expect(sw1.data.permissionModeApplied).toBe('ask')
    expect(sw1.data.permissionDowngraded).toBe(true)
    expect(sw1.data.billingSegment.segmentIndex).toBe(2)

    const sw2 = await backend.orchestration.switchProviderContinue({
      projectId: gitProj.projectId,
      sourceSessionHandle: sw1.data.targetSessionHandle,
      runId: termRun.data.runId,
      taskId: termWorker.taskId,
      fromProviderId: 'codex',
      toProviderId: 'claude',
      toBillingSourceKind: 'official-account',
      requestedPermissionMode: 'ask',
      confirmedByCustomer: true,
    })
    expect(sw2.ok).toBe(true)
    if (sw2.ok) {
      expect(sw2.data.channel).toBe('embedded-terminal')
      expect(sw2.data.billingSegment.segmentIndex).toBe(3)
    }

    // 3. 官方账号余额不足（即使星芒账户仍有余额）绝不能推荐扣星芒余额候选；Claude 未安装时不得出现在候选名单
    backend.setScenario('ready')
    const official402 = await backend.orchestration.classifyInterruption({
      category: 'insufficient-balance',
      detailSummary: '402 quota empty',
      currentProviderId: 'codex',
      currentBillingSourceKind: 'official-account',
    })
    expect(official402.ok).toBe(true)
    if (official402.ok) {
      expect(official402.data.switchCandidates.every((c) => !c.billingSource.deductsXingmangBalance)).toBe(true)
    }

    backend.mockOrchestration.setProviderInstallStatus('claude', 'not-installed')
    const xm402NoClaude = await backend.orchestration.classifyInterruption({
      category: 'insufficient-balance',
      detailSummary: '402 balance',
      currentProviderId: 'codex',
      currentBillingSourceKind: 'xingmang-account',
    })
    expect(xm402NoClaude.ok).toBe(true)
    if (xm402NoClaude.ok) {
      expect(xm402NoClaude.data.switchCandidates.some((c) => c.providerId === 'claude')).toBe(false)
      expect(xm402NoClaude.data.allowSwitchProvider).toBe(false)
    }
    backend.mockOrchestration.setProviderInstallStatus('claude', 'installed')

    // 4. 传话仅短指针或 busy 未确认全文时即使试图写 replied 也必须留在 queued
    const msg = await backend.orchestration.sendMessageToSession({
      projectId: gitProj.projectId,
      recipientHandle: gitProj.sessions[1]!.dispatchTargetHandle,
      text: '完整任务上下文说明',
    })
    if (!msg.ok) return
    const busyReply = backend.mockOrchestration.updateMessageDeliveryState(
      msg.data.messageId,
      msg.data.recipientHandle,
      {
        state: 'replied',
        holdReason: 'busy',
        deliveredWholeConfirmed: false,
        replyText: '过早伪造回复',
      },
    )
    expect(busyReply?.state).toBe('queued')
    expect(busyReply?.replyText).toBeNull()

    const ptrReply = backend.mockOrchestration.updateMessageDeliveryState(
      msg.data.messageId,
      msg.data.recipientHandle,
      {
        state: 'replied',
        holdReason: 'pointer-only',
        deliveredWholeConfirmed: false,
        replyText: '短指针回复',
      },
    )
    expect(ptrReply?.state).toBe('queued')
    expect(ptrReply?.replyText).toBeNull()

    const confirmedReply = backend.mockOrchestration.updateMessageDeliveryState(
      msg.data.messageId,
      msg.data.recipientHandle,
      {
        state: 'replied',
        holdReason: null,
        deliveredWholeConfirmed: true,
        replyText: '已读全文并回复',
      },
    )
    expect(confirmedReply?.state).toBe('replied')
    expect(confirmedReply?.replyText).toBe('已读全文并回复')
  })
})
