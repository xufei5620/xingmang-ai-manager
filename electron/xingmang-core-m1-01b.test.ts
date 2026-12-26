import { randomUUID } from 'node:crypto'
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
    await backend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: convRes.data.conversationId, text: '生成结构说明' })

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
    const forbidGrant = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'grant-permission',
    })
    expect(!forbidGrant.ok && forbidGrant.error.code).toBe('COORDINATOR_APPROVAL_FORBIDDEN')

    // 4. 错回执编号被拒；正在跑写入时被拒 COORDINATOR_SELF_ROW_BUSY；未写多改文件理由被拒 EXTRA_FILES_REASON_REQUIRED
    const badReceipt = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: 'wrong-rcpt',
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      extraFilesReason: '补理由',
    })
    expect(!badReceipt.ok && badReceipt.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    backend.mockOrchestration.setCoordinatorSelfBusy(runId, true)
    const busyReject = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      extraFilesReason: '补理由',
    })
    expect(!busyReject.ok && busyReject.error.code).toBe('COORDINATOR_SELF_ROW_BUSY')
    backend.mockOrchestration.setCoordinatorSelfBusy(runId, false)

    const missingReasonReject = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
    })
    expect(!missingReasonReject.ok && missingReasonReject.error.code).toBe('EXTRA_FILES_REASON_REQUIRED')

    // 5. 条件齐全后签发有效回执：释放写锁并由宿主启动下游 t2；旧回执立刻失效不能重放
    const selfPass = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
      reason: '公共接口已就绪',
      extraFilesReason: '同步补了同域类型声明',
    })
    expect(selfPass.ok).toBe(true)
    if (selfPass.ok) {
      expect(selfPass.data.writeLockReleased).toBe(true)
      expect(selfPass.data.startedNextTaskIds).toContain('t2')
    }
    const replaySelf = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: selfReceipt.receiptId,
      runId,
      taskId: 'self-1',
      dispatchId: selfReceipt.dispatchId,
      round: selfReceipt.round,
      coordinatorSessionId: coordSessionId,
      action: 'complete-coordinator-self',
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
    const afterExtPause = await backend.orchestration.getRunDetail({ runId })
    expect(afterExtPause.ok && afterExtPause.data.workers.find((w) => w.taskId === 't2')?.status).toBe('awaiting-customer')

    const extReRead = backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 't2',
      relativeFile: 'src/a.ts',
      attribution: 'external-unknown',
      customerReReadAfterExternalEdit: true,
    })
    expect(extReRead?.customerReReadAfterExternalEdit).toBe(true)
    const afterExtResume = await backend.orchestration.getRunDetail({ runId })
    expect(afterExtResume.ok && afterExtResume.data.workers.find((w) => w.taskId === 't2')?.status).toBe('running')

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
      const rw = await backend.mockOrchestration.simulateCoordinatorDecision({
        receiptId: r.receiptId,
        runId,
        taskId: 't2',
        dispatchId: r.dispatchId,
        round: r.round,
        coordinatorSessionId: coordSessionId,
        action: 'rework',
        reason: `第 ${round} 次修改要求`,
      })
      expect(rw.ok && rw.data.reworkCount).toBe(round)
    }
    const r3 = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 't2', 't2 第 3 次提交')!
    const limitErr = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: r3.receiptId,
      runId,
      taskId: 't2',
      dispatchId: r3.dispatchId,
      round: r3.round,
      coordinatorSessionId: coordSessionId,
      action: 'rework',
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
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const codexHandle = gitProj.sessions[1]!.dispatchTargetHandle
    const claudeTermHandle = gitProj.sessions[2]!.dispatchTargetHandle

    backend.mockOrchestration.setSessionInterruptionState(codexHandle, {
      category: 'local-network-offline',
      detailSummary: 'net down',
    })
    const offline = await backend.orchestration.getContinueOptions({ sessionHandle: codexHandle })
    expect(offline.ok).toBe(true)
    if (offline.ok) {
      expect(offline.data.interruptionKind).toBe('local-network-offline')
      expect(offline.data.allowSwitchProvider).toBe(false)
      expect(offline.data.allowTopup).toBe(false)
      expect(offline.data.autoSwitched).toBe(false)
    }

    backend.mockOrchestration.setSessionInterruptionState(codexHandle, {
      category: 'insufficient-balance',
      detailSummary: '余额不足',
    })
    const lowBalance = await backend.orchestration.getContinueOptions({ sessionHandle: codexHandle })
    expect(lowBalance.ok).toBe(true)
    if (lowBalance.ok) {
      expect(lowBalance.data.interruptionKind).toBe('insufficient-balance')
      expect(lowBalance.data.allowTopup).toBe(true)
      expect(lowBalance.data.switchCandidates.every((c) => !c.billingSource.deductsXingmangBalance)).toBe(true)
    }

    // 切回有余额后验证凭一次性 candidateId 换 AI 接着做与权限收紧、终端无 transcript 只传回卷文本
    backend.setScenario('ready')

    // 3. M1-11 必须凭主进程签发的一次性 candidateId 切换，且权限只收不放、终端无 transcript 只传回卷文本
    backend.mockOrchestration.setSessionInterruptionState(coordHandle, {
      category: 'service-busy',
      hadHistoricalImages: true,
      transcriptTotalChars: 42_000,
    })
    const coordOpts = await backend.orchestration.getContinueOptions({ sessionHandle: coordHandle })
    expect(coordOpts.ok).toBe(true)
    const codexChatCand = coordOpts.ok
      ? coordOpts.data.switchCandidates.find(
          (c) => c.providerId === 'codex' && c.billingSource.kind === 'xingmang-account',
        )
      : undefined
    expect(codexChatCand).toBeDefined()

    const badCand = await backend.orchestration.switchProviderContinue({
      sessionHandle: coordHandle,
      candidateId: 'cand-non-existent',
      requestedPermissionMode: 'accept-edits',
    })
    expect(!badCand.ok && badCand.error.code).toBe('CANDIDATE_INVALID_OR_EXPIRED')

    const switchedChat = await backend.orchestration.switchProviderContinue({
      sessionHandle: coordHandle,
      candidateId: codexChatCand!.candidateId,
      requestedPermissionMode: 'accept-edits',
    })
    expect(switchedChat.ok).toBe(true)
    if (switchedChat.ok) {
      expect(switchedChat.data.continuationMode).toBe('same-conversation')
      expect(switchedChat.data.permissionModeApplied).toBe('ask') // Codex 无 accept-edits，保守降到 ask
      expect(switchedChat.data.permissionDowngraded).toBe(true)
      expect(switchedChat.data.omittedEarlyHistory).toBe(true)
      expect(switchedChat.data.droppedItems.some((d) => d.includes('图片'))).toBe(true)
    }

    backend.mockOrchestration.setSessionInterruptionState(claudeTermHandle, {
      category: 'service-busy',
      terminalHasTranscript: false,
    })
    const termOpts = await backend.orchestration.getContinueOptions({ sessionHandle: claudeTermHandle })
    expect(termOpts.ok).toBe(true)
    const codexOfficialCand = termOpts.ok
      ? termOpts.data.switchCandidates.find(
          (c) => c.providerId === 'codex' && c.billingSource.kind === 'official-account',
        )
      : undefined
    expect(codexOfficialCand).toBeDefined()

    const switchedTerm = await backend.orchestration.switchProviderContinue({
      sessionHandle: claudeTermHandle,
      candidateId: codexOfficialCand!.candidateId,
      requestedPermissionMode: 'ask',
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
    const r1Report = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w1', '第 1 轮正式交回', {
      reportId: 'r1-dup-a',
    })!
    const lateDupInSameRound = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w1', '第 1 轮重复晚到交回', {
      reportId: 'r1-dup-b',
    })
    expect(lateDupInSameRound).toBeNull()
    const rework1 = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: r1Report.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: r1Report.dispatchId,
      round: 1,
      coordinatorSessionId: coordId,
      action: 'rework',
      reason: '第 1 轮需要修改',
    })
    expect(rework1.ok).toBe(true)

    const replayOldQ = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: staleQReceipt.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: w1DispatchId,
      round: 1,
      coordinatorSessionId: coordId,
      questionId: staleQReceipt.questionId,
      action: 'reply-question',
      replyText: '过时答复',
    })
    expect(!replayOldQ.ok && replayOldQ.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    const replayOldApprove = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: r1Report.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: w1DispatchId,
      round: 1,
      coordinatorSessionId: coordId,
      action: 'approve',
    })
    expect(!replayOldApprove.ok && replayOldApprove.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // awaiting-coordinator-review 与 stopping-unconfirmed 的停清 + 重开锁检查
    const w3Report = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w3', 'w3 提交等待验收')!
    const w1R2Report = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'w1', 'w1 第二轮待验收')!
    backend.mockOrchestration.simulatePendingFreshReopen(runId, 'w1', 'started-fresh')
    // w1 正等重开时，之前 w1 第 2 轮待验收回执已失效
    const approveWhileReopen = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: w1R2Report.receiptId,
      runId,
      taskId: 'w1',
      dispatchId: w1R2Report.dispatchId,
      round: w1R2Report.round,
      coordinatorSessionId: coordId,
      action: 'approve',
    })
    expect(!approveWhileReopen.ok && approveWhileReopen.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // 停 w1 单项前确认整个 run 停止 -> w3 处于 awaiting-coordinator-review 也必须停下并释放写锁且回执作废
    backend.mockOrchestration.simulateWorkerStoppingUnconfirmed(runId, 'w3')
    const stopWhileW3Unconfirmed = await backend.orchestration.stopRunOrWorker({ runId, includeActiveWorkers: true })
    expect(stopWhileW3Unconfirmed.ok && stopWhileW3Unconfirmed.data.allWorkersConfirmedStopped).toBe(false)
    const w3ApproveAfterUnconfirmed = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: w3Report.receiptId,
      runId,
      taskId: 'w3',
      dispatchId: w3Report.dispatchId,
      round: w3Report.round,
      coordinatorSessionId: coordId,
      action: 'approve',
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

    const bypassByReply = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: permReceipt.receiptId,
      runId,
      taskId: 'perm-1',
      dispatchId: permReceipt.dispatchId,
      round: permReceipt.round,
      coordinatorSessionId: coordId,
      questionId: permReceipt.questionId,
      action: 'reply-question',
      replyText: '主会话尝试用普通答复跳过审批',
    })
    expect(!bypassByReply.ok && (bypassByReply.error.code === 'COORDINATOR_APPROVAL_FORBIDDEN' || bypassByReply.error.code === 'RECEIPT_INVALID_OR_EXPIRED')).toBe(true)

    const coordGrant = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: permReceipt.receiptId,
      runId,
      taskId: 'perm-1',
      dispatchId: permReceipt.dispatchId,
      round: permReceipt.round,
      coordinatorSessionId: coordId,
      questionId: permReceipt.questionId,
      action: 'grant-permission',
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
    const staleApproveStrict = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: strictApproveRcpt.receiptId,
      runId,
      taskId: 'strict-1',
      dispatchId: strictApproveRcpt.dispatchId,
      round: strictApproveRcpt.round,
      coordinatorSessionId: coordId,
      action: 'approve',
    })
    expect(!staleApproveStrict.ok && staleApproveStrict.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    // 3. 退回达 2 次上限触发 REWORK_LIMIT_REACHED 后，同张回执也不能再改调 approve 放行
    for (let i = 1; i <= 2; i += 1) {
      const rep = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'rw-limit-1', `提交 ${i}`)!
      await backend.mockOrchestration.simulateCoordinatorDecision({
        receiptId: rep.receiptId,
        runId,
        taskId: 'rw-limit-1',
        dispatchId: rep.dispatchId,
        round: rep.round,
        coordinatorSessionId: coordId,
        action: 'rework',
        reason: `退回 ${i}`,
      })
    }
    const r3 = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'rw-limit-1', '第 3 次提交')!
    const rwLimit = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: r3.receiptId,
      runId,
      taskId: 'rw-limit-1',
      dispatchId: r3.dispatchId,
      round: r3.round,
      coordinatorSessionId: coordId,
      action: 'rework',
      reason: '第 3 次退回',
    })
    expect(!rwLimit.ok && rwLimit.error.code).toBe('REWORK_LIMIT_REACHED')
    const approveAfterLimit = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: r3.receiptId,
      runId,
      taskId: 'rw-limit-1',
      dispatchId: r3.dispatchId,
      round: r3.round,
      coordinatorSessionId: coordId,
      action: 'approve',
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
    const approveA = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: qAReport.receiptId,
      runId: queueRun.data.runId,
      taskId: 'qA',
      dispatchId: qAReport.dispatchId,
      round: qAReport.round,
      coordinatorSessionId: coordId,
      action: 'approve',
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
    await backend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: conv21.data.conversationId, text: '请保持后台跑着' })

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
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const codexHandle = gitProj.sessions[1]!.dispatchTargetHandle
    const claudeTermHandle = gitProj.sessions[2]!.dispatchTargetHandle

    // 1. 原会话权限上限为 ask：请求 full-access 切换 Codex 仍必须收紧到 ask
    backend.mockOrchestration.setSessionInterruptionState(coordHandle, { category: 'service-busy' })
    const coordOpts = await backend.orchestration.getContinueOptions({ sessionHandle: coordHandle })
    expect(coordOpts.ok).toBe(true)
    const coordCand = coordOpts.ok
      ? coordOpts.data.switchCandidates.find(
          (c) => c.providerId === 'codex' && c.billingSource.kind === 'xingmang-account',
        )
      : undefined
    const cappedSwitch = await backend.orchestration.switchProviderContinue({
      sessionHandle: coordHandle,
      candidateId: coordCand!.candidateId,
      requestedPermissionMode: 'full-access',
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
          billingSourceKind: 'official-account',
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

    const termOpts1 = await backend.orchestration.getContinueOptions({ sessionHandle: termWorker.targetSessionHandle })
    const termCand1 = termOpts1.ok
      ? termOpts1.data.switchCandidates.find(
          (c) => c.providerId === 'codex' && c.billingSource.kind === 'official-account',
        )
      : undefined
    const sw1 = await backend.orchestration.switchProviderContinue({
      sessionHandle: termWorker.targetSessionHandle,
      candidateId: termCand1!.candidateId,
      requestedPermissionMode: 'full-access',
    })
    expect(sw1.ok).toBe(true)
    if (!sw1.ok) return
    expect(sw1.data.channel).toBe('embedded-terminal')
    expect(sw1.data.continuationMode).toBe('new-session-with-summary')
    expect(sw1.data.permissionModeApplied).toBe('ask')
    expect(sw1.data.permissionDowngraded).toBe(true)
    expect(sw1.data.billingSegment.segmentIndex).toBe(2)

    const termOpts2 = await backend.orchestration.getContinueOptions({ sessionHandle: sw1.data.targetSessionHandle })
    const termCand2 = termOpts2.ok
      ? termOpts2.data.switchCandidates.find(
          (c) => c.providerId === 'claude' && c.billingSource.kind === 'official-account',
        )
      : undefined
    const sw2 = await backend.orchestration.switchProviderContinue({
      sessionHandle: sw1.data.targetSessionHandle,
      candidateId: termCand2!.candidateId,
      requestedPermissionMode: 'ask',
    })
    expect(sw2.ok).toBe(true)
    if (sw2.ok) {
      expect(sw2.data.channel).toBe('embedded-terminal')
      expect(sw2.data.billingSegment.segmentIndex).toBe(3)
    }

    // 3. 官方账号余额不足（即使星芒账户仍有余额）绝不能推荐扣星芒余额候选；Claude 未安装时不得出现在候选名单
    backend.setScenario('ready')
    backend.mockOrchestration.setSessionInterruptionState(claudeTermHandle, {
      category: 'insufficient-balance',
      detailSummary: '402 quota empty',
    })
    const official402 = await backend.orchestration.getContinueOptions({ sessionHandle: claudeTermHandle })
    expect(official402.ok).toBe(true)
    if (official402.ok) {
      expect(official402.data.switchCandidates.every((c) => !c.billingSource.deductsXingmangBalance)).toBe(true)
    }

    backend.mockOrchestration.setProviderInstallStatus('claude', 'not-installed')
    backend.mockOrchestration.setSessionInterruptionState(codexHandle, {
      category: 'insufficient-balance',
      detailSummary: '402 balance',
    })
    const xm402NoClaude = await backend.orchestration.getContinueOptions({ sessionHandle: codexHandle })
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

  it('R2-1: blocks late submit/question while awaiting customer approval or scope confirm and preserves customer manual rework receipt on limit reached', async () => {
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
          taskId: 'a-task',
          title: '待批权限前置任务 A',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '改 a.ts',
          requirements: '必须经客户审批',
          writeScope: { mode: 'targeted', targetFiles: ['src/a.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'b-task',
          title: '依赖 A 的下游 B',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '改 b.ts',
          requirements: 'A 未真正验收前绝不能跑',
          writeScope: { mode: 'targeted', targetFiles: ['src/b.ts'], onlyListedFiles: false },
          dependsOnTaskIds: ['a-task'],
        },
        {
          taskId: 's-task',
          title: '严格越界后拒收迟到交回',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '只改 s.ts',
          requirements: '越界后等客户',
          writeScope: { mode: 'targeted', targetFiles: ['src/s.ts'], onlyListedFiles: true },
        },
        {
          taskId: 'rw-task',
          title: '达退回上限保留客户手动再退入口',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '写 rw.ts',
          requirements: '第 3 次退回转客户手动入口',
          writeScope: { mode: 'targeted', targetFiles: ['src/rw.ts'], onlyListedFiles: false },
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

    // 1. A 请求 permission-approval 后，迟到的 submitResult 与普通提问都必须被拒，原审批保留且 B 仍排队
    const permRcpt = backend.mockOrchestration.simulateWorkerAskQuestion(
      runId,
      'a-task',
      '请求客户批准权限',
      'permission-approval',
    )!
    expect(permRcpt).not.toBeNull()
    expect(backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'a-task', '迟到的正式交回')).toBeNull()
    expect(backend.mockOrchestration.simulateWorkerAskQuestion(runId, 'a-task', '普通问题顶替', null)).toBeNull()
    const detailAfterLate = await backend.orchestration.getRunDetail({ runId })
    if (detailAfterLate.ok) {
      const aWorker = detailAfterLate.data.workers.find((w) => w.taskId === 'a-task')
      expect(aWorker?.status).toBe('awaiting-customer')
      expect(aWorker?.pendingQuestion?.stopReason).toBe('permission-approval')
      expect(detailAfterLate.data.workers.find((w) => w.taskId === 'b-task')?.status).toBe('queued')
    }
    // 客户仍能按原 permRcpt 批准，恢复 running，此时才允许提交并放行 B
    const granted = await backend.orchestration.handleSubtaskDecision({
      receiptId: permRcpt.receiptId,
      runId,
      taskId: 'a-task',
      dispatchId: permRcpt.dispatchId,
      round: permRcpt.round,
      coordinatorSessionId: coordId,
      questionId: permRcpt.questionId,
      action: 'grant-permission',
    })
    expect(granted.ok && granted.data.decidedByLabel).toBe('客户')
    expect(granted.ok && granted.data.run.workers.find((w) => w.taskId === 'b-task')?.status).toBe('queued')

    // 2. 严格越界进入 awaiting-customer 后同样拒收迟到交回与普通提问
    backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 's-task',
      relativeFile: 'src/unlisted.ts',
      attribution: 'task-record',
    })
    expect(backend.mockOrchestration.simulateWorkerSubmitResult(runId, 's-task', '越界后迟到交回')).toBeNull()
    expect(backend.mockOrchestration.simulateWorkerAskQuestion(runId, 's-task', '越界后普通提问', null)).toBeNull()

    // 3. 达到 2 次自动退回上限后，必须保留客户专属 pendingReceipt 且仅客户入口可手动再退或放行
    for (let i = 1; i <= 2; i += 1) {
      const sub = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'rw-task', `第 ${i} 次交回`)!
      const rwRes = await backend.mockOrchestration.simulateCoordinatorDecision({
        receiptId: sub.receiptId,
        runId,
        taskId: 'rw-task',
        dispatchId: sub.dispatchId,
        round: sub.round,
        coordinatorSessionId: coordId,
        action: 'rework',
        reason: `第 ${i} 次返工`,
      })
      expect(rwRes.ok).toBe(true)
    }
    const r3 = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'rw-task', '第 3 次交回')!
    const limitRes = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: r3.receiptId,
      runId,
      taskId: 'rw-task',
      dispatchId: r3.dispatchId,
      round: r3.round,
      coordinatorSessionId: coordId,
      action: 'rework',
      reason: '第 3 次尝试自动退回',
    })
    expect(!limitRes.ok && limitRes.error.code).toBe('REWORK_LIMIT_REACHED')
    const afterLimit = await backend.orchestration.getRunDetail({ runId })
    expect(afterLimit.ok).toBe(true)
    if (!afterLimit.ok) return
    const customerLimitRcpt = afterLimit.data.pendingReceipts.find((r) => r.taskId === 'rw-task')
    expect(customerLimitRcpt).toBeDefined()
    expect(customerLimitRcpt?.expectedActions).toContain('rework')
    if (!customerLimitRcpt) return

    const coordRetryBlocked = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: customerLimitRcpt.receiptId,
      runId,
      taskId: 'rw-task',
      dispatchId: customerLimitRcpt.dispatchId,
      round: customerLimitRcpt.round,
      coordinatorSessionId: coordId,
      action: 'rework',
      reason: '主会话想用客户回执',
    })
    expect(!coordRetryBlocked.ok && coordRetryBlocked.error.code).toBe('COORDINATOR_APPROVAL_FORBIDDEN')

    const customerManualRework = await backend.orchestration.handleSubtaskDecision({
      receiptId: customerLimitRcpt.receiptId,
      runId,
      taskId: 'rw-task',
      dispatchId: customerLimitRcpt.dispatchId,
      round: customerLimitRcpt.round,
      coordinatorSessionId: coordId,
      action: 'rework',
      reason: '客户决定再给一次重做',
    })
    expect(customerManualRework.ok).toBe(true)
    if (customerManualRework.ok) {
      const rwWorker = customerManualRework.data.run.workers.find((w) => w.taskId === 'rw-task')
      expect(rwWorker?.status).toBe('reworking')
      expect(rwWorker?.reworkCount).toBe(3)
    }
  })

  it('R2-2: refuses reusing runId while stopping-unconfirmed workers exist and aligns single-task vs run allWorkersConfirmedStopped', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle

    const plan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'u-a',
          title: '停清未确认 A',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '改 lock.ts',
          requirements: '持锁',
          writeScope: { mode: 'targeted', targetFiles: ['src/lock.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'u-b',
          title: '待单停任务 B',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '改 other.ts',
          requirements: '单停',
          writeScope: { mode: 'targeted', targetFiles: ['src/other.ts'], onlyListedFiles: false },
        },
      ],
    })
    if (!plan.ok) return
    const confirmed = await backend.orchestration.confirmTaskPlan({
      runId: plan.data.runId,
      planId: plan.data.planId,
      receiptId: plan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!confirmed.ok) return
    const runId = confirmed.data.runId

    // 1. A 进入 stopping-unconfirmed 且仍持锁 -> 单停 B 时外层和内嵌 run 的 allWorkersConfirmedStopped 必须一致为 false
    backend.mockOrchestration.simulateWorkerStoppingUnconfirmed(runId, 'u-a')
    const stopB = await backend.orchestration.stopRunOrWorker({ runId, taskId: 'u-b' })
    expect(stopB.ok).toBe(true)
    if (stopB.ok) {
      expect(stopB.data.unconfirmedTaskIds).toEqual(['u-a'])
      expect(stopB.data.allWorkersConfirmedStopped).toBe(false)
      expect(stopB.data.run.allWorkersConfirmedStopped).toBe(false)
    }

    // 2. 整单停返回未停清后，不得复用同一个 runId 提交清单覆盖旧 A 和写锁
    const stopAll = await backend.orchestration.stopRunOrWorker({ runId, includeActiveWorkers: true })
    expect(stopAll.ok && stopAll.data.allWorkersConfirmedStopped).toBe(false)

    const overwriteTry = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      runId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'u-a',
          title: '企图覆盖未停清 A',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '覆盖 lock.ts',
          requirements: '必须拒收',
          writeScope: { mode: 'targeted', targetFiles: ['src/lock.ts'], onlyListedFiles: false },
        },
      ],
    })
    expect(!overwriteTry.ok && overwriteTry.error.code).toBe('INVALID_INPUT')
    const intactDetail = await backend.orchestration.getRunDetail({ runId })
    expect(intactDetail.ok).toBe(true)
    if (intactDetail.ok) {
      const aWorker = intactDetail.data.workers.find((w) => w.taskId === 'u-a')
      expect(aWorker?.status).toBe('stopping-unconfirmed')
      expect(aWorker?.writeLockHeld).toBe(true)
    }
  })

  it('R2-3: rotates dispatchId after confirmFreshReopen, reports startedNewSession=false when lock-queued, and rechecks preflight on rework', async () => {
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
          taskId: 'ro-1',
          title: '可重开与返工预检任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '写 ro1.ts',
          requirements: '轮换单次派单号',
          writeScope: { mode: 'targeted', targetFiles: ['src/ro1.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'ro-2',
          title: '排队等共享文件任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '写 shared.ts',
          requirements: '撞锁进 queued',
          writeScope: { mode: 'targeted', targetFiles: ['src/shared.ts'], onlyListedFiles: false },
          dependsOnTaskIds: ['ro-1'],
        },
        {
          taskId: 'holder',
          title: '同项目抢占 shared.ts',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '先持 shared.ts 锁',
          requirements: '测试重开遇锁',
          writeScope: { mode: 'targeted', targetFiles: ['src/shared.ts'], onlyListedFiles: false },
          dependsOnTaskIds: ['ro-1'],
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
    const firstDispatchId = run.data.workers.find((w) => w.taskId === 'ro-1')!.dispatchId

    // 1. 第一次 pendingReopenConfirm 确认后 dispatchId 必须轮换，第二次不能重放旧 dispatchId
    backend.mockOrchestration.simulatePendingFreshReopen(runId, 'ro-1', 'started-fresh')
    const reopen1 = await backend.orchestration.confirmFreshReopen({
      runId,
      taskId: 'ro-1',
      dispatchId: firstDispatchId,
      confirmed: true,
    })
    expect(reopen1.ok).toBe(true)
    if (!reopen1.ok) return
    expect(reopen1.data.startedNewSession).toBe(true)
    expect(reopen1.data.dispatchId).not.toBe(firstDispatchId)

    backend.mockOrchestration.simulatePendingFreshReopen(runId, 'ro-1', 'started-fresh')
    const replayFirstReopen = await backend.orchestration.confirmFreshReopen({
      runId,
      taskId: 'ro-1',
      dispatchId: firstDispatchId,
      confirmed: true,
    })
    expect(!replayFirstReopen.ok && replayFirstReopen.error.code).toBe('RECEIPT_INVALID_OR_EXPIRED')

    const reopen2 = await backend.orchestration.confirmFreshReopen({
      runId,
      taskId: 'ro-1',
      dispatchId: reopen1.data.dispatchId,
      confirmed: true,
    })
    expect(reopen2.ok && reopen2.data.startedNewSession).toBe(true)

    // 2. 交回后若撤销询问实证或改为未安装，rework 必须被拦且保持回执状态可控
    const rep = backend.mockOrchestration.simulateWorkerSubmitResult(runId, 'ro-1', 'ro-1 待退回')!
    backend.mockOrchestration.setProviderAskVerified('claude', false)
    const reworkUnverified = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: rep.receiptId,
      runId,
      taskId: 'ro-1',
      dispatchId: rep.dispatchId,
      round: rep.round,
      coordinatorSessionId: coordId,
      action: 'rework',
      reason: '实证撤销后尝试返工',
    })
    expect(!reworkUnverified.ok && reworkUnverified.error.code).toBe('PERMISSION_CEILING_UNVERIFIED')
    backend.mockOrchestration.setProviderAskVerified('claude', true)

    backend.mockOrchestration.setProviderInstallStatus('claude', 'not-installed')
    const reworkUninstalled = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: rep.receiptId,
      runId,
      taskId: 'ro-1',
      dispatchId: rep.dispatchId,
      round: rep.round,
      coordinatorSessionId: coordId,
      action: 'rework',
      reason: '未安装后尝试返工',
    })
    expect(!reworkUninstalled.ok && reworkUninstalled.error.code).toBe('TOOL_NOT_INSTALLED')
    backend.mockOrchestration.setProviderInstallStatus('claude', 'installed')

    // 3. 验收 ro-1 释放前置，ro-2 与 holder 都写了 shared.ts 所以按顺序只放 ro-2；让 holder 停留在 queued（或让另一个 run 持 shared.ts 锁），再重开 ro-2 时遇锁进 queued 且 startedNewSession=false
    const approveRo1 = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: rep.receiptId,
      runId,
      taskId: 'ro-1',
      dispatchId: rep.dispatchId,
      round: rep.round,
      coordinatorSessionId: coordId,
      action: 'approve',
    })
    expect(approveRo1.ok).toBe(true)

    // 另一个独立 run 占用 src/ro-lock.ts，本单若重开带冲突锁的任务不得报 startedNewSession=true
    const pConflictPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'c-1',
          title: '先占文件',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '占 conflict-ro.ts',
          requirements: '持锁',
          writeScope: { mode: 'targeted', targetFiles: ['src/conflict-ro.ts'], onlyListedFiles: false },
        },
        {
          taskId: 'c-2',
          title: '同单另一任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '占 c2.ts',
          requirements: '可重开撞锁',
          writeScope: { mode: 'targeted', targetFiles: ['src/conflict-ro.ts'], onlyListedFiles: false },
          dependsOnTaskIds: ['c-1'],
        },
      ],
    })
    if (!pConflictPlan.ok) return
    const pConflictRun = await backend.orchestration.confirmTaskPlan({
      runId: pConflictPlan.data.runId,
      planId: pConflictPlan.data.planId,
      receiptId: pConflictPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!pConflictRun.ok) return
    // 另一单占住 c2-target.ts；本单 c-1 保持 running 并另外改了 c2-target.ts 产生碰撞
    backend.mockOrchestration.simulateFileChange(pConflictRun.data.runId, {
      taskId: 'c-1',
      relativeFile: 'src/c2-target.ts',
      attribution: 'task-record',
    })
    const lockRunPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 't-ro-lock',
          title: '遇锁重开任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '写 c2-target.ts',
          requirements: '重开遇锁必须 queued 且 startedNewSession=false',
          writeScope: { mode: 'targeted', targetFiles: ['src/c2-target.ts'], onlyListedFiles: false },
        },
      ],
    })
    if (!lockRunPlan.ok) return
    // 先把 c-1 设成非冲突文件测试重开前无锁创建并跑起，再撞锁重开
    const pTarget = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'ro-victim',
          title: '即将撞锁重开任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '写 clean-first.ts',
          requirements: '重开时被另一持锁任务挡住',
          writeScope: { mode: 'targeted', targetFiles: ['src/clean-first.ts'], onlyListedFiles: false },
        },
      ],
    })
    if (!pTarget.ok) return
    const rTarget = await backend.orchestration.confirmTaskPlan({
      runId: pTarget.data.runId,
      planId: pTarget.data.planId,
      receiptId: pTarget.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!rTarget.ok) return
    const victimDsp = rTarget.data.workers[0]!.dispatchId
    backend.mockOrchestration.simulatePendingFreshReopen(rTarget.data.runId, 'ro-victim', 'started-fresh')
    // 等待期间，c-1 写进了 clean-first.ts 抢占写锁
    backend.mockOrchestration.simulateFileChange(pConflictRun.data.runId, {
      taskId: 'c-1',
      relativeFile: 'src/clean-first.ts',
      attribution: 'task-record',
    })
    const blockedReopen = await backend.orchestration.confirmFreshReopen({
      runId: rTarget.data.runId,
      taskId: 'ro-victim',
      dispatchId: victimDsp,
      confirmed: true,
    })
    expect(blockedReopen.ok).toBe(true)
    if (blockedReopen.ok) {
      expect(blockedReopen.data.startedNewSession).toBe(false)
      expect(blockedReopen.data.run.workers[0]?.status).toBe('queued')
      expect(blockedReopen.data.run.workers[0]?.writeLockHeld).toBe(false)
    }
  })

  it('R2-4: derives provider/channel/billingSource/ceiling strictly from named targetSessionHandle and enforces credentials and balance', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const claudeTermHandle = gitProj.sessions[2]!.dispatchTargetHandle
    const dshHandle = gitProj.sessions[3]!.dispatchTargetHandle

    // 1. 点名 DeepSeek 会话但入参写 codex，同时 dsh 未安装、无自备凭据 -> 必须按真实 DeepSeek 会话拦截
    backend.mockOrchestration.setProviderInstallStatus('dsh', 'not-installed')
    const mismatchDsh = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'm-1',
          title: '假冒 Codex 指向 DeepSeek',
          ownerRole: 'worker',
          providerId: 'codex',
          billingSourceKind: 'xingmang-account',
          goal: '改写 dsh.ts',
          requirements: '不能靠改名绕过',
          writeScope: { mode: 'targeted', targetFiles: ['src/dsh.ts'], onlyListedFiles: false },
          targetSessionHandle: dshHandle,
        },
      ],
    })
    expect(mismatchDsh.ok).toBe(true)
    if (!mismatchDsh.ok) return
    expect(mismatchDsh.data.items[0]?.providerId).toBe('dsh')
    expect(mismatchDsh.data.items[0]?.billingSource.kind).toBe('customer-own-deepseek')
    expect(mismatchDsh.data.items[0]?.installPrecheck.installStatus).toBe('not-installed')
    expect(mismatchDsh.data.items[0]?.askPermissionBlockedReason).toBeTruthy()

    const blockedNotInstalled = await backend.orchestration.confirmTaskPlan({
      runId: mismatchDsh.data.runId,
      planId: mismatchDsh.data.planId,
      receiptId: mismatchDsh.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(!blockedNotInstalled.ok && blockedNotInstalled.error.code).toBe('TOOL_NOT_INSTALLED')

    // 就算装好 dsh、仍然没有自备 DeepSeek 凭据与询问实证 -> 依然依次拦截
    backend.mockOrchestration.setProviderInstallStatus('dsh', 'installed')
    const blockedNoOwnKey = await backend.orchestration.confirmTaskPlan({
      runId: mismatchDsh.data.runId,
      planId: mismatchDsh.data.planId,
      receiptId: mismatchDsh.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(!blockedNoOwnKey.ok && blockedNoOwnKey.error.code).toBe('PREFLIGHT_CONTEXT_CHANGED')

    backend.setOwnDeepSeekCredentialConfigured(true)
    const blockedAskUnverified = await backend.orchestration.confirmTaskPlan({
      runId: mismatchDsh.data.runId,
      planId: mismatchDsh.data.planId,
      receiptId: mismatchDsh.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(!blockedAskUnverified.ok && blockedAskUnverified.error.code).toBe('PERMISSION_CEILING_UNVERIFIED')

    // 2. 在调整中改指官方 Claude 终端 -> 必须如实切到 claude + embedded-terminal + official-account
    const confirmedTerm = await backend.orchestration.confirmTaskPlan({
      runId: mismatchDsh.data.runId,
      planId: mismatchDsh.data.planId,
      receiptId: mismatchDsh.data.pendingReceipt.receiptId,
      confirmed: true,
      adjustments: [{ taskId: 'm-1', targetSessionHandle: claudeTermHandle }],
    })
    expect(confirmedTerm.ok).toBe(true)
    if (confirmedTerm.ok) {
      const w = confirmedTerm.data.workers[0]!
      expect(w.providerId).toBe('claude')
      expect(w.channel).toBe('embedded-terminal')
      expect(w.billingSource.kind).toBe('official-account')
      expect(w.status).toBe('running')
    }
  })

  it('R2-5: normalizes dot segments for write locks, tracks extraUnlistedFiles in real locks, and wakes queued runs across the same project', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const coordId = gitProj.sessions[0]!.sessionId

    // 1. src/index 与 src/./index 必须识别为重叠并强制排队
    const dotPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'd1',
          title: '写 src/index',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '改 index',
          requirements: '互斥',
          writeScope: { mode: 'targeted', targetFiles: ['src/index'], onlyListedFiles: false },
        },
        {
          taskId: 'd2',
          title: '写 src/./index',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '改 index',
          requirements: '必须串行等待 d1',
          writeScope: { mode: 'targeted', targetFiles: ['src/./index'], onlyListedFiles: false },
        },
      ],
    })
    if (!dotPlan.ok) return
    expect(dotPlan.data.items[1]?.forcedSerialReasons).toContain('file-overlap')
    const dotRun = await backend.orchestration.confirmTaskPlan({
      runId: dotPlan.data.runId,
      planId: dotPlan.data.planId,
      receiptId: dotPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!dotRun.ok) return
    expect(dotRun.data.workers.find((w) => w.taskId === 'd1')?.status).toBe('running')
    expect(dotRun.data.workers.find((w) => w.taskId === 'd2')?.status).toBe('queued')

    // 2. 第二单等同一个 src/index，验收 d1 -> 同单 d2 启动；再验收 d2 -> 自动唤醒第二单的 run2Worker
    const crossRunPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'r2-waiter',
          title: '跨单等待 src/index',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '等第一单全部让出',
          requirements: '第一单完后自动唤醒',
          writeScope: { mode: 'targeted', targetFiles: ['src/index'], onlyListedFiles: false },
        },
      ],
    })
    if (!crossRunPlan.ok) return
    const crossRun = await backend.orchestration.confirmTaskPlan({
      runId: crossRunPlan.data.runId,
      planId: crossRunPlan.data.planId,
      receiptId: crossRunPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(crossRun.ok && crossRun.data.workers[0]?.status).toBe('queued')

    // d1 运行期间额外修改了 src/c.ts；另一任务 C 前置 p0 完成后不得和仍在跑的 d1 并行
    const extraPlan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'p0',
          title: '前置任务',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '准备',
          requirements: '完成放行 c-task',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
        {
          taskId: 'c-task',
          title: '改 src/c.ts',
          ownerRole: 'worker',
          providerId: 'codex',
          goal: '写 c.ts',
          requirements: '受额外锁保护',
          writeScope: { mode: 'targeted', targetFiles: ['src/c.ts'], onlyListedFiles: false },
          dependsOnTaskIds: ['p0'],
        },
      ],
    })
    if (!extraPlan.ok) return
    const extraRun = await backend.orchestration.confirmTaskPlan({
      runId: extraPlan.data.runId,
      planId: extraPlan.data.planId,
      receiptId: extraPlan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!extraRun.ok) return

    backend.mockOrchestration.simulateFileChange(dotRun.data.runId, {
      taskId: 'd1',
      relativeFile: 'src/c.ts',
      attribution: 'task-record',
    })
    const p0Rep = backend.mockOrchestration.simulateWorkerSubmitResult(extraRun.data.runId, 'p0', 'p0 完成')!
    const p0Approved = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: p0Rep.receiptId,
      runId: extraRun.data.runId,
      taskId: 'p0',
      dispatchId: p0Rep.dispatchId,
      round: p0Rep.round,
      coordinatorSessionId: coordId,
      action: 'approve',
    })
    expect(p0Approved.ok && p0Approved.data.run.workers.find((w) => w.taskId === 'c-task')?.status).toBe('queued')

    // 结束 d1 释放 src/index 和 src/c.ts -> 跨单 c-task 立即自动唤醒进入 running，同时本单 d2 拿走 src/index
    const d1Rep = backend.mockOrchestration.simulateWorkerSubmitResult(dotRun.data.runId, 'd1', 'd1 完成')!
    const approveD1 = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: d1Rep.receiptId,
      runId: dotRun.data.runId,
      taskId: 'd1',
      dispatchId: d1Rep.dispatchId,
      round: d1Rep.round,
      coordinatorSessionId: coordId,
      action: 'approve',
      extraFilesReason: '连带修改 c.ts 已核实',
    })
    expect(approveD1.ok).toBe(true)
    const afterD1C = await backend.orchestration.getRunDetail({ runId: extraRun.data.runId })
    expect(afterD1C.ok && afterD1C.data.workers.find((w) => w.taskId === 'c-task')?.status).toBe('running')

    // 结束 d2 释放 src/index -> 第二单的 r2-waiter 立即自动唤醒进入 running
    const d2Rep = backend.mockOrchestration.simulateWorkerSubmitResult(dotRun.data.runId, 'd2', 'd2 完成')!
    const approveD2 = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: d2Rep.receiptId,
      runId: dotRun.data.runId,
      taskId: 'd2',
      dispatchId: d2Rep.dispatchId,
      round: d2Rep.round,
      coordinatorSessionId: coordId,
      action: 'approve',
    })
    expect(approveD2.ok).toBe(true)
    const wokeRun2 = await backend.orchestration.getRunDetail({ runId: crossRunPlan.data.runId })
    expect(wokeRun2.ok && wokeRun2.data.workers[0]?.status).toBe('running')
  })

  it('R2-6: rejects duplicate or stale candidateId replay on switchProviderContinue, selects real official terminal channel, and keeps replied monotonic', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const codexHandle = gitProj.sessions[1]!.dispatchTargetHandle

    // 1. 初始 Claude 原生对话凭一次性 candidateId 切到 Codex 后，重放同一 candidateId 必须拒收 CANDIDATE_INVALID_OR_EXPIRED
    const opts1 = await backend.orchestration.getContinueOptions({ sessionHandle: coordHandle })
    expect(opts1.ok).toBe(true)
    const codexCand = opts1.ok
      ? opts1.data.switchCandidates.find(
          (c) => c.providerId === 'codex' && c.billingSource.kind === 'xingmang-account',
        )
      : undefined
    expect(codexCand).toBeDefined()

    const sw1 = await backend.orchestration.switchProviderContinue({
      sessionHandle: coordHandle,
      candidateId: codexCand!.candidateId,
      requestedPermissionMode: 'ask',
    })
    expect(sw1.ok && sw1.data.billingSegment.segmentIndex).toBe(2)

    const replaySw1 = await backend.orchestration.switchProviderContinue({
      sessionHandle: coordHandle,
      candidateId: codexCand!.candidateId,
      requestedPermissionMode: 'ask',
    })
    expect(!replaySw1.ok && replaySw1.error.code).toBe('CANDIDATE_INVALID_OR_EXPIRED')

    // 2. 余额不足推荐官方 Claude 终端，选择它切换后通道必须为 embedded-terminal + new-session-with-summary
    backend.setScenario('zero-balance')
    backend.mockOrchestration.setSessionInterruptionState(codexHandle, {
      category: 'insufficient-balance',
      detailSummary: '402 empty',
    })
    const lowGuidance = await backend.orchestration.getContinueOptions({ sessionHandle: codexHandle })
    expect(lowGuidance.ok).toBe(true)
    const claudeOfficialCand = lowGuidance.ok
      ? lowGuidance.data.switchCandidates.find(
          (c) => c.providerId === 'claude' && c.billingSource.kind === 'official-account',
        )
      : undefined
    expect(claudeOfficialCand?.channel).toBe('embedded-terminal')

    const switchOfficial = await backend.orchestration.switchProviderContinue({
      sessionHandle: codexHandle,
      candidateId: claudeOfficialCand!.candidateId,
      requestedPermissionMode: 'ask',
    })
    expect(switchOfficial.ok).toBe(true)
    if (switchOfficial.ok) {
      expect(switchOfficial.data.channel).toBe('embedded-terminal')
      expect(switchOfficial.data.continuationMode).toBe('new-session-with-summary')
    }

    // 4. 传话已确认 replied 后，迟到的 pointer-only 不得退回 queued 或清除回复正文
    backend.setScenario('ready')
    const msg = await backend.orchestration.sendMessageToSession({
      projectId: gitProj.projectId,
      recipientHandle: coordHandle,
      text: '确认终态单调',
    })
    if (!msg.ok) return
    const doneMsg = backend.mockOrchestration.updateMessageDeliveryState(
      msg.data.messageId,
      msg.data.recipientHandle,
      {
        state: 'replied',
        holdReason: null,
        deliveredWholeConfirmed: true,
        replyText: '已完成处理',
      },
    )
    expect(doneMsg?.state).toBe('replied')

    const latePointer = backend.mockOrchestration.updateMessageDeliveryState(
      msg.data.messageId,
      msg.data.recipientHandle,
      {
        state: 'delivered',
        holdReason: 'pointer-only',
        deliveredWholeConfirmed: false,
      },
    )
    expect(latePointer?.state).toBe('replied')
    expect(latePointer?.replyText).toBe('已完成处理')
  })

  it('R2-7: serializes concurrent notifyViewVisibility / acknowledgeAlert and rejects returning stale data after synchronous switch in broadcast callback', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })

    // 1. 同账号并发：显示 chat、隐藏 chat、显示 canvas -> 最终必须画布可见且 activeAppId=canvas，开充值时 canvasYieldedForOverlay=true
    const [rChatOn, rChatOff, rCanvasOn] = await Promise.all([
      backend.appCenter.notifyViewVisibility({ appId: 'chat', visible: true }),
      backend.appCenter.notifyViewVisibility({ appId: 'chat', visible: false }),
      backend.appCenter.notifyViewVisibility({ appId: 'canvas', visible: true }),
    ])
    expect(rChatOn.ok && rChatOff.ok && rCanvasOn.ok).toBe(true)
    const ovCanvas = await backend.appCenter.getOverviewSnapshot()
    expect(ovCanvas.ok && ovCanvas.data.activeAppId).toBe('canvas')
    const overlayBilling = await backend.appCenter.setOverlayState({ overlay: 'billing' })
    expect(overlayBilling.ok && overlayBilling.data.canvasYieldedForOverlay).toBe(true)

    // 2. 并发确认两条邮件提醒，两条均须已读，不得因后一条读到旧快照而覆盖先一条
    backend.mockAppCenter.pushBackgroundAlert({
      alertId: 'mail-1',
      appId: 'mail',
      severity: 'info',
      customerMessage: '提醒 1',
      createdAt: '2026-12-24T11:00:00.000Z',
    })
    backend.mockAppCenter.pushBackgroundAlert({
      alertId: 'mail-2',
      appId: 'mail',
      severity: 'info',
      customerMessage: '提醒 2',
      createdAt: '2026-12-24T11:01:00.000Z',
    })
    const mailEvents: AppCenterDomainEvent[] = []
    backend.appCenter.subscribe((ev) => mailEvents.push(ev))
    const [ack1, ack2] = await Promise.all([
      backend.appCenter.acknowledgeAlert({ appId: 'mail', alertId: 'mail-1' }),
      backend.appCenter.acknowledgeAlert({ appId: 'mail', alertId: 'mail-2' }),
    ])
    expect(ack1.ok && ack2.ok).toBe(true)
    if (ack2.ok) {
      expect(ack2.data.recentAlerts.every((a) => a.acknowledged)).toBe(true)
    }
    const lastResumeEvent = [...mailEvents].reverse().find((e) => e.type === 'app-resume-updated')
    if (lastResumeEvent && lastResumeEvent.type === 'app-resume-updated') {
      expect(lastResumeEvent.snapshot.recentAlerts.every((a) => a.acknowledged)).toBe(true)
    }

    // 3. 在 view-visibility-changed 回调中同步切站，原调用不得返回旧站 revision=1 的成功结果
    let switchedInCallback = false
    backend.appCenter.subscribe((ev) => {
      if (ev.type === 'view-visibility-changed' && ev.appId === 'tools' && !switchedInCallback) {
        switchedInCallback = true
        backend.switchAccount({ siteId: 'api', userId: 10001, sessionRevision: 2 })
      }
    })
    const visWithSyncSwitch = await backend.appCenter.notifyViewVisibility({ appId: 'tools', visible: true })
    expect(!visWithSyncSwitch.ok && visWithSyncSwitch.error.code).toBe('ACCOUNT_SWITCHED')
  })

  it('2640-1 & 2640-2: exposes pendingPlan on getRunDetail and binds UI handleSubtaskDecision strictly to customer identity', async () => {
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
          taskId: 'p1',
          title: '客户可见清单与批准项',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '完成 2640-1/2640-2 校验',
          requirements: '界面可读取并确认',
          writeScope: { mode: 'targeted', targetFiles: ['src/p1.ts'], onlyListedFiles: false },
        },
      ],
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return

    const beforeConfirm = await backend.orchestration.getRunDetail({ runId: plan.data.runId })
    expect(beforeConfirm.ok).toBe(true)
    if (beforeConfirm.ok) {
      expect(beforeConfirm.data.pendingPlan).not.toBeNull()
      expect(beforeConfirm.data.pendingPlan?.planId).toBe(plan.data.planId)
      expect(beforeConfirm.data.pendingPlan?.pendingReceipt.receiptId).toBe(plan.data.pendingReceipt.receiptId)
    }

    const confirmed = await backend.orchestration.confirmTaskPlan({
      runId: plan.data.runId,
      planId: plan.data.planId,
      receiptId: plan.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    expect(confirmed.ok && confirmed.data.pendingPlan).toBeNull()

    const permRcpt = backend.mockOrchestration.simulateWorkerAskQuestion(
      plan.data.runId,
      'p1',
      '请求客户批准权限',
      'permission-approval',
    )!
    const coordForbidden = await backend.mockOrchestration.simulateCoordinatorDecision({
      receiptId: permRcpt.receiptId,
      runId: plan.data.runId,
      taskId: 'p1',
      dispatchId: permRcpt.dispatchId,
      round: permRcpt.round,
      coordinatorSessionId: coordId,
      questionId: permRcpt.questionId,
      action: 'grant-permission',
    })
    expect(!coordForbidden.ok && coordForbidden.error.code).toBe('COORDINATOR_APPROVAL_FORBIDDEN')

    const customerGrant = await backend.orchestration.handleSubtaskDecision({
      receiptId: permRcpt.receiptId,
      runId: plan.data.runId,
      taskId: 'p1',
      dispatchId: permRcpt.dispatchId,
      round: permRcpt.round,
      coordinatorSessionId: coordId,
      questionId: permRcpt.questionId,
      action: 'grant-permission',
    })
    expect(customerGrant.ok).toBe(true)
    if (customerGrant.ok) {
      expect(customerGrant.data.decidedByLabel).toBe('客户')
      expect(customerGrant.data.run.workers[0]?.status).toBe('running')
    }
  })

  it('2640-3 & 2640-5: tracks multiple simultaneous worker.waits and reads/resolves two-version file conflicts including previous-version-lost', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle

    const plan = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'w-multi',
          title: '多重等待与双版决断任务',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '只改 src/x.ts',
          requirements: '保留全部未决等待直到全解',
          writeScope: { mode: 'targeted', targetFiles: ['src/x.ts'], onlyListedFiles: true },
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

    // 先外部修改 src/x.ts（保留前版），再越界写 src/z.ts（strict-scope-violation）
    const extRec = backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 'w-multi',
      relativeFile: 'src/x.ts',
      attribution: 'external-unknown',
      previousContent: 'export const x = 1',
      incomingContent: 'export const x = 2',
    })!
    const strictRec = backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 'w-multi',
      relativeFile: 'src/z.ts',
      attribution: 'task-record',
      previousVersionLost: true,
      incomingContent: 'export const z = 9',
    })!

    const detailTwoWaits = await backend.orchestration.getRunDetail({ runId })
    expect(detailTwoWaits.ok).toBe(true)
    if (detailTwoWaits.ok) {
      const waits = detailTwoWaits.data.workers[0]!.waits
      expect(waits.map((w) => w.kind).sort()).toEqual(['external-edit', 'strict-scope-violation'])
    }

    // 检查双版接口：前版保留 vs 前版丢失
    const preservedVersions = await backend.orchestration.getFileConflictVersions({ runId, fileId: extRec.fileId })
    expect(preservedVersions.ok).toBe(true)
    if (preservedVersions.ok) {
      expect(preservedVersions.data.previousVersion.available).toBe(true)
      expect(preservedVersions.data.previousVersion.content).toBe('export const x = 1')
      expect(preservedVersions.data.incomingVersion.content).toBe('export const x = 2')
    }

    const lostVersions = await backend.orchestration.getFileConflictVersions({ runId, fileId: strictRec.fileId })
    expect(lostVersions.ok).toBe(true)
    if (lostVersions.ok) {
      expect(lostVersions.data.previousVersion.available).toBe(false)
      expect(lostVersions.data.previousVersion.unavailableNotice).toBe(ORCHESTRATION_PREVIOUS_VERSION_LOST_NOTICE)
    }

    // 前版没留住时选留原来必须拒绝，改选使用新改版本才解除这一项等待
    const keepLost = await backend.orchestration.resolveFileConflict({
      runId,
      fileId: strictRec.fileId,
      choice: 'keep-previous',
    })
    expect(!keepLost.ok && keepLost.error.code).toBe('INVALID_INPUT')

    // 仅重读 x 解除 external-edit 后，strict-scope-violation 仍留在 waits 且任务必须保持 awaiting-customer
    backend.mockOrchestration.simulateFileChange(runId, {
      taskId: 'w-multi',
      relativeFile: 'src/x.ts',
      attribution: 'external-unknown',
      customerReReadAfterExternalEdit: true,
    })
    const afterOneCleared = await backend.orchestration.getRunDetail({ runId })
    expect(afterOneCleared.ok).toBe(true)
    if (afterOneCleared.ok) {
      expect(afterOneCleared.data.workers[0]?.status).toBe('awaiting-customer')
      expect(afterOneCleared.data.workers[0]?.waits.map((w) => w.kind)).toEqual(['strict-scope-violation'])
    }

    // 处理掉最后一个 waits 后，全部等待解除，任务恢复 running
    const resolvedStrict = await backend.orchestration.resolveFileConflict({
      runId,
      fileId: strictRec.fileId,
      choice: 'use-incoming',
    })
    expect(resolvedStrict.ok).toBe(true)
    if (resolvedStrict.ok) {
      expect(resolvedStrict.data.applied).toBe(true)
      expect(resolvedStrict.data.run.workers[0]?.waits).toHaveLength(0)
      expect(resolvedStrict.data.run.workers[0]?.status).toBe('running')
    }
  })

  it('2640-4 & 2640-6 & 2640-8: issues one-time candidateId from host facts, collapses projects & paginates finished runs, and rotates dispatchId on rework/reopen', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const projRes = await backend.orchestration.listProjects()
    if (!projRes.ok) return
    const gitProj = projRes.data.find((p) => p.kind === 'git')!
    const coordHandle = gitProj.sessions[0]!.dispatchTargetHandle
    const claudeTermHandle = gitProj.sessions[2]!.dispatchTargetHandle

    // 2640-4: 未中断时 interruptionKind === null；多次调用使旧批次 candidateId 失效；官方终端选星芒原生聊天落入 native-chat
    const cleanOpts = await backend.orchestration.getContinueOptions({ sessionHandle: coordHandle })
    expect(cleanOpts.ok && cleanOpts.data.interruptionKind).toBeNull()
    expect(cleanOpts.ok && cleanOpts.data.switchCandidates.length).toBeGreaterThan(0)
    const staleCandId = cleanOpts.ok ? cleanOpts.data.switchCandidates[0]!.candidateId : ''

    const refreshOpts = await backend.orchestration.getContinueOptions({ sessionHandle: coordHandle })
    expect(refreshOpts.ok).toBe(true)
    const replayOldBatch = await backend.orchestration.switchProviderContinue({
      sessionHandle: coordHandle,
      candidateId: staleCandId,
      requestedPermissionMode: 'ask',
    })
    expect(!replayOldBatch.ok && replayOldBatch.error.code).toBe('CANDIDATE_INVALID_OR_EXPIRED')

    backend.mockOrchestration.setSessionInterruptionState(claudeTermHandle, {
      category: 'service-busy',
      hadHistoricalImages: true,
    })
    const termOpts = await backend.orchestration.getContinueOptions({ sessionHandle: claudeTermHandle })
    const codexNativeCand = termOpts.ok
      ? termOpts.data.switchCandidates.find(
          (c) => c.providerId === 'codex' && c.billingSource.kind === 'xingmang-account',
        )
      : undefined
    expect(codexNativeCand?.channel).toBe('native-chat')
    const switchedToNative = await backend.orchestration.switchProviderContinue({
      sessionHandle: claudeTermHandle,
      candidateId: codexNativeCand!.candidateId,
      requestedPermissionMode: 'ask',
    })
    expect(switchedToNative.ok).toBe(true)
    if (switchedToNative.ok) {
      expect(switchedToNative.data.channel).toBe('native-chat')
      expect(switchedToNative.data.continuationMode).toBe('new-session-with-summary')
    }

    // 2640-6: 项目折叠读写与历史任务分页列表（含已完成/已停止）
    const collapsed = await backend.orchestration.setProjectCollapsed({ projectId: gitProj.projectId, collapsed: true })
    expect(collapsed.ok && collapsed.data.collapsed).toBe(true)
    const visibleOnly = await backend.orchestration.listProjects({ includeCollapsed: false })
    expect(visibleOnly.ok && visibleOnly.data.some((p) => p.projectId === gitProj.projectId)).toBe(false)
    await backend.orchestration.setProjectCollapsed({ projectId: gitProj.projectId, collapsed: false })

    // 创建 1 个已停止任务 + 1 个已完成（并验证 2640-8 返工与重开换发新 dispatchId）+ 1 个待确认任务
    const pStop = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'stop-one',
          title: '取消待列历史单',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '记录历史',
          requirements: '取消后仍在 listRuns',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
      ],
    })
    if (!pStop.ok) return
    await backend.orchestration.confirmTaskPlan({
      runId: pStop.data.runId,
      planId: pStop.data.planId,
      receiptId: pStop.data.pendingReceipt.receiptId,
      confirmed: false,
    })

    const pCycle = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'c1',
          title: '每轮换新 dispatchId 测试',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '返工和重开都要换新号',
          requirements: '旧号交回必拒',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
      ],
    })
    if (!pCycle.ok) return
    const rCycle = await backend.orchestration.confirmTaskPlan({
      runId: pCycle.data.runId,
      planId: pCycle.data.planId,
      receiptId: pCycle.data.pendingReceipt.receiptId,
      confirmed: true,
    })
    if (!rCycle.ok) return
    const d1 = rCycle.data.workers[0]!.dispatchId

    const rep1 = backend.mockOrchestration.simulateWorkerSubmitResult(rCycle.data.runId, 'c1', '第 1 轮交回', {
      dispatchId: d1,
    })!
    expect(rep1.dispatchId).toBe(d1)
    const rw = await backend.orchestration.handleSubtaskDecision({
      receiptId: rep1.receiptId,
      runId: rCycle.data.runId,
      taskId: 'c1',
      dispatchId: d1,
      round: 1,
      coordinatorSessionId: gitProj.sessions[0]!.sessionId,
      action: 'rework',
      reason: '换发第 2 轮派单号',
    })
    expect(rw.ok).toBe(true)
    const d2 = rw.ok ? rw.data.dispatchId : ''
    expect(d2).not.toBe('')
    expect(d2).not.toBe(d1)

    // 用旧 d1 交回第 2 轮结果必须被拒；用新 d2 交回并批准完成
    expect(
      backend.mockOrchestration.simulateWorkerSubmitResult(rCycle.data.runId, 'c1', '携带第 1 轮旧派单号', {
        dispatchId: d1,
      }),
    ).toBeNull()
    const rep2 = backend.mockOrchestration.simulateWorkerSubmitResult(rCycle.data.runId, 'c1', '携带新派单号交回', {
      dispatchId: d2,
    })!
    expect(rep2.dispatchId).toBe(d2)
    await backend.orchestration.handleSubtaskDecision({
      receiptId: rep2.receiptId,
      runId: rCycle.data.runId,
      taskId: 'c1',
      dispatchId: d2,
      round: 2,
      coordinatorSessionId: gitProj.sessions[0]!.sessionId,
      action: 'approve',
    })

    const pPending = await backend.orchestration.submitTaskPlan({
      projectId: gitProj.projectId,
      coordinatorSessionHandle: coordHandle,
      items: [
        {
          taskId: 'pend-one',
          title: '待确认翻页项',
          ownerRole: 'worker',
          providerId: 'claude',
          goal: '验证分页',
          requirements: '分页含全部状态',
          writeScope: { mode: 'readonly', targetFiles: [], onlyListedFiles: false },
        },
      ],
    })
    if (!pPending.ok) return

    const page1 = await backend.orchestration.listRuns({ projectId: gitProj.projectId, limit: 2 })
    expect(page1.ok).toBe(true)
    if (!page1.ok) return
    expect(page1.data.items).toHaveLength(2)
    expect(page1.data.hasMore).toBe(true)
    expect(page1.data.nextCursor).toBe('2')

    const page2 = await backend.orchestration.listRuns({
      projectId: gitProj.projectId,
      cursor: page1.data.nextCursor!,
      limit: 2,
    })
    expect(page2.ok).toBe(true)
    if (!page2.ok) return
    const allIds = [...page1.data.items, ...page2.data.items].map((r) => r.runId)
    expect(allIds).toContain(pStop.data.runId)
    expect(allIds).toContain(rCycle.data.runId)
    expect(allIds).toContain(pPending.data.runId)
  })

  it('2640-7: supports null activeAppId, remote app, 3-state availability, and custom setMyApps selection', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const events: AppCenterDomainEvent[] = []
    backend.appCenter.subscribe((ev) => events.push(ev))

    expect(APP_CENTER_APP_IDS).toContain('remote')
    const initialApps = await backend.appCenter.listApps()
    expect(initialApps.ok).toBe(true)
    if (initialApps.ok) {
      const remoteDesc = initialApps.data.find((d) => d.appId === 'remote')
      expect(remoteDesc?.availability.status).toBe('needs-setup')
      expect(remoteDesc?.inMyApps).toBe(false)
    }

    // 停留在非应用页面（隐藏最后一个可见应用）时 activeAppId 为 null
    const hideChat = await backend.appCenter.notifyViewVisibility({ appId: 'chat', visible: false })
    expect(hideChat.ok).toBe(true)
    const overviewNull = await backend.appCenter.getOverviewSnapshot()
    expect(overviewNull.ok && overviewNull.data.activeAppId).toBeNull()

    // 三态可用性 + 客户自定义我的应用
    backend.mockAppCenter.setAppAvailability('companion', {
      status: 'unsupported-platform',
      reason: '当前系统环境不支持运行 Bot',
    })
    const updatedApps = await backend.appCenter.setMyApps({ appIds: ['chat', 'remote', 'canvas'] })
    expect(updatedApps.ok).toBe(true)
    if (updatedApps.ok) {
      expect(updatedApps.data.find((d) => d.appId === 'remote')?.inMyApps).toBe(true)
      expect(updatedApps.data.find((d) => d.appId === 'workbench')?.inMyApps).toBe(false)
      expect(updatedApps.data.find((d) => d.appId === 'companion')?.availability.status).toBe('unsupported-platform')
    }
    expect(events.some((e) => e.type === 'my-apps-changed')).toBe(true)

    const invalidMyApp = await backend.appCenter.setMyApps({ appIds: ['non-existent-app' as 'chat'] })
    expect(!invalidMyApp.ok && invalidMyApp.error.code).toBe('APP_NOT_FOUND')
  })
})
