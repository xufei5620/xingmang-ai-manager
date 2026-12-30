import type { WorkHistoryQuery, WorkHistorySection, WorksDomainService, WorkViewBounds } from '../core/works-contract'
import { fail, requireBoolean, requireEnumValue, requireNonEmptyString, requirePlainObject, requireSafeIntInRange } from '../validators'
import { defineUiDomain } from './define'

const importSources: ReadonlySet<'file' | 'folder'> = new Set(['file', 'folder'] as const)
const maximumEdge = 20_000
const sections: ReadonlySet<WorkHistorySection> = new Set(['conversation', 'media', 'canvas', 'studio'])

function parseHistoryQuery(value: unknown): WorkHistoryQuery {
  const { section, query, offset } = requirePlainObject(value, ['section', 'query', 'offset'], '以前的内容')
  if (typeof query !== 'string' || query.length > 128 || /[\x00-\x1f\x7f]/.test(query)) fail('请输入有效的名字')
  return {
    section: section === undefined ? undefined : requireEnumValue(section, sections, '内容类别'),
    query: query.trim(),
    offset: requireSafeIntInRange(offset, '起始位置', 0, 100_000),
  }
}

function parseHistoryId(id: unknown): string {
  if (typeof id !== 'string' || !/^history-[0-9a-f]{32}$/.test(id)) fail('历史记录编号格式错误')
  return id
}

function parseSelection(value: unknown) {
  return { id: parseHistoryId(requirePlainObject(value, ['id'], '以前的内容').id) }
}

function parseWorkId(value: unknown): string {
  const id = requireNonEmptyString(value, '作品编号', 64)
  if (!/^(?:page-[0-9a-f]{24}|(?:image|video)-[A-Za-z0-9_-]{43})$/.test(id)) fail('作品编号格式错误')
  return id
}

function parseLength(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximumEdge) fail('作品位置格式错误')
  return value
}

function parseBounds(value: unknown): WorkViewBounds {
  const bounds = requirePlainObject(value, ['x', 'y', 'width', 'height'], '作品位置')
  return { x: parseLength(bounds.x), y: parseLength(bounds.y), width: parseLength(bounds.width), height: parseLength(bounds.height) }
}

export const worksDomain = defineUiDomain<WorksDomainService>()({
  id: 'works',
  events: 'account',
  methods: {
    getWorks: { log: 'quiet-success', input: 'none' },
    recoverMetadata: {
      log: 'secret',
      input(value) {
        const { recoveryId } = requirePlainObject(value, ['recoveryId'], '照样显示')
        if (typeof recoveryId !== 'string' || !/^[0-9a-f]{32}$/.test(recoveryId)) fail('请重新读取作品')
        return { recoveryId }
      },
    },
    listHistory: { log: 'secret', input: parseHistoryQuery },
    readHistory: { log: 'secret', input: parseSelection },
    saveHistory: { log: 'secret', input: parseSelection },
    addWork: { log: 'normal', input: (value) => ({ workId: parseWorkId(requirePlainObject(value, ['workId'], '添加作品').workId) }) },
    importPage: { log: 'normal', input: (value) => ({ from: requireEnumValue(requirePlainObject(value, ['from'], '导入网页').from, importSources, '导入方式') }) },
    removeWork: { log: 'normal', input: (value) => ({ workId: parseWorkId(requirePlainObject(value, ['workId'], '移除作品').workId) }) },
    setInSidebar: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['workId', 'inSidebar'], '左侧栏显示')
        return { workId: parseWorkId(input.workId), inSidebar: requireBoolean(input.inSidebar, '左侧栏显示') }
      },
    },
    openWork: {
      log: 'normal',
      input(value) {
        const input = requirePlainObject(value, ['workId', 'bounds', 'visible'], '打开作品')
        const workId = typeof input.workId === 'string' && input.workId.startsWith('history-')
          ? parseHistoryId(input.workId) : parseWorkId(input.workId)
        return { workId, bounds: parseBounds(input.bounds), visible: requireBoolean(input.visible, '显示作品') }
      },
    },
    // 拖窗口时一秒来几十次，也不该因为正在换账号就被挡住：藏不掉的作品会盖在登录页上。
    placeWork: {
      log: 'quiet-success',
      login: 'optional',
      input(value) {
        const input = requirePlainObject(value, ['bounds', 'visible'], '作品位置')
        return { bounds: parseBounds(input.bounds), visible: requireBoolean(input.visible, '显示作品') }
      },
    },
    captureWork: { log: 'quiet-success', input: 'none' },
    closeWork: { log: 'quiet-success', login: 'optional', input: 'none' },
  },
})
