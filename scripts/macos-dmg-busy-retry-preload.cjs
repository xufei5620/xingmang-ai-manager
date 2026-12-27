// run-macos-free-build.cjs 用 `node --require` 把它装进 electron-builder 那个进程，别的地方不要引用。
const { installDmgBusyRetry } = require('./macos-dmg-busy-retry.cjs')

installDmgBusyRetry()
