// 临时探测：用星芒 main 上的中文补丁（injectCodexDesktopChineseLocale，带端口归属核对）给刚打开的 Codex 换中文。核完就删。
const m = require('./probe-bundle.cjs')
const [port, pid] = process.argv.slice(2).map(Number)
const t0 = Date.now()
m.injectCodexDesktopChineseLocale(port, { expectedProcessId: pid })
  .then((result) => console.log('[inject] VERIFIED', JSON.stringify(result), Date.now() - t0, 'ms'))
  .catch((error) => console.log('[inject] FAILED', error instanceof Error ? error.message : String(error), Date.now() - t0, 'ms'))
