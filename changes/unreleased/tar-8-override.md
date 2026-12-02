## 开发

- 构建依赖审计在 main 上变红（北京 12-02 11:36 起）：tar 新出一批公告（GHSA-3wwj-8j6r-q339、GHSA-4pf9-5fpx-xmr6、GHSA-7c32-79xj-j3jp、
  GHSA-ffhw-4r4q-5cwv、GHSA-gvrf-jx37-rjv5、GHSA-hqgx-p3r3-2cfg、GHSA-jmj2-9c5q-vw73、GHSA-mhqm-9wj8-w7r4、GHSA-mpg7-vg3p-wc3m、
  GHSA-p96f-8xj2-g85p、GHSA-ph3c-p786-j4rp、GHSA-qv2w-fc3h-pm27、GHSA-rgjp-p5j7-w36x、GHSA-wpwg-r92p-fjjh 等，多数是解包时符号链接
  逃出目标目录、PAX 头解析不一致），范围大多是 `<8.0.0`，GHSA-7c32 到 `<8.0.2`：tar 7.x 没有一版干净。树里只有一份 7.5.21，
  app-builder-lib（`^7.5.7`）和 node-gyp（`^7.5.4`，经 @electron/rebuild）用，只在打包时；它们的最新版仍要 7.x。`package.json`
  的 overrides 加 `"tar": "8.0.4"`，锁文件少了 tar 7 带的 minipass、minizlib、@isaacs/fs-minipass、chownr、yallist 5（tar 8 没有依赖），
  不动审计规则和放行表。tar 8 要 Node 22，CI 和容器都是 22。选 8.0.4：8.0.5 是公告出来前几个钟头才发的，只多了几条解析加固。
  tar 8 是新接口，打包器用得到的两处（electronGet 的 `extract({ file, cwd, strip })`、archive 目标的 `create({ file, … }, [目录])`）
  新旧两版跑出来一样；Linux、Windows 打包时对 tar 的调用记下来是 0 次，目录包前后逐文件一致，只差包里 `package.json` 多一行 overrides。
  node-gyp 下载 Node 头文件那段把 `tar.extract()` 当流接，在 tar 8 下会解出空目录：现在生产依赖没有原生模块、走不到，
  哪天要加原生模块先看 `docs/BUILD-DOWNLOAD-COMPAT.md` 里这一段。8.0.4 由 isaacs/node-tar 的发布工作流按 tag v8.0.4 可信发布，带出处证明，
  npm 源签名单核过。
