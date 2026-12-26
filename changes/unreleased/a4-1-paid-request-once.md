## 用户
- 修复网络不稳时，对话、出图或视频请求可能被重复提交、重复扣费的问题

## 开发
- POST 这一类请求每次都从新建的连接发出（`electron/fresh-connection-fetch.ts`、`chromium-session-fetch.ts`）：Chromium 重用旧连接时，服务器收完请求、还没回应就断开，它会自己再发一次。代理跟着原来的会话走；另关掉 QUIC。`e2e/fresh-connection-smoke.mjs` 起真的 Electron 对本机假服务器数次数，Windows、Mac 的 CI 都跑（#2562 A4-1）
