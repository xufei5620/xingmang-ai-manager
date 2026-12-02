// 临时探测：用星芒自己的中文补丁（codex-desktop-cdp.ts 打包出来的那份）给刚打开的 Codex 换中文。核完就删。
import { injectCodexDesktopChineseLocale } from './cdp-bundle.mjs'
const [port, pid] = process.argv.slice(2).map(Number)
const t0 = Date.now()
try {
  const result = await injectCodexDesktopChineseLocale(port, { expectedProcessId: pid })
  console.log('[inject] ok', JSON.stringify(result), Date.now() - t0, 'ms')
} catch (error) {
  console.log('[inject] failed', error instanceof Error ? error.message : String(error), Date.now() - t0, 'ms')
}
