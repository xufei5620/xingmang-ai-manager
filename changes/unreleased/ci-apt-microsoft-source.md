## 开发

- Linux CI 装 Chromium 系统库、像客户那样装 deb 之前，先把 runner 镜像自带的
  packages.microsoft.com 软件源挪开（`scripts/ci-apt-set-aside-microsoft-sources.sh`）：它的索引在部分出口
  回 403，`apt-get update` 跟着整个以 100 退出，#2354、#2472 三次尝试都红、一条测试没跑。只挪每个源地址都在
  微软的那几份文件，跟 Ubuntu 源写在一起的不动；`quality.yml`、`package-for-testing.yml`、`publish-release.yml`
  里每一步 `apt-get update` 前都要先挪，`scripts/ci-apt-set-aside-microsoft-sources.test.cjs` 钉住。
