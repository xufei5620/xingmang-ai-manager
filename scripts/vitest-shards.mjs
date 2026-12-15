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
export const measuredSeconds = {
  'electron/xingmang-ai-skill.test.ts': 109,
  'electron/claude-desktop-config.test.ts': 104,
  'electron/codex-remote-service.test.ts': 93,
  'electron/tool-config-ownership.test.ts': 91,
  'electron/system-service-tool-route.test.ts': 78,
  'electron/system-service.model-catalog.test.ts': 64,
  'electron/system-service.test.ts': 56,
  'electron/external-client-service.route-follow.test.ts': 54,
  'electron/config-files.official-codex.test.ts': 51,
  'electron/config-files.template.test.ts': 48,
  'electron/external-client-service.key-follow.test.ts': 47,
  'electron/config-files.merge.test.ts': 45,
  'electron/system-service.route-follow.test.ts': 42,
  'electron/external-client-service.account-follow.test.ts': 39,
  'electron/config-save-service.test.ts': 38,
  'electron/config-files.official-switch.test.ts': 35,
  'electron/external-client-service.test.ts': 35,
  'electron/config-files.test.ts': 28,
  'electron/backups.test.ts': 26,
  'electron/config-files.trust-hooks.test.ts': 24,
  'electron/codex-provider-isolation.test.ts': 22,
  'electron/ipc.test.ts': 20,
  'electron/codex-builtin-imagegen.test.ts': 16,
  'electron/config-files.deepseek.test.ts': 16,
  'electron/canvas-project-asset-manager.test.ts': 14,
  'electron/canvas-project-store.test.ts': 14,
  'electron/data-transfer-canvas.test.ts': 13,
  'electron/diagnostics.test.ts': 13,
  'electron/system-service.config-write-queue.test.ts': 13,
  'electron/acceleration-development-backend.test.ts': 10,
  'electron/official-credential-service.test.ts': 10,
  'electron/ai-asset-metadata-store.test.ts': 9,
  'electron/app-settings.test.ts': 9,
  'electron/codex-plugin-catalog.test.ts': 9,
  'electron/antigravity-desktop-windows.test.ts': 8,
  'electron/cli-process-probe.test.ts': 8,
  'electron/codex-extensions.test.ts': 8,
  'electron/external-tool-config.test.ts': 8,
  'electron/canvas-project-media-intake.test.ts': 7,
  'electron/codex-config-migration.test.ts': 7,
  'electron/runtime-log.test.ts': 7,
  'electron/system-service-config-read-cache.test.ts': 7,
  'electron/uninstall-leftovers.test.ts': 7,
  'electron/acceleration-mihomo-runtime.test.ts': 6,
  'electron/ai-asset-store.test.ts': 6,
  'electron/ai-chat-history-store.test.ts': 6,
  'electron/codex-sessions.test.ts': 6,
  'electron/data-transfer-works.test.ts': 6,
  'electron/platform/windows-system-proxy.test.ts': 6,
  'electron/uninstall-cleanup.test.ts': 6,
  'electron/updater.test.ts': 6,
  'electron/acceleration-preference-store.test.ts': 5,
  'electron/canvas-project-image-intake.test.ts': 5,
  'electron/canvas-run-service.test.ts': 5,
  'electron/claude-desktop-model-repair.test.ts': 5,
  'electron/provider-extensions.test.ts': 5,
  'canvas-v2/src/video-tools/video-app-workflow.test.ts': 45,
  'canvas-v2/src/image-tools/annotation-app.test.ts': 43,
  'canvas-v2/src/editor/asset-placement-app.test.ts': 27,
  'canvas-v2/src/editor/frame-selection-app.test.ts': 25,
  'canvas-v2/src/editor/output-image-app.test.ts': 22,
  'canvas-v2/src/image-tools/mask-asset-app.test.ts': 15,
  'canvas-v2/src/editor/group-selection-app.test.ts': 14,
  'canvas-v2/src/editor/run-result-collection-app.test.ts': 10,
  'canvas-v2/src/storyboard/storyboard-app-application.test.ts': 9,
  'canvas-v2/src/editor/frame-sequence-app.test.ts': 8,
  'canvas-v2/src/library/asset-library-app.test.ts': 8,
  'canvas-v2/src/editor/quick-node-placement-app.test.ts': 7,
  'canvas-v2/src/editor/text-session-app.test.ts': 7,
  'canvas-v2/src/editor/workshop-setup-app.test.ts': 7,
  'canvas-v2/src/editor/agent-image-context-app.test.ts': 6,
  'canvas-v2/src/library/layer-filter-presentation-pixels.test.ts': 6,
  'canvas-v2/src/image-tools/layer-vector-actions.test.ts': 5,
  'canvas-v2/src/runtime/node-source-routing.test.ts': 5,
  'canvas-v2/src/store/viewer-settings-routing-app.test.ts': 5,
  'src/pages/MaintenancePage.test.ts': 7,
  'src/components/dashboard/NextStepsCard.test.ts': 6,
}

// Every other file, measured the same way, held its shard 0.57 seconds on
// average in the twelve runs of 2026-12-15 (half of them under 0.28), and 0.60
// in the five of 2026-11-20 (half under 0.29).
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
