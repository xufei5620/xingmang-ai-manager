// 临时探测：本机假接口，只回最小的成功响应，不连外网。核完就删。
import http from 'node:http'
http.createServer((req, res) => {
  console.log(`[relay] ${req.method} ${req.url}`)
  res.setHeader('content-type', 'application/json')
  if (req.url.includes('/models')) {
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-5.5', object: 'model' }] }))
    return
  }
  res.end('{}')
}).listen(18080, '127.0.0.1', () => console.log('[relay] up'))
