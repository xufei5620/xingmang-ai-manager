import { createHash } from 'node:crypto'

// `vitest --shard=i/n` sorts the test files by a hash of their path and cuts
// that list into n equal counts. Equal counts were never equal time on the
// Windows runners: a dozen electron/ suites that write real files under
// Defender take 13 to 170 seconds each, while the other ~630 files average
// under one. On main f4b0d2a the hash put four of the five slowest
// (external-client-service, config-files, system-service and
// claude-desktop-config, 573s between them) into the first of three shards,
// which ran 12.7 minutes against its 15 while the other two took 6.0 and 4.1;
// #1287's first shard then ran out the 15 with every test passing. Cutting the
// same list in four would not have helped: the hash keeps those files close
// together, so --shard=2/4 would have held 670s of them on its own.
//
// So the vitest config deals the files instead (MeasuredShardSequencer in
// vitest.config.ts). The suites measured below go out first, slowest first,
// each to the shard holding the least time so far; every other file follows
// at unmeasuredSeconds, in hash order, the same way. Each runner computes the
// same deal from the same file list, so the shards are still a partition
// whose union is exactly the unsharded run, as --shard's slices were.
//
// The seconds are how long each file holds its shard on windows-latest: the
// gap between its line in the shard's log and the line before it (the first
// file's gap starts at vitest's RUN line), so they add up to the Duration
// vitest prints at the end. The time vitest prints after a file's name leaves
// out loading the file: electron/system-service.in-place-update.test.ts prints
// 0.0s yet holds its shard 9 seconds, electron/new-api-client.test.ts 0.5s
// against 8. They only need to be roughly right. List any file that takes more
// than about five seconds; re-measure when one shard drifts minutes past its
// siblings. An entry whose file is gone fails scripts/ci-workflow-config.test.cjs
// rather than quietly weighing nothing.
//
// Re-measured on the evening of 2026-11-20, each entry the median of five main
// runs newer than the morning's table (44707089493, 44721036143, 44726568338,
// 44727305107 and 44736733273). In three of the four dealt from that table the
// second shard ran 12.2 to 12.6 minutes while the other three took 6.6 to
// 11.1: external-client-service, which it had at 194 seconds, held that shard
// 268 to 303. On #2000 the runner then slowed down for a few minutes in the
// middle of that file, its tests six to fifteen times their usual time, and
// the shard ran out its 15 minutes, the second time in two days (#1946, #2006).
// One file cannot be dealt to two shards, so its four describe blocks are now
// four files: external-client-service.test.ts and its .route-follow,
// .key-follow and .account-follow siblings, at 46, 87, 81 and 58 seconds
// below. Dealt from this table, the same medians come to 9.2 to 9.9 minutes a
// shard, and each of the five runs' own times to 8.3 to 11.6.
//
// What the table cannot even out is the runner. The suites that write the
// most files take half as long again on a slow windows-latest machine as on a
// fast one, every test of them alike: in the runs above the old
// external-client-service file took 168 and 196 seconds in two and 268 to 303
// in the other three, and config-files 150 to 251. A shard that draws a slow
// machine runs a minute or two past its siblings whatever the deal; re-measure
// for a shard that is long run after run, not for one long run. A file that
// holds its shard well past three minutes is worth splitting by describe, as
// external-client-service was, so that a slow stretch lands on part of it.
//
// config-files.test.ts was next. On 2026-11-22 #2117's first shard ran out its
// 15 minutes with every test passing, config-files 355 seconds of it (186 on
// the main run before), so the 359 tests that table had at 200 now sit in six
// files that keep the describe names and every full test name:
// config-files.test.ts and its .merge, .official-codex, .official-switch,
// .trust-hooks and .template siblings. Their weights below split the old 200
// by the per-test times of main 9ea10fa's vitest-1 (run 45028626109, the file
// at 191 seconds), counting each test vitest left off its slow list (under
// 300 ms) at the 79 ms those averaged; re-measure them once main has run
// them a few times.
//
// Re-measured on 2026-12-15 for a fifth shard. By then the suite took some 41
// runner-minutes, all four quarters ran past 12 minutes in one run or another,
// and #2506's second was killed at 15 with every test it reached passing. Main
// had no whole run that day (each push cancelled the one before it), so each
// entry is the median of the twelve newest pull request runs whose four shards
// all passed: 49567782910, 49569305049, 49569326328, 49569362117, 49569380143,
// 49570639163, 49574679945, 49580963502, 49582193930, 49587791296,
// 49591738364 and 49605576336, every file at 4.5 seconds or more. Dealt from
// this table, the same twelve runs come to 6.5 to 10.6 minutes a fifth.
//
// system-service.test.ts was the one file past three minutes in them (98 to
// 225 seconds, median 147), nearly all of it a single describe of 123 tests,
// createSystemService. Its tests now sit in three files that each keep that
// describe and every full test name: system-service.test.ts and its
// .route-follow and .model-catalog siblings. Their weights are the time the
// logs list for each file's tests in the median run (37, 35 and 56 seconds),
// about eight seconds each to load system-service.ts, and for
// system-service.test.ts the ten or so seconds of its 230-odd tests under
// 300 ms, which the logs leave off; re-measure them once they have run a few
// times.
//
// Re-measured on 2026-12-24 for a sixth shard. By then the suite had grown to
// 1,406 files (~44 median runner-minutes, up to 51 on slower runs), shards
// regularly ran 11 to 12.5 minutes (#2642's vitest-5 ran 12.45m), and #2637's
// vitest-4 was killed at 15 minutes after 124 files with every test it reached
// passing (canvas-v2/src/editor/output-image-app.test.ts took 183s and
// electron/system-service.test.ts 220s on that slow runner). Each entry below
// is the median of the twelve newest green main / main-PR runs from 2026-12-24
// whose five vitest shards all passed (51578086483, 51567468704, 51567377012,
// 51567370437, 51567368778, 51567279617, 51567264875, 51567258532, 51567163341,
// 51567158039, 51567093145 and 51480575783; newly merged
// electron/recovery-inbox.test.ts is measured from 51567158039), listing all 87
// files at 4.5 seconds or more (none exceeds 104s median or 156s max across
// those runs). Dealt to six shards from this table, each plans at 7.3 minutes
// and the same twelve runs replay to 5.3 to 9.5 minutes a sixth.
//
// Added to on 2026-12-27, not re-measured: the 1.0 suites on v1-orca had never
// been listed, and 0.6 seconds each put the two slowest of them,
// media-root-move and generation-desk, on the same runner. On #2725 that sixth
// held 728 seconds against 343 to 451 for the other five. The block at the end
// is every unlisted file at 4.5 seconds or more in that one run (52015913321);
// dealt with it, the run's own times come to 6.0 to 8.8 minutes a sixth. Take medians
// with the rest once a dozen green runs carry them.
//
// media-root-move.test.ts was one file of 161 seconds that nobody had listed.
// On 2026-12-26 a slow runner needed 436 for it and #2732's sixth shard ran out
// its 15 minutes with every test passing. It is four files now; their seconds
// are its tests' own times on the run before that one.
//
// Re-measured on 2026-12-28 for a seventh shard. The table was still mostly 2026-12-24's, and
// #2752's sixth shard ran out its 15 minutes with every test passing (13.4 and
// 15.6 minutes in the two rounds before it, the second 6 to 10). It held
// canvas-video, service-drafts and canvas-service, 190, 141 and 93 seconds that
// nobody had listed, while files listed at 90 to 100 had come down to 20 to 30.
// Each entry below is the median of those three rounds (52275914182,
// 52279969790 and 52283252144), every file at 4.5 seconds or more. Dealt to
// seven from this table, the same rounds replay to 7.8 to 10.2 minutes a
// seventh; to six they would still come to 9.4 to 11.7.
//
// Re-measured on 2026-12-29 for an eighth shard. The suite had grown to 1,945 files and some 71
// runner-minutes, and the seventh runner took 14.7 and 14.9 of its 15 minutes on #2757 and #2758
// before the next round ran it out with every test passing, while the other six took 6 to 13. It
// held canvas-service, listed at 93 seconds and now 251 to 263. Each entry below is the median of
// the three newest rounds (52411992658, 52441456154 and the 718b26611 round of #2758), every file
// at 4.5 seconds or more.
//
// Re-measured on 2026-12-30. canvas-service.test.ts was still one file: 557 seconds on #2764, 655
// and 669 on the two rounds of #2765, and on both of those the first runner ran out its 15 minutes
// with every test passing, while the other seven took 10 to 14. Each of its 155 tests does real disk
// work and costs some 4 seconds on a Windows runner against 0.3 on Linux. It is four files now that
// keep the describe names and every full test name: canvas-service.test.ts and its .history-backup,
// .damaged-record and .boards siblings; their weights split the median by their share of a local
// run. Every other entry is the median of those three rounds (the ac1032953 round of #2764, the
// a0761c692 and 0b2a5849e rounds of #2765), every file at 4.5 seconds or more. Dealt to eight from
// this table the same rounds replay to 8.2 to 11.7 minutes an eighth.
//
// Re-measured on 2026-12-31 for ten shards. The suite had grown to 2,051 files and some 90
// runner-minutes, and #2774's eighth runner ran out its 15 minutes with every test passing:
// generation-desk took 224 seconds there against the 144 it was listed at, and held-pictures 55
// that nobody had listed. Each entry below is the median of the three newest rounds (the last ones
// of #2769, #2773 and #2774), every file at 4.5 seconds or more. canvas-video, at 218 to 331, is
// the next file to split by describe.
export const measuredSeconds = {
  'electron/canvas-projects/canvas-video.test.ts': 313,
  'electron/generation-desk.test.ts': 222,
  'electron/native-chat/service-drafts.test.ts': 182,
  'electron/canvas-projects/canvas-service.boards.test.ts': 156,
  'electron/canvas-projects/canvas-service.test.ts': 131,
  'electron/canvas-projects/canvas-service.damaged-record.test.ts': 129,
  'electron/media-root-move.test.ts': 115,
  'electron/media-root-move.used-folders.test.ts': 102,
  'electron/media-root-move.returning.test.ts': 101,
  'electron/canvas-projects/canvas-service.history-backup.test.ts': 100,
  'electron/media-root-move.interrupted.test.ts': 95,
  'electron/orchestration/service.test.ts': 83,
  'electron/bots/custom-bots.test.ts': 58,
  'electron/group-chat/service.test.ts': 57,
  'electron/canvas-projects/canvas-held-pictures.test.ts': 52,
  'electron/media-root-move.find.test.ts': 52,
  'electron/recovery-inbox.test.ts': 51,
  'canvas-v2/src/video-tools/video-app-workflow.test.ts': 44,
  'electron/canvas-projects/canvas-return.test.ts': 44,
  'canvas-v2/src/image-tools/annotation-app.test.ts': 43,
  'electron/recovery-takeover.test.ts': 42,
  'electron/system-service-tool-route.test.ts': 40,
  'electron/account-source-switch-files.test.ts': 39,
  'electron/native-chat/service.test.ts': 39,
  'electron/recovery-account.test.ts': 39,
  'electron/bots/bots-service.test.ts': 38,
  'electron/codex-remote-service.test.ts': 38,
  'electron/external-client-service.route-follow.test.ts': 38,
  'electron/media-storage/media-storage-service.test.ts': 38,
  'electron/claude-desktop-config.test.ts': 36,
  'electron/bootstrap/ui-domains/automations.test.ts': 34,
  'electron/native-chat/service-quota-history.test.ts': 34,
  'electron/task-rollback/service.test.ts': 34,
  'electron/xingmang-ai-skill.test.ts': 34,
  'electron/system-service.test.ts': 33,
  'electron/agents/agents-service.test.ts': 31,
  'electron/canvas-projects/canvas-charge.test.ts': 31,
  'electron/media-root-tidy.test.ts': 31,
  'canvas-v2/src/editor/asset-placement-app.test.ts': 29,
  'electron/native-chat/claude/adapter.test.ts': 29,
  'canvas-v2/src/editor/output-image-app.test.ts': 28,
  'electron/native-chat/codex/adapter.test.ts': 28,
  'electron/tool-config-ownership.test.ts': 26,
  'electron/config-files.template.test.ts': 25,
  'electron/native-chat/service-fork.test.ts': 25,
  'electron/group-chat/replaced-folder.test.ts': 24,
  'electron/codexhost-host.test.ts': 23,
  'electron/config-files.merge.test.ts': 23,
  'electron/bootstrap/ui-domains/canvas.test.ts': 22,
  'electron/system-service.model-catalog.test.ts': 22,
  'src/renderer-v2/features/tools/Home.test.tsx': 22,
  'electron/bootstrap/chat-status.test.ts': 20,
  'electron/desktop-control/operation-bar.browser.test.ts': 20,
  'electron/native-chat/service-records.test.ts': 20,
  'src/renderer-v2/features/tools/account-bootstrap.test.ts': 20,
  'canvas-v2/src/editor/frame-selection-app.test.ts': 19,
  'electron/config-save-service.test.ts': 19,
  'electron/native-chat/service-runtime.test.ts': 19,
  'src/renderer-v2/pages-management.test.tsx': 19,
  'canvas-v2/src/image-tools/mask-asset-app.test.ts': 18,
  'electron/bootstrap/ui-services.test.ts': 18,
  'electron/external-client-service.key-follow.test.ts': 18,
  'electron/native-chat/service-drafts-flow.test.ts': 18,
  'src/renderer-v2/features/tools/model.test.ts': 18,
  'electron/native-chat/service-quit-answer.test.ts': 17,
  'electron/bootstrap/ui-domains/quit-with-chat.test.ts': 16,
  'electron/bootstrap/ui-domains/works.test.ts': 16,
  'electron/group-chat/adoption.test.ts': 16,
  'electron/harness-install.test.ts': 16,
  'electron/native-chat/internal/hosted-chats.test.ts': 16,
  'electron/remote-control/hosted-approvals.test.ts': 16,
  'electron/ipc.test.ts': 15,
  'electron/workbench-cli-access.test.ts': 15,
  'src/renderer-v2/features/chat/storage.test.ts': 15,
  'electron/bootstrap/chat-projects.test.ts': 14,
  'electron/canvas-projects/canvas-picture-sender.test.ts': 14,
  'electron/external-client-service.test.ts': 14,
  'electron/native-chat/service-files.test.ts': 14,
  'electron/bootstrap/problem-reports.test.ts': 13,
  'electron/bootstrap/ui-domains/mail.test.ts': 13,
  'electron/bootstrap/ui-domains/tool-install-pages.test.ts': 13,
  'electron/canvas-projects/canvas-library.test.ts': 13,
  'electron/canvas-projects/canvas-prompts.test.ts': 13,
  'electron/external-client-service.account-follow.test.ts': 13,
  'electron/vault-copy.test.ts': 13,
  'src/renderer-v2/features/video-studio/project.test.ts': 13,
  'electron/ai-asset-publication.test.ts': 12,
  'electron/diagnostics.test.ts': 12,
  'electron/remote-control/phone-desk.test.ts': 12,
  'electron/speech/energy-detector.test.ts': 12,
  'electron/system-service.route-follow.test.ts': 12,
  'canvas-v2/src/editor/run-result-collection-app.test.ts': 11,
  'electron/antigravity-desktop-windows.test.ts': 11,
  'electron/automations/service.test.ts': 11,
  'electron/backups.test.ts': 11,
  'electron/canvas-projects/canvas-files.test.ts': 11,
  'electron/code-workbench/git-changes.test.ts': 11,
  'electron/codex-sessions.test.ts': 11,
  'src/renderer-v2/features/chat/state.test.ts': 11,
  'canvas-v2/src/editor/group-selection-app.test.ts': 10,
  'electron/canvas-projects/canvas-board-store.test.ts': 10,
  'electron/history-vault.test.ts': 10,
  'electron/updater.test.ts': 10,
  'electron/ai-video-service.test.ts': 9,
  'electron/app-settings.test.ts': 9,
  'electron/bootstrap/quit-called-off.test.ts': 9,
  'electron/bootstrap/ui-domains/skills.test.ts': 9,
  'electron/config-files.test.ts': 9,
  'electron/native-chat/codex/loopback-gateway.test.ts': 9,
  'electron/native-chat/service-model-retry.test.ts': 9,
  'electron/new-api-client.test.ts': 9,
  'canvas-v2/src/editor/quick-node-placement-app.test.ts': 8,
  'canvas-v2/src/storyboard/storyboard-app-application.test.ts': 8,
  'electron/bots/tidy-history.test.ts': 8,
  'electron/canvas-project-store.test.ts': 8,
  'electron/config-files.official-codex.test.ts': 8,
  'electron/mail/mail-service.test.ts': 8,
  'electron/orchestration-skill-ownership.test.ts': 8,
  'src/renderer-v2/pages-maintenance.test.ts': 8,
  'canvas-v2/src/editor/agent-image-context-app.test.ts': 7,
  'canvas-v2/src/editor/frame-sequence-app.test.ts': 7,
  'canvas-v2/src/editor/text-session-app.test.ts': 7,
  'canvas-v2/src/editor/workshop-setup-app.test.ts': 7,
  'canvas-v2/src/library/layer-filter-presentation-pixels.test.ts': 7,
  'canvas-v2/src/runtime/node-source-routing.test.ts': 7,
  'electron/acceleration-preference-store.test.ts': 7,
  'electron/adapters/usage.test.ts': 7,
  'electron/bootstrap/ui-domains/device-storage.test.ts': 7,
  'electron/canvas-projects/canvas-video-playback.test.ts': 7,
  'electron/config-files.trust-hooks.test.ts': 7,
  'electron/desktop-control/operator.test.ts': 7,
  'electron/git-runtime-install.test.ts': 7,
  'electron/problem-reports/store.test.ts': 7,
  'electron/provider-extensions.test.ts': 7,
  'electron/system-service.config-write-queue.test.ts': 7,
  'electron/system-service.download-stall.test.ts': 7,
  'electron/uninstall-leftovers.test.ts': 7,
  'electron/user-facing-wording.test.ts': 7,
  'src/components/onboarding/start-guide-state.test.ts': 7,
  'src/pages/MaintenancePage.test.ts': 7,
  'canvas-v2/src/library/asset-library-app.test.ts': 6,
  'canvas-v2/src/persistence/legacy-project-readonly-open.test.ts': 6,
  'canvas-v2/src/store/viewer-settings-routing-app.test.ts': 6,
  'electron/agents/image-skill-account.test.ts': 6,
  'electron/antigravity-cli-installer.test.ts': 6,
  'electron/bootstrap/ui-domains/remote-control.test.ts': 6,
  'electron/cli-process-probe.test.ts': 6,
  'electron/codex-extensions.test.ts': 6,
  'electron/config-files.official-switch.test.ts': 6,
  'electron/main.test.ts': 6,
  'electron/native-chat/service-folders.test.ts': 6,
  'electron/native-chat/service-skill-turns.test.ts': 6,
  'electron/provider-sessions.test.ts': 6,
  'electron/runtime-log.test.ts': 6,
  'canvas-v2/src/editor/agent-execution-app.test.ts': 5,
  'canvas-v2/src/editor/workshop-model-mapping-app.test.ts': 5,
  'canvas-v2/src/image-tools/layer-vector-actions.test.ts': 5,
  'canvas-v2/src/image-tools/layer-whole-filter-ui.test.ts': 5,
  'canvas-v2/src/lib/color-grade-preset-transfer.test.ts': 5,
  'electron/ai-asset-store.test.ts': 5,
  'electron/automations/hosted-conversations.test.ts': 5,
  'electron/automations/store.test.ts': 5,
  'electron/canvas-project-asset-manager.test.ts': 5,
  'electron/code-workbench/with-chat-service.test.ts': 5,
  'electron/codex-builtin-imagegen.test.ts': 5,
  'electron/codex-desktop-service.test.ts': 5,
  'electron/config-files.deepseek.test.ts': 5,
  'electron/mail/mail-store.test.ts': 5,
  'electron/native-chat/service-index.test.ts': 5,
  'electron/ui-bridge/ui-bridge.test.ts': 5,
  'electron/ui-page-names.test.ts': 5,
}

