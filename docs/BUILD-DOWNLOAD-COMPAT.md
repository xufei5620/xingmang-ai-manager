# 构建下载依赖兼容补丁

GHSA-ch52-4w7c-c8xp 影响 `http-cache-semantics <=4.2.0`，2026-10-03 核实 npm 最新版本仍为 4.2.0、公告没有修补版。本项目运行时审计为零漏洞，受影响链来自开发打包器：`app-builder-lib → @electron/get 3 → got → cacheable-request → http-cache-semantics`。

根 overrides 将所有 `@electron/get` 固定为 Electron 43 已使用的 5.0.0，去掉旧缓存依赖。`electron-builder` 固定为 26.15.3，`undici 7.30.0` 明确列为构建 devDependency；审计继续要求零漏洞，没有例外清单。

根 overrides 另把 `tar` 换成 8.2.2（2026-12-02 先换到 8.0.4；2026-12-29 又出六条公告，8.1.5 及更早的都中，换到 8.1.12；2026-12-30 审计又报 GHSA-q375-c72j-q2hj，8.2.0 及更早的都中，而 8.2.0、8.2.1 另有 GHSA-h4px-73qx-fmc4，所以取 8.2.2）：tar 7.x 每一版都中 12-02 新出的一批公告，而 app-builder-lib 26.18.0、node-gyp 13.1.0 这些最新版仍要 `^7.5.x`。tar 8 是新接口，打包器用到的两处照旧能用：`app-builder-lib/out/util/electronGet.js` 的 `extract({ file, cwd, strip })`（只解 `.tar.gz` 的 Electron 包，我们下的是 `.zip`）和 `out/targets/archive.js` 的 `create({ file, … }, [目录])`（只给 `tar.*` 目标用，我们只出 dmg、zip、nsis、deb）。Linux、Windows 打包时记下的调用是 0 次，打出来的东西前后逐文件一致。换到 8.1.12、换到 8.2.2 时，这两处的写法都各跑了一遍，解出来的文件跟换之前一样。`vendor/orca` 那份跟着从 8.0.2 换到 8.1.12，再到 8.2.2，补丁 `config/patches/tar@8.1.12.patch` 改的还是让 `extract()` 能接在流后面那一段，只有 `package.json` 的入口行跟着新版挪了位置。**有一处坏了但现在走不到**：node-gyp `lib/install.js` 下载 Node 头文件时把 `tar.extract({ strip, cwd, … })` 当可写流接在 `pipeline` 末尾，tar 8 返回的是 Promise，解出来是空目录、不报错。只有生产依赖里有要现编的原生模块、`@electron/rebuild` 叫起 node-gyp 时才走到；现在生产依赖全是纯 JS。**哪天要加原生模块**，先确认 node-gyp 已经跟上 tar 8（或上游打包器已经换到 tar 8），再动这条 overrides。

`get 5` 使用原生 fetch。打包器旧版传入的 got timeout/agent 参数和错误重试结构不能直接沿用。`npm ci` 的 postinstall 为已核实的 `app-builder-lib/out/util/electronGet.js` 应用小范围兼容补丁：

- 仅接入构建下载公共入口，保留原有镜像、校验和缓存/解压流程。
- 每次请求尝试重新建立十分钟截止时间，并保留调用方取消信号和进度回调。
- 标准 `HTTP(S)_PROXY`、`NO_PROXY` 使用 undici，源站和 HTTPS 代理 TLS 证书都验证。旧 `strictSSL:false` 或显式 `rejectUnauthorized:false` 会被中文错误拒绝，没有放行源站或代理证书的例外。
- 5xx 和已知临时 socket 错误重试；身份拒绝、证书错误、主动取消不重试。重试次数和间隔从上游的 3 次、2/4/6 秒（共约 12 秒）放宽到 5 次、10/30/50/70/90 秒（共约 4 分钟）：GitHub 的 504 常常连着几十秒到几分钟，原来的 12 秒挡不住（2026-11 深查 CI-1）。只多等，哪些错误重试没变。
- 仅允许 26.15.3 原始 SHA-256 `3452ca5b9a2f29dd6460f0cc9937be2dc1bbbf36809f410649a015b35a607b48`；补丁重复运行核对完整字节，未知版本或源码拒绝修改。放宽重试之前打过补丁的 node_modules 也认得：原样倒回去必须正好是这个原始指纹，才换成现在的补丁，否则一样拒绝。生产安装省略 devDependencies 时可跳过。

打包要的 Electron 压缩包另有一处：`electron-builder.config.cjs` 的 `electronDownload` 把 `node_modules/electron/checksums.json`（随锁定的 electron 包装进来，npm ci 核对过包的 SHA-512）交给 `@electron/get` 当校验表，见 `scripts/electron-zip-checksums.cjs`。不给校验表时，`@electron/get` 每次打包都现场去 GitHub 拉 `SHASUMS256.txt`，这个文件按设计从不进缓存，压缩包在缓存里也照拉，拉失败还会把缓存里的包当成坏包重下。校验没有关：每个压缩包仍按 SHA-256 核对，对不上就拒收重下。

升级打包器时必须重新核对是否已有正式上游支持，然后删除或更新此补丁及对应测试，不能只放宽指纹。`npm ci --ignore-scripts` 不应用补丁；执行打包前须运行 `node scripts/patch-builder-fetch-compat.cjs`。不支持旧的显式 got agent 对象，不能静默改成直连。

验证包括 meaningful mock、官方冷缓存 Electron 下载/完整校验与目录包、`npm run typecheck`、`npm test`、`audit:production` 和 `audit:ci`。本改动不修改客户端 CLI 下载器或自动更新源，也不能由构建依赖公告推断已安装用户存在会话泄露。

参考：

- [GitHub 公告](https://github.com/advisories/GHSA-ch52-4w7c-c8xp)
- [get 5 官方发布说明](https://github.com/electron/get/releases/tag/v5.0.0)
- [上游 get 5 迁移](https://github.com/electron-userland/electron-builder/commit/4d4ba45d334a0696df92fb71af8a4b168e7d491e)
- [上游 fetch 错误重试适配](https://github.com/electron-userland/electron-builder/commit/c5c4ea138cfe5e17f7d80c0ba1a26bb99799861d)
