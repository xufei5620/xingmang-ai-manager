import { isUtf8 } from 'node:buffer'
import path from 'node:path'
import { parseCodexModelCatalog } from './codex-model-catalog'
import { assertSafeConfigPath, MAX_NATIVE_CONFIG_BYTES } from './config-files-context'

const catalogAdvice = 'Codex 的型号名单缺失或无法读取。请备份 config.toml，检查 model_catalog_json 指向的文件，或暂时注释这一行再重新检测。'
const catalogLocationAdvice = '无法安全核对 Codex 的型号名单。请备份 config.toml，让 model_catalog_json 指向 Codex 配置目录内的普通 JSON 文件，或暂时注释这一行。'

// config.toml 不是任意文件读取授权。先做纯路径判断，再走根目录、重解析点和单链接校验。
// 不能用项目配置的相对路径来读用户目录里的文件，也不去探测网络共享。
function localCatalogPath(root: string, value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 1024 || !/\.json$/i.test(value)) return null
  if (/^[\\/]{2}|[\x00-\x1f]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) return null
  if (process.platform !== 'win32' && (value.includes('\\') || value.includes(':'))) return null
  if (process.platform === 'win32' && (/^[\\/]/.test(value) || /^[A-Za-z]:[^\\/]/.test(value))) return null
  const file = path.resolve(root, value)
  const relative = path.relative(root, file)
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some((part) =>
    part.startsWith('.') || /[:*?"<>|]|[. ]$/.test(part) || /^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) return null
  if (/^(?:auth|xingmang-auth-.*|version|credentials)\.json$/i.test(path.basename(file))) return null
  return file
}

export function codexStartupConflict(
  parsed: Record<string, unknown>,
  root: string,
  read: (file: string) => Buffer | null,
): string | undefined {
  if (Object.hasOwn(parsed, 'profile')) {
    return 'Codex 启用了旧版 profile，可能无法新建对话。请备份 config.toml，只注释顶层 profile 这一行，保留 [profiles] 下的设置，再重新检测。'
  }
  if (parsed.model_catalog_json === undefined) return undefined
  const file = localCatalogPath(root, parsed.model_catalog_json)
  if (!file) return catalogLocationAdvice
  try {
    assertSafeConfigPath(file, root, 'file')
  } catch {
    return catalogLocationAdvice
  }
  try {
    const content = read(file)
    if (!content || content.length > MAX_NATIVE_CONFIG_BYTES || !isUtf8(content)) return catalogAdvice
    const catalog = parseCodexModelCatalog(content.toString('utf8'))
    if (catalog.rejected.length) return catalogAdvice
  } catch {
    return catalogAdvice
  }
  return undefined
}
