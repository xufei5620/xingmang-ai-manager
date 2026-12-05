## 用户

- 新增 Linux 版（Ubuntu、Debian），装法见安装教程。

## 开发

- Linux 首发（yoyo 2026-12-04「Linux版本现在也可以发一版」、12-05「Linux 首发没问题」「先发再测」：首发前不做真机验收）：删掉 `publish-release.yml`
  release-tag 判断那一步的 `LINUX_PUBLISH_HOLD`（2026-11-09「Linux先不发」时由 #1626 挂上，条件是 Ubuntu 上自动更新交给
  系统那一步修好，已由 #2286 修好）。暂停的机制留着，`scripts/publish-workflow-config.test.cjs` 里那条用例改成拿一句假理由
  测它，要再挂时写回一行理由就生效。仓库变量 `XINGMANG_PUBLISH_LINUX` 开着时，平台选 `all`（默认）就带上 Linux 两个 deb
  和两份签过名的清单，只进星芒站目录。
- `docs/LINUX.md`、`docs/RELEASING.md` 跟着改：现状写成随 0.2.27 首发；开关开着时验收包只从 `package-for-testing` 出，
  不再用只选 `linux` 的 publish-release（那样会占 tag、真的往外发）。
