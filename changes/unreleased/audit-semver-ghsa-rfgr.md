## 开发

- 依赖安全审计（`audit:production`、`audit:ci`）因 GHSA-rfgr-cjwv-66j6（node-semver 范围解析 ReDoS，中等，
  `>=7.0.0 <7.8.6` 与 `<5.7.3`）变红：electron-updater 6.8.9 和 app-builder-lib 26.15.3 都钉 `semver ~7.7.3`，
  7.7.x 没有修好的版本，`package.json` 的 overrides 加 `"semver@~7.7.3": "7.8.6"`；根目录 7.8.5 和
  tiny-async-pool 底下的 5.7.2 在原范围内升到 7.8.6、5.7.3。没走 `npm audit fix --force`（会把 electron-updater
  降到 6.6.8），放行表照旧是空的。7.7.4 到 7.8.6 只改了范围解析、`inc` 和命令行，electron-updater 用的
  `parse`、`gt`、`lt`、`eq`、`valid`、`prerelease`、`rcompare` 代码没变；锁文件里每一条依赖范围拿新旧两版逐个
  对已装版本判一遍，3.3 万次判断 0 差别。
