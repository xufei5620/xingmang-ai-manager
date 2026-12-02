// 临时探测：把某个主机的 443 流量原样转发到它的真实地址，但限速，模拟国内下载慢。TLS 端到端不解。核完就删。
import net from 'node:net'
const [target, rate] = [process.argv[2], Number(process.argv[3] ?? '30000')]
net.createServer((client) => {
  const upstream = net.connect(443, target)
  client.pipe(upstream)
  let budget = rate
  setInterval(() => { budget = rate; upstream.resume() }, 1000).unref()
  upstream.on('data', (chunk) => {
    client.write(chunk)
    budget -= chunk.length
    if (budget <= 0) upstream.pause()
  })
  upstream.on('end', () => client.end())
  upstream.on('error', () => client.destroy())
  client.on('error', () => upstream.destroy())
}).listen(443, '127.0.0.1', () => console.log(`[slow] 127.0.0.1:443 -> ${target}:443 at ${rate} B/s`))
