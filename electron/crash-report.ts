import { randomUUID } from 'node:crypto'
import { isRecord } from './input-guards'
import { installReasonCodes, installStepCodes, installTargetCodes } from './install-failure-codes'
import { problemPlans, problemReasonCodes } from './problem-reports/codes'
import type { ProblemChange, ProblemCheckResult, ProblemCode, ProblemCount, ProblemReport } from './problem-reports/types'
import { defaultProviderConfigRoots } from './codex-home'
import { readReportIdentityNames } from './diagnostic-bundle/identity'
import { createBundleRedactor, redactReportNetwork, type BundleRedactionContext } from './diagnostic-bundle/redactor'
import {
  SECRET_FIELD_NAME,
  escapedQuoteMark,
  hideRestOfEscapedQuotedValues,
  isPublicPrereleasePin,
  maskEmailAddresses,
  redactSecretPatterns,
} from './redaction-patterns'
import { redactHomeDirectory } from './startup-log'
import { cutAtBreak, redactWrappedSecrets } from './wrapped-secrets'

/**
 * Sentry ingest endpoint for the desktop client's crash reports. This is a
 * DSN public key, not a secret: it only authorizes *writing* events into one
 * project, which is why it ships as an ordinary constant rather than a build
 * secret. Rotating it means editing this line and releasing.
 */
export const crashReportDsn = 'https://6c08296eec4f5104b41bf192f9c4ddbe@o4512110916009984.ingest.us.sentry.io/4512110923350016'

/** Sentry's ingest hosts. A DSN pointing anywhere else is refused (I10/I12). */
const allowedIngestHostSuffix = '.ingest.sentry.io'
const allowedIngestRegionHostSuffix = /\.ingest\.[a-z0-9-]+\.sentry\.io$/

export interface CrashReportEndpoint {
  /** Full envelope URL including the ingest authentication query. */
  envelopeUrl: string
  /** Origin the response must still be on; a redirect elsewhere is refused. */
  origin: string
  projectId: string
}

export interface CrashReportFrame {
  filename: string
  /** What Sentry looks a source map up by. Same value as `filename`. */
  abs_path: string
  function?: string
  lineno?: number
  colno?: number
  in_app: boolean
}

export interface CrashReportEvent {
  event_id: string
  timestamp: number
  platform: 'node'
  level: CrashReportLevel
  logger: string
  release: string
  dist: string
  environment: string
  tags: Record<string, string>
  contexts: Record<string, Record<string, string | number>>
  exception: { values: [{ type: string; value: string; mechanism: { type: string; handled: boolean }; stacktrace?: { frames: CrashReportFrame[] } }] }
  extra?: Record<string, string>
}

/** `warning` is a hang (hang-report.ts): nothing crashed, the app was stuck for a while. */
export type CrashReportLevel = 'fatal' | 'error' | 'warning'

export interface CrashReportInput {
  /** Which process and hook produced this, e.g. `main.uncaught-exception`. */
  mechanism: string
  source: 'main' | 'renderer'
  error: unknown
  level?: CrashReportLevel
  /** Short free-text marker (a component stack, a renderer route). */
  context?: string
}

export interface CrashReportEnvironment {
  /** 主程序按需提供诊断用的本机上下文，组装和实际发送时各核对一次。 */
  readRedaction?: () => Pick<BundleRedactionContext, 'userHome' | 'codexHome' | 'secrets'>
  release: string
  /** Which build of the release this is, see crashReportDist. */
  dist: string
  environment: string
  homeDirectory: string
  appVersion: string
  electronVersion: string
  nodeVersion: string
  osPlatform: string
  osRelease: string
  arch: string
}

const MAX_MESSAGE_LENGTH = 2_048
const MAX_CONTEXT_LENGTH = 1_024
const MAX_LABEL_LENGTH = 200
const MAX_FILENAME_LENGTH = 512
const MAX_FRAMES = 60
const MAX_FRAME_BYTES = 4 * 1024
const MAX_STACK_BYTES = 40 * 1024
const MAX_ENVELOPE_BYTES = 64 * 1024

