## 开发

- Mac 版 OpenCode 离线包同步 `sync-opencode-cos` 从 12-04 起连红（#2275，`source-feed` / `source-url-rejected`，桶停在 1.19.6）：
  OpenCode 2.2.0 起桌面端改从自己的 `opencode.ai` 升级，GitHub 发布页不再放 `latest-mac.yml`，`releases/latest/download/latest-mac.yml`
  照样跳到 `v2.4.5/latest-mac.yml` 再回 404。客户端问官方那一路（桶里没有或对不上时）也是同一份，同样装不上。
  两边都改问每一版都随发布放的 `SHA256SUMS`：版本号从 GitHub 的跳转里读（`latest/download/SHA256SUMS` 先跳到
  `download/v<版本>/SHA256SUMS`，只许读出一个），两种芯片的 `.app.tar.gz` 都得正好列一次，下下来的包 SHA-256 必须和那一行一样
  （以前只靠解开后的签名，现在多一道摘要）。包地址照旧按版本号自己拼，跳转白名单不变。同步脚本是 `releaseVersion` + `parseSums`，
  同版本但摘要和桶里不一样时重新下；客户端 `selectOpenCodeRelease` 多拿一个参数 `hops`（`fetchMacosDesktopResource` 新增可选的
  `onHop`，每一跳过了白名单才记），`feedFormat` 新增 `text`。桶里以前在 `latest.json`、`latest-mac.yml` 名下写的清单照样认。
- 12-06 在沙箱核过 v2.4.5：没有 `latest-mac.yml`（2.2.0、2.3.0、2.4.0、2.4.4 也没有，1.19.6 还有），`SHA256SUMS` 27 行、两种芯片的
  `.app.tar.gz` 都在；arm64 那个 314 MB（x64 322 MB，都在 640 MB 上限内），SHA-256 和那一行一样，解开正好是 `OpenCode.app`，
  bundle id `ai.opencode.desktop`、版本 2.4.5、`LSMinimumSystemVersion` 13.0，主程序带「Anomaly Innovations, Inc. (5NZ4Q7NXJ4)」签名。
  `codesign` / `spctl` 沙箱跑不了，合进 main 后手动跑一次同步由 Mac 机器核。
