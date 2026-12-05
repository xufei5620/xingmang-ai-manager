## 开发

- 构建依赖审计在 main 上变红（12-05）：glob 新公告 GHSA-c6wh-w8c3-cv3g（中，`<=14.0.5`，`root`/`cwd` 带花括号时绝对路径的
  `ignore` 规则失效）和 minimatch 新公告 GHSA-3924-r96c-gp9w（低，`>=11.0.6 <=11.0.9`，`__proto__` 键绕过共享缓存的计数），
  都只在打包时用的开发依赖里，`audit:production` 本来就是 0。glob 7 没有修好的版本，用它的两处换掉：
  `@electron/asar` 从 3.4.1 换成 4.3.4（`devDependencies` 改 `^4.3.4`，overrides 加 `"@electron/asar": "$@electron/asar"`，
  app-builder-lib 钉的 3.4.1、electron-winstaller 和 @electron/universal 用的 3.x 一起换；4.x 带 glob 14.0.7）；
  electron-winstaller 底下 temp 0.9.4 用的 rimraf 2.6.3 经嵌套 overrides `"temp": { "rimraf": "2.2.8" }` 换成不带 glob 的 2.2.8
  （temp 调的 `rimraf(路径, 选项, 回调)`、`rimraf.sync(路径, 选项)` 2.2.8 都有；我们不打 Squirrel 包，这段平时不加载）。
  minimatch 两条 overrides 从 11.0.9 抬到 11.0.10，顶层那份也是 11.0.10。不动审计规则和放行表。锁文件 538→529 条，新进来
  glob 14.0.7 带的 minipass 7.1.3、path-scurry 3.0.3、lru-cache 11.5.4；新进来和换了版本的包都单核过 npm 源签名，
  asar 4.3.4、glob 14.0.7、minimatch 11.0.10、path-scurry、lru-cache 是各自仓库按 tag 可信发布的，带出处证明。
- 打包前后比过：同一份编好的产物，旧依赖、新依赖各打一次 Linux、Windows 目录包，归档外的文件只差 Windows 主程序里跟着变的
  asar 校验值；`app.asar` 解开后 1381 个文件只差 `package.json` 的 overrides 几行。asar 4 把内容完全一样的文件只存一份
  （几条记录指向同一个位置，读的时候不变），所以归档小了约 34KB、文件头也不同：头部按条目比（键排序、去掉位置）只差
  `package.json`，可执行文件的记录里 `executable` 挪到了 `integrity` 前面。用 Electron 45.4.1 自己的 asar 支持把新归档里
  每个文件读一遍，和旧归档解出来的逐个相同；`scripts/verify-packaged-hardening.cjs` 对两个新目录包都通过。Mac 那半：
  打包时记下的 29 条 minimatch 规则加 Mac 的 `macos-system-proxy-${arch}` 过滤，11.0.9 和 11.0.10 在 darwin、linux、win32 下
  对仓库 1.6 万多个路径判了 224 万次，0 差别（11.0.10 只改了选项对象的复制方式）。asar 4 只有 ESM，脚本里的
  `require('@electron/asar')` 在 Node 22 上照常能用。
