/**
 * 操作条窗口里的那一页。写死在代码里，由窗口自己的分区直接给，不走网络，不从磁盘读。
 * 页面里没有脚本，字和按钮由 operation-bar-preload.ts 画上去。
 */

/** `.invalid` 是保留的后缀，就算拦截没生效也解析不出地址。 */
export const operationBarOrigin = 'https://desktop-control.invalid'
export const operationBarPageUrl = `${operationBarOrigin}/bar.html`
const styleUrl = `${operationBarOrigin}/bar.css`

export const operationBarContentSecurityPolicy = `default-src 'none'; style-src ${operationBarOrigin}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`

const style = `
* { box-sizing: border-box; margin: 0; }
html, body { overflow: hidden; background: #101c32; color: #fff; font: 14px/1.4 "Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif; user-select: none; -webkit-user-select: none; cursor: default; }
#bar { height: 60px; display: flex; align-items: center; gap: 12px; padding: 0 10px 0 16px; white-space: nowrap; }
circle { fill: none; stroke-width: 3; stroke: #ffffff2e; }
circle + circle { stroke: #7fb4ff; stroke-linecap: round; transition: stroke-dasharray .24s; }
#bar:is(.paused, .confirming) circle + circle { stroke: #e8b75a; }
#text { flex: 1; min-width: 0; }
#text b, #text small { display: block; overflow: hidden; text-overflow: ellipsis; }
#text b { font-size: 15px; font-weight: 600; }
#text small { font-size: 13px; color: #b4c1d8; font-variant-numeric: tabular-nums; }
#text small:empty { display: none; }
#buttons { display: flex; gap: 12px; padding-left: 12px; border-left: 1px solid #ffffff24; }
button { height: 40px; border: 0; border-radius: 12px; padding: 0 15px; font: inherit; font-weight: 500; color: #fff; background: #ffffff1c; display: flex; align-items: center; gap: 8px; }
button:hover { background: #ffffff2e; }
button.primary { background: #3f7fd8; }
button.primary:hover { background: #5490e4; }
#full { height: 200px; overflow-y: auto; padding: 12px 16px; border-top: 1px solid #ffffff24; font-size: 13px; line-height: 1.6; color: #dbe5f5; white-space: pre-wrap; overflow-wrap: anywhere; }
#full:empty { display: none; }
#full p { padding-left: 1em; text-indent: -1em; }
#full .in1 { padding-left: 2em; text-indent: -2em; }
#full .in2 { padding-left: 3em; text-indent: -3em; }
#full::-webkit-scrollbar { width: 10px; }
#full::-webkit-scrollbar-thumb { background: #ffffff3d; border: 3px solid #101c32; border-radius: 5px; }
kbd { font: 500 12px "Segoe UI", system-ui, sans-serif; padding: 2px 7px; border-radius: 6px; background: #ffffff26; }
`

const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>电脑操控</title><link rel="stylesheet" href="${styleUrl}"></head><body><div id="bar" role="status"><svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><circle cx="14" cy="14" r="10"/><circle id="share" cx="14" cy="14" r="10" stroke-dasharray="0 100" transform="rotate(-90 14 14)"/></svg><span id="text"><b id="title"></b><small id="detail"></small></span><span id="buttons"></span></div><div id="full"></div></body></html>`

const files: Readonly<Record<string, readonly [string, string]>> = {
  [operationBarPageUrl]: ['text/html; charset=utf-8', page],
  [styleUrl]: ['text/css; charset=utf-8', style],
}

export function isOperationBarFile(url: string): boolean {
  return Object.hasOwn(files, url)
}

export function serveOperationBarFile(url: string): Response {
  const file = isOperationBarFile(url) ? files[url] : null
  if (!file) return new Response(null, { status: 404 })
  return new Response(file[1], {
    headers: {
      'content-type': file[0],
      'content-security-policy': operationBarContentSecurityPolicy,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  })
}
