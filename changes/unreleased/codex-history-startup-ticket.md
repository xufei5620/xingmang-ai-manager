## 开发

- Codex 桌面端读中文开关的代取（#977、#2371）历史账号也走：`codex-startup-ticket.ts` 按当前账号的站要通行票，历史账号借它的登录（`withServiceAuthorization`，sub2api-relay-backend.ts 不改）向历史站 `/api/xingmang-tunnel/v1/ticket` 要；票上记着哪个站发的，通道地址只取同一个站的两条线路（`codexStartupTunnelUrlsFor`），两站互不连对方。历史站服务没上线时回网页、404、超时都算没拿到票，照旧走「当场失败」，网页不读、不报给线路（`codexStartupTicketFetch` 带 `unreported`）。要服务端在历史站部署同一套代取服务后才生效（项目文件「Codex中文保持/历史站代取-服务端要求与客户端改法-1214.md」）。yoyo 2026-12-14「历史代取赶进」。
