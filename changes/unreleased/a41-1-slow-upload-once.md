
## 开发
- 整个软件改走 HTTP/1.1（`disable-http2`）：HTTP/2 上传超过 10 秒、服务器一直没回一个字时，Chromium 会换连接把整个 POST 再发一次，新建的连接也一样。Electron 没有只管一个会话或一个请求的办法。`e2e/fresh-connection-smoke.mjs` 加了这种慢上传：开着 HTTP/2 收到 2 次，关掉收到 1 次（#2562 A41-1）
