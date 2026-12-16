## 开发

- Windows 上装 Antigravity 命令行，程序核过签名放好以后，加进用户 PATH 这一步失败不再让整次安装算失败（B04，接手 #2375）：
  以前这一步一抛，界面报安装失败，后面替它写设置也跳过了，其实程序已经在了；现在照样算装好、接着写设置，
  星芒打开它本来就走完整路径。没加上的原因只进运行日志（`antigravity.cli.user-path-failed`），没加新字；
  客户自己开的终端里敲 `agy` 可能找不到，要不要在界面上另说一句，等定了字再做。
  `antigravity-cli-installer.ts` 的 `userPath` 多一个 `'failed'`，新加可选 `onUserPathFailed`。
