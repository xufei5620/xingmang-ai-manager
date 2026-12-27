import type { SkillsDomainService } from '../core/skills-contract'
import {
  fail,
  requireBoolean,
  requireBoundedStringArray,
  requireEnumValue,
  requireNonEmptyString,
  requirePlainObject,
} from '../validators'
import { defineUiDomain } from './define'

const importSources: ReadonlySet<'folder' | 'archive'> = new Set(['folder', 'archive'] as const)

function parseItemId(value: unknown): string {
  const id = requireNonEmptyString(value, '插件编号', 64)
  if (!/^(?:plugin|skill|mcp):[0-9a-f]{24}$/.test(id)) fail('插件编号格式错误')
  return id
}

function parseInstallIds(value: unknown): string[] {
  const ids = requireBoundedStringArray(value, '工具', 20, (entry) => {
    const id = requireNonEmptyString(entry, '工具', 64)
    if (!/^[0-9a-f]{24}$/.test(id)) fail('工具编号格式错误')
    return id
  })
  if (ids.length === 0) fail('工具不能为空')
  return [...ids]
}

/** 工具自己的配置里只认这几种字符；开头不许是 -，免得被当成命令行开关。 */
function parseServerName(value: unknown): string {
  const name = requireNonEmptyString(value, '名称', 64)
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) fail('名称格式错误')
  return name
}

function parseServerUrl(value: unknown): string {
  const text = requireNonEmptyString(value, '服务地址', 2_048)
  if (!URL.canParse(text)) fail('服务地址格式错误')
  const url = new URL(text)
  if (url.protocol !== 'https:' || url.username || url.password) fail('服务地址格式错误')
  return url.href
}

// 插件和技能装在工具里，跟登录的是哪个账号没关系：没登录也能管，装到一半也不拦着换账号。
export const skillsDomain = defineUiDomain<SkillsDomainService>()({
  id: 'skills',
  events: 'device',
  methods: {
    getOverview: { log: 'quiet-success', login: 'optional', input: 'none' },
    listForChat: {
      log: 'quiet-success',
      login: 'optional',
      input: (value) => ({ providerId: requireNonEmptyString(requirePlainObject(value, ['providerId'], '读取技能').providerId, 'AI', 64) }),
    },
    refresh: { log: 'quiet-success', login: 'optional', input: 'none' },
    addItem: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({ itemId: parseItemId(requirePlainObject(value, ['itemId'], '添加插件').itemId) }),
    },
    setEnabled: {
      log: 'normal',
      login: 'optional',
      input(value) {
        const input = requirePlainObject(value, ['itemId', 'installIds', 'enabled'], '插件开关')
        return { itemId: parseItemId(input.itemId), installIds: parseInstallIds(input.installIds), enabled: requireBoolean(input.enabled, '插件开关') }
      },
    },
    removeItem: {
      log: 'normal',
      login: 'optional',
      input(value) {
        const input = requirePlainObject(value, ['itemId', 'installIds'], '移除插件')
        return { itemId: parseItemId(input.itemId), installIds: parseInstallIds(input.installIds) }
      },
    },
    importSkill: {
      log: 'normal',
      login: 'optional',
      input: (value) => ({ from: requireEnumValue(requirePlainObject(value, ['from'], '导入技能').from, importSources, '导入方式') }),
    },
    connectServer: {
      // 有的服务把密钥写在地址里，失败也只记错误码。
      log: 'secret',
      login: 'optional',
      input(value) {
        const input = requirePlainObject(value, ['name', 'url'], '连接服务')
        return { name: parseServerName(input.name), url: parseServerUrl(input.url) }
      },
    },
  },
})