// Protocol keys and product identifiers can coincide with a login name.
// Check identity on the actual fields, then bind that decision to the exact
// serialized bytes. Never attach a user's identity to a serializable event.
const checkedEvents = new WeakMap<CrashReportEvent, {
  payload: string
  eventId: string
  fields: string[]
  readGuard: () => ReturnType<typeof createBundleRedactor>
}>()

function crashReportGuard(homeDirectory: string, readRedaction?: CrashReportEnvironment['readRedaction']) {
  try {
    const context = readRedaction?.()
    return createBundleRedactor({
      userHome: context?.userHome ?? homeDirectory,
      codexHome: context?.codexHome ?? defaultProviderConfigRoots(homeDirectory).codexHome,
      identityNames: readReportIdentityNames(),
      secrets: context?.secrets ?? [],
    })
  } catch {
    refuseCrashReport()
  }
}

function refuseCrashReport(): never {
  throw new Error('错误报告未通过发送前检查，已取消发送。')
}

// The same names the shared table recognises; the value here also stops at a
// closing bracket, since a stack trace wraps payloads in `(…)` and `{…}`.
const CRASH_SECRET_FIELD = new RegExp(`(${SECRET_FIELD_NAME}["']?\\s*[:=]\\s*)(?:\\[REDACTED\\]|"[^"]*"|'[^']*'|[^\\s,;)\\]}]+)`, 'gi')

// The address shape the crash reporter hides whole. A match that starts inside
// a run of local-part characters also matches from the character before it,
// so the leftmost match is either right where the previous one ended
// (`a@b.cc_d@e.ff` hides both) or where such a run starts. Trying only those
// two places reads a long run with no `@` in it once; a plain global replace
// started a match at every position of the run and read the rest of it again
// each time, which took seconds on a large error message.
const CRASH_EMAIL_ADDRESS = '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}'
const CRASH_EMAIL_AT_CURSOR = new RegExp(CRASH_EMAIL_ADDRESS, 'y')
const CRASH_EMAIL_AT_RUN_START = new RegExp(`(?<![A-Za-z0-9._%+-])${CRASH_EMAIL_ADDRESS}`, 'g')

function findCrashEmailAddress(value: string, cursor: number): RegExpExecArray | null {
  CRASH_EMAIL_AT_CURSOR.lastIndex = cursor
  const adjacent = CRASH_EMAIL_AT_CURSOR.exec(value)
  if (adjacent) return adjacent
  CRASH_EMAIL_AT_RUN_START.lastIndex = cursor
  return CRASH_EMAIL_AT_RUN_START.exec(value)
}

function redactCrashEmailAddresses(value: string): string {
  let output = ''
  let cursor = 0
  let match = findCrashEmailAddress(value, cursor)
  while (match) {
    const shown = isPublicPrereleasePin(value, match.index, match[0]) ? match[0] : '[REDACTED_EMAIL]'
    output += value.slice(cursor, match.index) + shown
    cursor = match.index + match[0].length
    match = findCrashEmailAddress(value, cursor)
  }
  return output + value.slice(cursor)
}

/**
 * Everything leaving this process goes through here first. The three classes
 * of payload we must never ship are credentials (a relay key in an error
 * message is a paid key someone else can spend), the account's own identity,
 * and the local account name that every absolute path carries. The key shapes
 * come from the import-free `redaction-patterns` table rather than
 * `redactCommandText`: `command-runner` drags the whole Windows path-resolution
 * graph in, and a crash reporter must keep working when that graph is what
 * crashed.
 */
