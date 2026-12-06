// 临时探测：拿星芒 main 上的语言资源检测（inspectCodexDesktopLocale）看这份 Codex，算不算「带着官方中文资源」——
// 0.2.27 默认打中文补丁的前提就是它。核完就删。
const m = require('./probe-bundle.cjs')
const [codexHome, installDirectory, version, platform] = process.argv.slice(2)
const t0 = process.hrtime.bigint()
const status = m.inspectCodexDesktopLocale({ codexHome, installed: true, version, installDirectory, running: false, platform })
console.log('[locale] took', Number(process.hrtime.bigint() - t0) / 1e6, 'ms')
const t1 = process.hrtime.bigint()
m.inspectCodexDesktopLocale({ codexHome, installed: true, version, installDirectory, running: false, platform })
console.log('[locale] second call took', Number(process.hrtime.bigint() - t1) / 1e6, 'ms')
console.log('[locale] status', JSON.stringify(status))
console.log('[locale] shouldDefaultToCodexDesktopChineseRuntimePatch', m.shouldDefaultToCodexDesktopChineseRuntimePatch(status))
console.log('[locale] shouldAutoConfigureCodexDesktopChineseLocale', m.shouldAutoConfigureCodexDesktopChineseLocale(status))
