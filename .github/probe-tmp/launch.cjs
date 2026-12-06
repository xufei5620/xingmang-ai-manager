// 临时探测：照星芒 main 上的那一路打开 Codex 桌面端（星芒自己的 activateCodexDesktopWithCdp、启动参数、工作区链接）。
// mode=fastfail：0.2.27 默认那样，开关请求立刻失败（之后另起 inject.cjs 打中文补丁）；mode=plain：只开调试口，开关请求照常出得去。核完就删。
const fs = require('node:fs')
const m = require('./probe-bundle.cjs')
const [aumid, workspace, mode, outFile] = process.argv.slice(2)
;(async () => {
  const port = await m.getAvailableLoopbackPort()
  const extra = mode === 'fastfail' ? m.formatCodexStartupWindowsArgument(m.buildCodexStartupHostResolverRules(1)) : ''
  console.log('[launch] args', m.buildCodexDesktopCdpArguments(port, extra))
  const t0 = Date.now()
  const pid = await m.activateCodexDesktopWithCdp(aumid, port, process.env, extra)
  console.log('[launch] cdp activation pid', pid, Date.now() - t0, 'ms')
  const url = new URL('codex://threads/new')
  url.searchParams.set('path', workspace)
  try {
    const pid2 = await m.activateCodexDesktop(aumid, url.href)
    console.log('[launch] workspace link pid', pid2)
  } catch (error) {
    console.log('[launch] workspace link failed', error instanceof Error ? error.message : String(error))
  }
  fs.writeFileSync(outFile, JSON.stringify({ port, pid }))
})().catch((error) => { console.log('[launch] FAILED', error instanceof Error ? error.message : String(error)); process.exit(1) })