export function redactCrashText(value: string, homeDirectory: string): string {
  const paths = redactHomeDirectory(value, homeDirectory)
    // Other users' profiles, and this user's own when the home directory is
    // spelled differently than os.homedir() reports it (a junction, a mapped
    // drive, a UNC path). `redactHomeDirectory` only knows the one spelling.
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/:*?"<>|\r\n]+/gi, '$1%USER%')
    .replace(/(\/Users\/)[^/\s:"'\\]+/g, '$1%USER%')
    .replace(/(\/home\/)[^/\s:"'\\]+/g, '$1%USER%')
  // Apply the multi-part header and flag rules before the crash-only rule:
  // the latter alone would remove "Basic" but leave the credential behind.
  const redacted = redactSecretPatterns(paths)
    .replace(CRASH_SECRET_FIELD, (field, name: string) => `${name}[REDACTED]${escapedQuoteMark(field.slice(name.length))}`)
    // The crash report has no use for the remaining query parameters.
    .replace(/([?&](?:api[_-]?key|token|key)=)\S+/gi, '$1[REDACTED]')
  // Last, as in the shared table: what the rules above hid of a value whose
  // closing quote was escaped, and only that, is extended to its real end.
  return hideRestOfEscapedQuotedValues(maskEmailAddresses(redactCrashEmailAddresses(redacted), '[REDACTED_EMAIL]'))
}

function createCrashFieldRedactor(homeDirectory: string, personal = crashReportGuard(homeDirectory), fields?: string[]) {
  function redactPlain(value: string): string {
    return redactReportNetwork(redactCrashText(value, homeDirectory))
  }
  return (value: string, limit = MAX_LABEL_LENGTH, sourceFrame = false): string => {
    const text = redactWrappedSecrets(value, { redactPlain, hideAllPacked: true })
    // Keep the project's source paths useful without exempting the whole
    // frame from identity, path and credential checks.
    const localApp = sourceFrame && /^((?:~|%USERPROFILE%)[\\/])(app[\\/](?:(?:dist(?:-electron)?|node_modules)[\\/](?:[\w@.$-]+[\\/])*)?[\w$.-]+\.[cm]?js)$/i.exec(text)
    const shown = localApp
      ? localApp[1] + personal.text(localApp[2], Number.POSITIVE_INFINITY)
      : personal.text(text, Number.POSITIVE_INFINITY)
    const paths = text.includes('%USERPROFILE%\\')
      ? shown.replace(/%USERPROFILE%(?:\/[\w.-]+)+/g, (path) => path.replaceAll('/', '\\'))
      : shown
    const field = cutAtBreak(paths, limit)
    if (!personal.isClean(field)) refuseCrashReport()
    fields?.push(field)
    return field
  }
}

/**
 * Rejects anything that is not an https Sentry ingest DSN. The DSN is a
 * constant today, but the parse is what guarantees a future edit cannot point
 * the reporter at an arbitrary host carrying our users' stack traces.
 */
export function parseCrashReportDsn(dsn: string, clientName: string): CrashReportEndpoint | null {
  let url: URL
  try {
    url = new URL(dsn)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.port || url.password || url.search || url.hash) return null
  const host = url.hostname.toLowerCase()
  if (!host.endsWith(allowedIngestHostSuffix) && !allowedIngestRegionHostSuffix.test(host)) return null
  const publicKey = url.username
  if (!/^[A-Za-z0-9]{8,64}$/.test(publicKey)) return null
  const projectId = url.pathname.replace(/^\/+/, '')
  if (!/^[0-9]{1,20}$/.test(projectId)) return null
  const envelope = new URL(`https://${host}/api/${projectId}/envelope/`)
  envelope.searchParams.set('sentry_version', '7')
  envelope.searchParams.set('sentry_client', clientName)
  envelope.searchParams.set('sentry_key', publicKey)
  return { envelopeUrl: envelope.href, origin: envelope.origin, projectId }
}

function describeError(error: unknown): { type: string; value: string; stack: string } {
  const unknown = { type: 'Error', value: '未知错误', stack: '' }
  if (typeof error === 'string') return { ...unknown, value: error || unknown.value }
  if (!error || typeof error !== 'object') return unknown
  try {
    // A rejection can be a whole HTTP response. Never walk arbitrary fields
    // or invoke getters, toJSON or toString on a foreign object.
    const read = (field: 'name' | 'message' | 'stack'): string => {
      const value: unknown = error instanceof Error ? error[field] : Object.getOwnPropertyDescriptor(error, field)?.value
      return typeof value === 'string' ? value : ''
    }
    const code: unknown = Object.getOwnPropertyDescriptor(error, 'code')?.value
    const systemCode = typeof code === 'string' && /^E[A-Z0-9_]{1,63}$/.test(code) ? JSON.stringify({ code }) : ''
    return {
      type: read('name') || unknown.type,
      value: read('message') || systemCode || unknown.value,
      stack: read('stack'),
    }
  } catch {
    return unknown
  }
}

const framePattern = /^\s*at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?\s*$/

/**
 * The release every event of this version is filed under. The source maps are
 * uploaded under the same name (scripts/sentry-sourcemaps.cjs), and an event
 * whose release differs by a single character gets no maps at all.
 */
export function crashReportRelease(version: string): string {
  return `xingmang-ai-manager@${version}`
}

/**
 * The source maps of a release are uploaded once per build (publish-release.yml
 * `sentry-sourcemaps`), and each build is told apart by this value. Windows,
 * macOS and the two Linux runners each compile their own copy of the code, so
 * an event has to name which one produced it for Sentry to pick the right map.
 * scripts/sentry-sourcemaps.cjs uploads under exactly these names.
 */
export function crashReportDist(platform: string, arch: string): string {
  return `${platform}-${arch}`
}

export type CrashReportEnvironmentName = 'production' | 'testing' | 'development'

/**
 * Sentry's issue views and alerts are meant to be read for `production`. A
 * test package (package-for-testing.yml, `xingmangTestingBuild` in its
 * packaged package.json) carries the version about to ship and runs on test
 * machines before that version is out. It still reports, so a crash there is
 * seen, but under `testing`, so it does not count as the new release's first
 * errors before any customer has it (R4).
 */
export function crashReportEnvironmentName(input: { packaged: boolean; testingBuild: boolean }): CrashReportEnvironmentName {
  if (!input.packaged) return 'development'
  return input.testingBuild ? 'testing' : 'production'
}

// Everything the app ships sits under app.asar (or app.asar.unpacked), and the
// main window loads its renderer from xingmang://app/, which serves the
// archive's dist/ directory (security.ts resolvePackagedApplicationFile).
const packagedArchivePattern = /[\\/]app\.asar(?:\.unpacked)?[\\/](.+)$/i
const rendererOrigin = 'xingmang://app/'

/**
 * Rewrites a frame from the packaged app into the address its source map was
 * uploaded under: `app:///dist-electron/main.js`, `app:///dist/assets/x.js`.
 * Sentry only applies a map whose address matches the frame exactly, and the
 * install directory in front of app.asar differs from machine to machine (the
 * Windows installer lets the customer pick any folder), so the prefix has to go.
 * Dropping it also keeps the install location out of the report. Anything else
 * is not ours to map and comes back null.
 */
export function resolveCrashFrameUrl(rawFilename: string): string | null {
  const archived = packagedArchivePattern.exec(rawFilename)
  if (archived) return `app:///${archived[1].replaceAll('\\', '/')}`
  if (rawFilename.toLowerCase().startsWith(rendererOrigin)) {
    const [location] = rawFilename.slice(rendererOrigin.length).split(/[?#]/)
    return `app:///dist/${location}`
  }
  return null
}

/**
 * Sentry orders frames oldest first, which is the reverse of a V8 stack. Lines
 * that do not parse are dropped rather than guessed at: a half-parsed frame
 * points reviewers at the wrong line, which is worse than one fewer frame.
 */
export function parseCrashStackFrames(stack: string, homeDirectory: string): CrashReportFrame[] {
  return collectCrashStackFrames(stack, createCrashFieldRedactor(homeDirectory))
}

function collectCrashStackFrames(stack: string, redact: ReturnType<typeof createCrashFieldRedactor>): CrashReportFrame[] {
  const frames: CrashReportFrame[] = []
  let bytes = 0
  // A multiline value can itself contain lines shaped like V8 frames. Mask
  // it before splitting, then check each extracted field independently.
  const protectedStack = redactWrappedSecrets(stack, { hideAllPacked: true })
  for (const [line] of protectedStack.matchAll(/[^\r\n]+/g)) {
    // Discard a pathological line whole. Trimming it ahead of the redactor
    // could turn a recognizable credential into an unrecognizable fragment.
    if (line.length > 32 * 1024) continue
    const match = framePattern.exec(line)
    if (!match) continue
    const rawFilename = match[2]
    const filename = redact(resolveCrashFrameUrl(rawFilename) ?? rawFilename, MAX_FILENAME_LENGTH, true)
    const frame: CrashReportFrame = {
      filename,
      abs_path: filename,
      ...(match[1] ? { function: redact(match[1]) } : {}),
      lineno: Number(match[3]),
      colno: Number(match[4]),
      // node_modules and Electron internals are not ours to fix; marking them
      // out of app is what makes Sentry group on our own frame.
      in_app: !rawFilename.includes('node_modules') && !rawFilename.startsWith('node:'),
    }
    // Measure the actual wire shape (two copies of the path, JSON escapes
    // and multibyte names). Keep the nearest frames first when space runs out.
    const size = Buffer.byteLength(JSON.stringify(frame), 'utf8')
    if (size > MAX_FRAME_BYTES) continue
    bytes += size + 1
    if (bytes > MAX_STACK_BYTES) break
    frames.push(frame)
    if (frames.length >= MAX_FRAMES) break
  }
  return frames.reverse()
}

// About one random id in four thousand decodes to bytes that read like a web
// address parameter or a path, and the check below would drop the whole report
// over it. The number carries no meaning, so draw another one: every check
// stays as strict as it is for any other field.
function drawEventId(guard: ReturnType<typeof crashReportGuard>): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const eventId = randomUUID().replaceAll('-', '')
    if (guard.text(eventId) === eventId && guard.isClean(eventId)) return eventId
  }
  refuseCrashReport()
}

export function buildCrashReportEvent(
  input: CrashReportInput,
  runtime: CrashReportEnvironment,
  now: Date,
  presetEventId?: string,
): CrashReportEvent {
  const described = describeError(input.error)
  const { homeDirectory, readRedaction } = runtime
  const readGuard = () => crashReportGuard(homeDirectory, readRedaction)
  const guard = readGuard()
  const eventId = presetEventId ?? drawEventId(guard)
  const fields: string[] = []
  const redact = createCrashFieldRedactor(runtime.homeDirectory, guard, fields)
  const { source, level = 'error' } = input
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(eventId) || redact(eventId) !== eventId) refuseCrashReport()
  if (!['main', 'renderer'].includes(source) || !['fatal', 'error', 'warning'].includes(level)) refuseCrashReport()
  const frames = collectCrashStackFrames(described.stack, redact)
  const context = input.context ? redact(input.context, MAX_CONTEXT_LENGTH) : ''
  const mechanism = redact(input.mechanism)
  // Only exact product metadata is independent of local identity. A login
  // such as "manager" or "x64" must not change the source map lookup key.
  const appVersion = redact(runtime.appVersion)
  const osPlatform = /^(?:win32|darwin|linux)$/.test(runtime.osPlatform) ? runtime.osPlatform : redact(runtime.osPlatform)
  const arch = /^(?:x64|arm64|ia32)$/.test(runtime.arch) ? runtime.arch : redact(runtime.arch)
  const release = crashReportRelease(appVersion)
  const dist = crashReportDist(osPlatform, arch)
  const event: CrashReportEvent = {
    event_id: eventId,
    timestamp: Math.floor(now.getTime() / 1000),
    platform: 'node',
    level,
    logger: source,
    release: runtime.release === release && release.length <= MAX_LABEL_LENGTH ? release : redact(runtime.release),
    dist: runtime.dist === dist && dist.length <= MAX_LABEL_LENGTH ? dist : redact(runtime.dist),
    environment: redact(runtime.environment),
    tags: {
      process: source,
      mechanism,
      'app.version': appVersion,
      'os.platform': osPlatform,
      'os.arch': arch,
    },
    contexts: {
      app: { app_version: appVersion },
      os: { name: osPlatform, version: redact(runtime.osRelease) },
      runtime: { name: 'electron', version: redact(runtime.electronVersion) },
      device: { arch },
    },
    exception: {
      values: [{
        type: redact(described.type),
        value: redact(described.value, MAX_MESSAGE_LENGTH),
        mechanism: { type: mechanism, handled: false },
        ...(frames.length ? { stacktrace: { frames } } : {}),
      }],
    },
    ...(context ? { extra: { context } } : {}),
  }
  const payload = JSON.stringify(event)
  if (!guard.isClean(payload, fields)) refuseCrashReport()
  checkedEvents.set(event, { payload, eventId, fields, readGuard })
  return event
}

/**
 * Serializes one event as a Sentry envelope. Deliberately the only shape this
 * module can produce: no breadcrumbs, no sessions, no attachments, no user or
 * request item — the payload is exactly the event built above.
 */
export function buildCrashReportEnvelope(event: CrashReportEvent, sentAt: Date): string {
  const checked = checkedEvents.get(event)
  if (!checked || JSON.stringify(event) !== checked.payload) refuseCrashReport()
  const { payload, eventId } = checked
  const header = JSON.stringify({ event_id: eventId, sent_at: sentAt.toISOString() })
  const itemHeader = JSON.stringify({
    type: 'event',
    content_type: 'application/json',
    length: Buffer.byteLength(payload, 'utf8'),
  })
  const envelope = `${header}\n${itemHeader}\n${payload}\n`
  // The reporter calls this inside the queue, just before the network request.
  // Never include the rejected content in the local failure log.
  const guard = checked.readGuard()
  if (Buffer.byteLength(envelope, 'utf8') > MAX_ENVELOPE_BYTES
    || !guard.isClean(header, [eventId]) || !guard.isClean(itemHeader, []) || !guard.isClean(payload, checked.fields)) {
    refuseCrashReport()
  }
  return envelope
}

function serializeEnvelope(event: { event_id: string }, sentAt: Date): string {
  const payload = JSON.stringify(event)
  const header = JSON.stringify({ event_id: event.event_id, sent_at: sentAt.toISOString() })
  const itemHeader = JSON.stringify({
    type: 'event',
    content_type: 'application/json',
    length: Buffer.byteLength(payload, 'utf8'),
  })
  return `${header}\n${itemHeader}\n${payload}\n`
}

const reportTools = new Set<string>(Object.values(installTargetCodes))
reportTools.delete(installTargetCodes.opencode)
const reportSteps = new Set<string>(Object.values(installStepCodes))
const installReasons = new Set<string>(Object.values(installReasonCodes))
installReasons.delete(installReasonCodes.cancelled)
const reportReasons = new Set<string>(Object.values(problemReasonCodes))
const reportPlans = new Map<string, readonly string[]>(Object.values(problemPlans).map(({ code, checks }) => [code, checks]))

export function isProblemCode(value: unknown): value is ProblemCode {
  if (typeof value !== 'string' || value.length > 16) return false
  const parts = value.split('-')
  const [kind, tool, stepOrReason, reason] = parts
  if (kind === problemPlans.install.code || kind === problemPlans.toolUpdate.code) {
    return parts.length === 4 && reportTools.has(tool) && reportSteps.has(stepOrReason) && installReasons.has(reason)
  }
  return parts.length === 3 && reportPlans.has(kind) && (tool === 'app' || reportTools.has(tool)) && reportReasons.has(stepOrReason)
}

export function validReportDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^[0-9]{8}$/.test(day) || day.startsWith('0000')) return false
  const iso = day.slice(0, 4) + '-' + day.slice(4, 6) + '-' + day.slice(6)
  const time = Date.parse(iso)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso
}

// Treat persisted reports exactly like external input. Never spread a source
// record or let a diagnostic string, a getter or a toJSON hook reach the wire.
export function parseProblemCount(value: unknown): ProblemCount | null {
  if (!isRecord(value)) return null
  const { schema, day, version, os, code, count } = value
  if (schema !== 1 || count !== 1 || !validReportDay(day) || !isProblemCode(code)) return null
  if (typeof version !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) return null
  if (os !== 'windows' && os !== 'macos' && os !== 'linux') return null
  return { schema, day, version, os, code, count }
}

export function parseProblemReport(value: unknown): ProblemReport | null {
  const count = parseProblemCount(value)
  if (!count || !isRecord(value)) return null
  const { checks, changes } = value
  if (!isRecord(checks) || !Array.isArray(changes) || changes.length > 5) return null
  const allowed = reportPlans.get(count.code.slice(0, 3))!
  const results: Record<string, ProblemCheckResult> = {}
  for (const [name, result] of Object.entries(checks)) {
    if (!allowed.includes(name) || (result !== 'ok' && result !== 'bad' && result !== 'na' && result !== 'time')) return null
    results[name] = result
  }
  const fields: ProblemChange[] = []
  for (const field of changes) {
    if (field !== 'version' && field !== 'location' && field !== 'language' && field !== 'endpoint' && field !== 'store') return null
    if (fields.includes(field)) return null
    fields.push(field)
  }
  return { ...count, checks: results, changes: fields }
}

export function problemCountToken(value: ProblemCount): string {
  const count = parseProblemCount(value)
  if (!count) throw new Error('问题计数格式无效。')
  return [count.schema, count.day, count.version, count.os, count.code, count.count].join('~')
}

/** 单独构造这一类事件，不能带上普通崩溃报告的堆栈、环境或上下文。 */
export function buildProblemReportEnvelope(value: unknown, sentAt: Date): string | null {
  const problem = parseProblemReport(value)
  const timestamp = Math.floor(sentAt.getTime() / 1000)
  if (!problem || !Number.isInteger(timestamp) || timestamp < 1_000_000_000 || timestamp > 9_999_999_999) return null
  const event = { event_id: randomUUID().replaceAll('-', ''), timestamp, message: problem.code, extra: { problem } }
  return Buffer.byteLength(JSON.stringify(event), 'utf8') <= 2048 ? serializeEnvelope(event, sentAt) : null
}

/**
 * Two crashes with the same signature within one session are the same bug;
 * a crash loop must not turn into hundreds of identical events.
 */
export function crashReportSignature(event: CrashReportEvent): string {
  const value = event.exception.values[0]
  const top = value.stacktrace?.frames.at(-1)
  return [
    value.type,
    value.value,
    event.tags.mechanism,
    top ? `${top.filename}:${top.lineno ?? 0}:${top.colno ?? 0}` : '',
  ].join('|')
}

/**
 * Set to '1' to silence the reporter regardless of the stored preference.
 * Exists for packaged smoke runs and for support to tell a user "turn it off
 * for one launch" without touching their settings file.
 */
export const crashReportingDisableEnvironmentKey = 'XINGMANG_DISABLE_CRASH_REPORTING'

/**
 * Set to '1' to send one synthetic event at startup. The only way to confirm
 * end to end that a *packaged* build reaches the dashboard without waiting for
 * a real crash; it obeys the preference and the build checks of
 * shouldReportCrashes like any other report.
 */
export const crashReportSelfTestEnvironmentKey = 'XINGMANG_CRASH_REPORT_TEST'

export function shouldReportCrashes(input: {
  packaged: boolean
  /** package.json 的 xingmangLocalBuild：本机和 test-build.yml 出的快包。 */
  localBuild: boolean
  crashReporting?: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  // Development builds crash constantly and on purpose; their stacks would
  // bury the releases that matter.
  if (!input.packaged) return false
  // A local build carries the version already on main -- the release that is
  // out -- around newer code, so its stacks would land under that release and
  // be matched against the wrong source maps. Packaged apps launched by GitHub
  // Actions smoke jobs (CI=true) are not customers either. Same rule as the
  // daily usage ping, shouldSendUsageStats in usage-stats.ts (R4).
  if (input.localBuild || input.env?.CI === 'true') return false
  if (input.env?.[crashReportingDisableEnvironmentKey] === '1') return false
  // Absent = 开启。Only an explicit false is an opt-out (see app-settings.ts).
  return input.crashReporting !== false
}