// Every other file, measured the same way, held its shard 0.66 seconds on
// average in the three rounds of 2026-12-31 (half of them under 0.34), 0.65
// in the three of 2026-12-29, 0.61 in the three of 2026-12-28
// (half of them under 0.31), 0.61 in the
// twelve of 2026-12-24 (half under 0.32), 0.57 in
// the twelve of 2026-12-15 (half under 0.28), and 0.60 in the five of
// 2026-11-20 (half under 0.29).
export const unmeasuredSeconds = 0.6

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/** 按实测用时把测试文件发给 `count` 份：返回与 `paths` 一一对应的份号（从 1 数）。 */
export function dealTestFiles(paths, count, seconds = measuredSeconds) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a positive integer; got ${count}`)
  const loads = new Array(count).fill(0)
  const shards = new Array(paths.length)
  const order = paths
    .map((file, position) => ({
      file,
      position,
      weight: seconds[file] ?? unmeasuredSeconds,
      hash: createHash('sha1').update(file).digest('hex'),
    }))
    .sort((left, right) => right.weight - left.weight || compareText(left.hash, right.hash) || compareText(left.file, right.file))
  for (const entry of order) {
    let lightest = 0
    for (let index = 1; index < count; index += 1) {
      if (loads[index] < loads[lightest]) lightest = index
    }
    loads[lightest] += entry.weight
    shards[entry.position] = lightest + 1
  }
  return shards
}
