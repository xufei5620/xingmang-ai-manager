## 开发

- 依赖安全审计（`audit:ci`）因 GHSA-p4f5-76q4-ffq7（vite 开发服务器对外监听时可远程执行代码，严重，
  `>=8.0.0 <8.1.7`）变红：锁文件里 vite 8.1.6 升到 8.1.7，`package.json` 的 `^8.1.6` 不动；8.1.7 要
  `rolldown ~1.1.7`，rolldown 和 15 个 `@rolldown/binding-*` 一起从 1.1.5 升到 1.1.7。从根目录锁文件裁出来的
  `canvas-v2/package-lock.json` 同样那几条跟着改。放行表照旧是空的。8.1.7 只换了 rolldown，rolldown 1.1.6、1.1.7
  只改了出错占位模块名的转义、钉住 wasm 运行时和 Rust 依赖；`npm run compile` 新旧各出一遍，`dist`、`dist-canvas`、
  `dist-electron` 逐字节一样。vite 只在开发和构建时用，客户端里没有它。
