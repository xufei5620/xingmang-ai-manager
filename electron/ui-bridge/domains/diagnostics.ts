import type { DiagnosticsDomainService, DiagnosticsLink, DiagnosticsSupportTopic } from '../core/diagnostics-contract'
import { requireBoundedStringArray, requireEnumValue, requirePlainObject, requireSingleLineId, UiBridgeValidationError } from '../validators'
import { defineUiDomain } from './define'

const topics: ReadonlySet<DiagnosticsSupportTopic> = new Set(['problem', 'billing', 'suggestion'])
const links: ReadonlySet<DiagnosticsLink> = new Set(['support', 'terms', 'privacy'])
const maximumTextLength = 20_000

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > maximumTextLength || value.includes('\0')) throw new UiBridgeValidationError(`${label}格式错误`)
  return value
}

function optionalId(value: unknown, label: string): string | null {
  return value === null ? null : requireSingleLineId(value, label)
}

function issueInput(value: unknown): { readonly issueId: string } {
  return { issueId: requireSingleLineId(requirePlainObject(value, ['issueId'], '检测项').issueId, '检测项') }
}

// 全部不用登录：检测、日志、联系客服都是这台电脑自己的事，登录不上的时候正好要用它们。这里没有一个方法读写账号的数据。
export const diagnosticsDomain = defineUiDomain<DiagnosticsDomainService>()({
  id: 'diagnostics',
  events: 'device',
  methods: {
    getCheckState: { log: 'quiet-success', login: 'optional', input: 'none' },
    startCheck: { log: 'normal', login: 'optional', input: 'none' },
    stopCheck: { log: 'normal', login: 'optional', input: 'none' },
    fixIssue: { log: 'normal', login: 'optional', input: issueInput },
    undoFix: { log: 'normal', login: 'optional', input: issueInput },
    installOptional: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({ itemId: requireSingleLineId(requirePlainObject(value, ['itemId'], '安装项').itemId, '安装项') }),
    },
    listLogs: { log: 'quiet-success', login: 'optional', input: 'none' },
    openLogFolder: { log: 'normal', login: 'optional', input: 'none' },
    exportLogs: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({
        entryIds: requireBoundedStringArray(requirePlainObject(value, ['entryIds'], '日志').entryIds, '日志', 500, (item) => requireSingleLineId(item, '日志')),
      }),
    },
    copyLog: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({ entryId: requireSingleLineId(requirePlainObject(value, ['entryId'], '日志').entryId, '日志') }),
    },
    exportBundle: { log: 'normal', login: 'optional', input: 'none' },
    revealExport: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({ exportId: requireSingleLineId(requirePlainObject(value, ['exportId'], '导出文件').exportId, '导出文件') }),
    },
    getServiceStatus: { log: 'quiet-success', login: 'optional', input: 'none' },
    getSupportContact: { log: 'quiet-success', login: 'optional', input: 'none' },
    createSupportReport: { log: 'normal', login: 'optional', input: 'none' },
    captureWindow: { log: 'normal', login: 'optional', input: 'none' },
    copySupportMessage: {
      log: 'secret',
      login: 'optional',
      input(value) {
        const input = requirePlainObject(value, ['topic', 'text', 'reportId', 'screenshotId'], '留言')
        return {
          topic: requireEnumValue(input.topic, topics, '留言类型'),
          text: requireText(input.text, '留言'),
          reportId: optionalId(input.reportId, '诊断报告'),
          screenshotId: optionalId(input.screenshotId, '截图'),
        }
      },
    },
    copyText: {
      log: 'secret',
      login: 'optional',
      input: (value) => ({ text: requireText(requirePlainObject(value, ['text'], '复制内容').text, '复制内容') }),
    },
    openLink: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({ link: requireEnumValue(requirePlainObject(value, ['link'], '链接').link, links, '链接') }),
    },
  },
})
