# 云端容器里干活的手册

给在 Claude Code 云端容器（Linux，每个线程一个，用完就没）里开发的 agent 看。开工前读第 1 节，其余的碰到了再翻。

这些经验以前只记在云端项目的记忆里，别的线程开工时读不到，Claude·win 和本地会话更读不到，所以每个新线程都要重摸一遍。2026-11-11 把它们重新核了一遍搬到这里。

每一条后面都写了是哪天验的。**「11-11 验」是 2026-11-11 在容器里实际跑过的；「沿用」是以前某个线程记下的、这次没重演的，照做前先自己试一下。** 容器镜像会变，发现哪条对不上了，随手在自己的 PR 里改掉（见第 9 节）。

---

## 1. 开工三步

新开的容器里没有装好的依赖。不装就跑，`npm run typecheck` 会报 `TS2688: Cannot find type definition file for 'vite/client'` 这一类错，不是代码问题。

```bash
npm ci --registry=https://registry.npmjs.org/    # 约 10 秒
node scripts/ci-ensure-electron-binary.cjs       # 约 6 秒；Electron 43 起 npm ci 不带二进制，要单独装
npm run selfcheck                                # 提 PR 前的四道自查，一条命令跑完
```

（11-11 验：Node 22.23.4、npm 10.9.9、4 核；两条安装命令都一次成功。）

`npm run selfcheck` 做的事：

- 照 PR 模板「自查」一节的顺序跑 `npm run typecheck`、`npm test`、`npm run check:v2`、`npm run test:v2`。哪道红了也接着跑后面的，最后一起报。
- 容器里那份浏览器它自己认（见第 2 节），不用再手设变量。
- 结尾打印一段汇总，原样贴进 PR 的「自查」一节。没过的那道会写明完整输出存在哪个文件。
- 依赖或 Electron 没装时它一道都不跑，把上面两条命令打出来。它不替你装：`npm ci` 会先删掉 `node_modules`，有的工作目录里那是别处链过来的（见第 3 节）。

四道合起来要几十分钟，大头是 `npm test` 的 vitest 段和 `npm run test:v2` 的浏览器段。只想重跑某一道，直接敲那一条命令。

### 1.1 编译客户端前预编译 Orca 工作台（`dist-orca/main`）

`npm run typecheck`、`npm test`、`npm run selfcheck` 不需要 `dist-orca/main`；但执行 `npm run compile`、`npm run verify:app` 或打包命令时会先校验它，缺失且当前为 Node 22 时会报错并给出重编指令。编好一次后，只要不改 `vendor/orca` 源码，切回 Node 22 执行 `npm run compile` 会按输入指纹自动复用：

- **macOS / Linux 本机（先切到 Node 24，如 `nvm use 24`）**：

  ```bash
  (cd vendor/orca && npx --yes pnpm@12.18.0 install --frozen-lockfile --ignore-scripts) && npm_config_user_agent="pnpm/12.18.0 npm/? node/$(node -v)" node scripts/build-orca-workbench.cjs
  ```

- **Windows PowerShell（先切到 Node 24，如 `nvm use 24` / `fnm use 24`）**：

  ```powershell
  Push-Location vendor/orca; npx --yes pnpm@12.18.0 install --frozen-lockfile --ignore-scripts; Pop-Location; $env:npm_config_user_agent = "pnpm/12.18.0"; node scripts/build-orca-workbench.cjs; Remove-Item Env:npm_config_user_agent
  ```

- **云端 Linux 容器（镜像通常仅带 Node 22）**：沿用第 5 节的官方源签名校验下载一套临时 Node 24 到 `/tmp/node24`，用它完成预编译后再切回容器默认 Node 22 即可（以下载官方最新 v24.x 为例，构建流程已在 CI `ubuntu-24.04` Node 24 `vendor-orca-build` 验过，本节临时下载段沿用第 5 节公式、待在容器里跑 `npm run compile` 时实测）：

  ```bash
  mkdir -p /tmp/node24 && cd /tmp/node24
  curl -fsSLO https://raw.githubusercontent.com/nodejs/release-keys/main/gpg/pubring.kbx
  curl -fsSLO https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt.asc
  gpgv --keyring ./pubring.kbx SHASUMS256.txt.asc
  NODE24_TARBALL=$(awk '/linux-x64\.tar\.xz$/ { print $2; exit }' SHASUMS256.txt.asc)
  curl -fsSLO "https://nodejs.org/dist/latest-v24.x/$NODE24_TARBALL"
  grep " $NODE24_TARBALL\$" SHASUMS256.txt.asc | sha256sum -c -
  tar -xJf "$NODE24_TARBALL" -C /tmp/node24 --strip-components=1
  cd -
  PATH="/tmp/node24/bin:$PATH" bash -lc '(cd vendor/orca && npx --yes pnpm@12.18.0 install --frozen-lockfile --ignore-scripts) && npm_config_user_agent="pnpm/12.18.0 npm/? node/$(node -v)" node scripts/build-orca-workbench.cjs'
  node scripts/ensure-orca-workbench.cjs   # 回到容器默认 Node 22 核对输出「复用最新的 dist-orca/main」
  ```

  已装过 `vendor/orca/node_modules` 时，也可用默认 Node 22 运行 `XINGMANG_ORCA_NODE=/tmp/node24/bin/node npm_config_user_agent=pnpm/12.18.0 node scripts/ensure-orca-workbench.cjs`。

## 2. 浏览器套件

容器预装的 Chromium 和仓库的 `@playwright/test` 要的版本对不上：`@playwright/test` 1.62.0 要 `chromium-1234`，容器里装的是 `chromium-1243`（11-11 验）。直接跑会报 `Executable doesn't exist`。这是环境问题不是回归，但也不算跑过。

- 用 `npm run selfcheck` 就不用管：Playwright 自己那份不在、`$PLAYWRIGHT_BROWSERS_PATH/chromium` 在时，它替这一次运行设上 `XINGMANG_E2E_CHROMIUM`。
- 单跑某一道或某一条用例时自己设：

  ```bash
  XINGMANG_E2E_CHROMIUM=/opt/pw-browsers/chromium npm run test:v2
  XINGMANG_E2E_CHROMIUM=/opt/pw-browsers/chromium node --test --test-name-pattern=<用例名> <套件文件>
  ```

- `/opt/pw-browsers/chromium` 是容器自己放的链接，指向当前那个带版本号的目录（11-11 验）。**不要把带版本号的路径写进脚本或存好的指令里**，镜像一换就过期。
- 不要跑 `npx playwright install`（容器设了 `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`），也不要自己在 `/opt/pw-browsers` 下造软链去凑版本号。
- 不要为了让它过而改测试。门槛和别处一样：0 失败。
- **11-24 的容器带的是 Chrome for Testing 158.0.8127.36，有三条浏览器用例在 main（`69455f4`）上同样红**，不是改动弄的：`e2e/maintenance-layout.test.mjs` 的 `Maintenance actions use the content column and wrap at narrow widths` 和 `src/renderer-v2/testing/app-check.mjs` 的 `full App preserves the fixed desktop columns…`（都是取到的对齐值是 `flow-start`、断言要 `flex-start`），以及 app-check 的 `a video opened from the library is laid out at its own shape…`（放视频时页面崩了，`Target crashed`）。拿 main 的 worktree 单跑同样三条红就是这个环境问题，PR 里注明、以 CI 上 Playwright 自己那份 Chromium 的结果为准；别的用例红照旧当回归查。12-03 的容器还是这一版，这三条照样红、红法一样；12-05 的容器换成 158.0.8127.88，main（`00112db`）上单跑这三条还是一样红。
- **12-13 的容器（158.0.8127.88）上，`src/renderer-v2/features/auth/browser-check.mjs` 的 `Esc pressed while a login is pending keeps the dialog…` 时红时绿**，红在「焦点已经离开登录框」那句（实际 `true`）。main（`94ba50a`）的 worktree 单跑 15 次红 10 次，不是改动弄的。原因已核：点「登录」后按钮变灰，Chromium 要等下一次重绘才把焦点从这个灰掉的按钮上挪走，用例紧接着去读焦点时有时还没重绘（同一页面等两帧再读，12 次都已落在页面上）。真红假红的分法：拿 main 的 worktree 单跑这一条，红在同一句就是这个；CI 上 Playwright 自己那份 Chromium 没记过这条。
- **12-15 的容器（同一版 Chromium）上，`src/renderer-v2/testing/app-check.mjs` 的 `a rail icon names itself beside the rail, so moving down to the next icon clicks that icon` 也时红时绿**，红在「the tip sits beside the rail (58 / 60)」或「(59.75… / 60)」（推测是提示框还在滑进来时就量了位置，没核）。main（`e22618a`）上单跑 4 次红 2 次，不是改动弄的；分法同上，拿 main 单跑这一条，红在同一句就是这个。

## 3. 跑测试时别踩的

- **浏览器套件跑着的时候，别在同一个工作目录里合 main 或改文件。** vite 夹具会读到改了一半的文件，冒出和改动无关的红。要边跑边干别的，另开一个工作目录：`git worktree add --detach <临时目录> <提交>`，在那里重新 `npm ci`（Electron 的下载缓存共用，不用重下）。（沿用 10-26）
- **在新开的 worktree 里把主目录的 `node_modules` 软链过来省安装，有两个坑。**（沿用 11-09；`.gitignore` 那一行 11-11 验）
  1. 根 `.gitignore` 写的是 `node_modules/`（带斜杠），只挡目录、不挡软链，`git add -A` 会把这个链接提交进去。先往 `.git/info/exclude` 加一行 `/node_modules`，提交前 `git show --stat` 扫一眼。已经提交进去的那个提交别再挑回（`cherry-pick`、`merge`）主目录：git 会把主目录里真的 `node_modules` 删掉，换成一个指向它自己的坏链接，整个依赖就没了（11-11 踩过）。要挑，先在 worktree 里 `git rm --cached node_modules` 补一个提交，再连它一起挑；挑的时候加 `-n`、事后再 `git reset -- node_modules` 来不及，目录在挑的那一下就删了。真删了：从另一个装好的 worktree 把 `node_modules` 搬回来（锁文件一样才行），不然重新 `npm ci`。
  2. `tooling/legacy-renderer/node_modules` 也要链（它是 npm workspace，装着 React 18 的类型）。漏了 `npm run typecheck` 会在 legacy 的 `src/components/ui/*` 报一串类型错，不是代码问题。
  3. 链过来的依赖在 `npm test` 里会让 `scripts/renderer-single-copy.test.cjs` 红两条（`the root dev server resolves the shared packages…`、`every browser fixture server resolves the shared packages…`），报 `react resolved to <主目录>/node_modules/react/index.js`：这两条要求 React 从本目录那份解析，链接解析到了主目录，也不是代码问题。要四道全绿的结论，回主目录（或真装过依赖的目录）重跑 `npm test`。（11-21）
- **改界面字，`npm run selfcheck` 过了还要另跑一次 `npm run test:ui`**（11-21 踩过，#2063）。四道自查不含它，CI 的 linux-test 跑。`e2e/` 下除 `v2-business`、`v2-local-avatar`、`announcement-native-visual`、`canvas-close` 以外的 `*-fixture.tsx` 渲染的都是冻结的旧界面（`src/components/`、`src/App`），断言的是旧界面的字：改新界面的字时别跟着改这些用例，旧界面那边的字照旧。命令是 `XINGMANG_E2E_CHROMIUM=/opt/pw-browsers/chromium npm run test:ui`，两三分钟。
- **`e2e/panels-overlays.test.mjs` 带 `--test-name-pattern` 只跑几条时，用例都过了进程也不退出**（12-27 验，挑哪条都这样，原因没查；整份跑会正常退出，约三分钟）。外面套 `timeout 60`，看日志里的 `ok` / `not ok`，不看退出码。
- **别用 `pkill -f <脚本名>` 收拾卡住的命令。** 命令行里带这串字的 shell 自己也会被杀掉。用进程号杀。（沿用 10-03）
- **停 `npm run selfcheck` 要停 `scripts/self-check.cjs` 那个进程，停外面那层没用**（11-21 踩过）。后台命令到时被收掉、或者杀掉 `npm run selfcheck` 那一层，里面的 `node scripts/self-check.cjs` 照样跑完四道，还往原来那个日志文件里写；这时再开一遍，两遍的输出搅在同一个文件里，汇总看不出是哪一遍的，三遍同时跑浏览器套件还冒出过跟改动无关的红（`ui/browser-check.mjs` 那条 busy Dialog 就这样红过一次，单跑是绿的）。重开之前先 `pgrep -fa scripts/self-check.cjs` 看有没有剩下的，按进程号杀掉它和它下面的 `vitest`、`node --test`。后台跑要给够时间：四道一遍在 4 核容器里一个多小时，后台命令的时限给满两小时，不然跑到第四道就被收掉。
- **要截整个新界面（首页、工具卡、错误框）**（11-21 验）：`src/renderer-v2/testing/app.html` 渲染的是完整的 `App`（首页也在），`app-check.mjs` 用的就是它。在草稿目录写个 Playwright 脚本，照 `app-check.mjs` 的 `before` 用 `e2e/harness.mjs` 的 `createFixtureServer` 起服务、打开 `…/src/renderer-v2/testing/app.html?<夹具参数>`，参数的意思在 `app-fixture.tsx` 里找 `query.get` / `query.has`。比上一条临时造夹具省事，要的状态夹具里没有，就给 `app-fixture.tsx` 加一个参数，连同一条用例一起提交。暗色要在地址上加 `&theme=dark`：夹具的主题读的是这个参数，Playwright 的 `colorScheme: 'dark'` 不管用，截出来照样是亮的（11-26 踩过）。
- **`npm test` 那三段是 `&&` 串起来的：`test:vitest` 红了，后面的 `test:scripts`、`test:browser` 根本没跑**（12-03 踩过）。`npm run selfcheck` 的汇总只打 vitest 那两行，看着像整道只红一条，其实后两段一条没跑。修好 vitest 那条以后，单独补跑 `npm run test:scripts` 和 `XINGMANG_E2E_CHROMIUM=/opt/pw-browsers/chromium npm run test:browser`（一共十分钟上下），两段结尾的汇总行都贴进 PR。
- **`npm test` 和 `npm run test:v2` 可以在同一个目录里同时后台跑**，没冒过假红。（沿用 11-09）
- **两个工作目录同时跑自查，别让两边同时跑到 `test:scripts`**（12-02 踩过）。`scripts/ci-install-chromium-deps.test.cjs` 的替身进程叫 `xmfakeaptget`，被测脚本和用例收尾都按这个名字全机找、全机杀，不分是哪一遍起的。两遍前后脚起跑，一边把另一边的替身杀了，另一边那条 `without the leftover cleanup the retry fails on the lock, as #695 did` 就红（期望退出码 1、实际 0），`npm test` 停在这里，后面的 `test:browser` 不跑。等另一边过了这一段，在红的那个目录单独重跑 `npm test`，是绿的。要并行跑，第二遍晚十分钟再起：`test:scripts` 排在 `test:vitest` 后面，那两条用例一共五秒上下。容器 4 核，同时跑两遍自查负载就满了，别开第三遍。
- **容器里没有 zsh**（11-11 验），`electron/macos-platform.test.ts` 里真跑 zsh 的那批用例会自动跳过，不算失败。想让它们在容器里真跑，`apt-get install -y zsh`。（沿用 11-10）
- **只在 Mac 上跑的用例（`it.runIf(process.platform === 'darwin')`）可以先在容器里粗跑一遍**（11-19 验）。写一个 setup 文件，里面只有 `Object.defineProperty(process, 'platform', { value: 'darwin' })`；再写一个 vitest 配置，`root` 指向仓库、`include` 列要跑的测试文件、`setupFiles` 指向它。两个文件都放仓库外面（草稿目录），配置里别 `import 'vitest/config'`（仓库外解析不到），直接 `export default ({ root, test: { … } })`，再 `npx vitest run --config <那个配置>`。`electron/macos-grok.test.ts`、`tool-installation.test.ts`、`macos-codex.test.ts` 这样跑 134 条全过。它只对注入了假 `codesign` 的用例有意义，真去调 `/usr/bin/codesign`、`open` 的过不了也不该当真；结论以 PR 上 Mac 作业为准，PR 里写明是这样跑的。
- **首页卡片要配图时，现成的夹具截不到**（11-19 验）。`scripts/audit/v2-page-screenshot.mjs` 只收 `e2e/` 下的 `*-fixture.html`，而 `e2e/v2-business-fixture` 只渲染业务页，不渲染首页。临时在 `e2e/` 下放一对 `*-fixture.html` / `.tsx`：照 `src/renderer-v2/main.tsx` 引那几份样式（再加 `business.css`），用 `Shell` 包 `Home`，假数据照 `Home.test.tsx` 的 `render()` 写，`api` 用一个所有方法都回 `null` 的 `Proxy`。截完把这对文件删掉，别提交。
- **往项目共享文件夹（`/mnt/project-files/`）放 PNG，文件会被改**（12-01 验）。把仓库的 `build/dmg-background.png`（55628 字节）拷进去，十几秒后再读是 61398 字节：图像数据原样，多了一个 5758 字节的 `caBX` 块（C2PA 内容凭证），SHA-256 对不上。给 yoyo 看的截图不受影响；要跟仓库逐字节一致的图（下载页的图、安装包图标这类上线前要比哈希的）先 `zip -X` 打包再放，zip 和解压出来的文件哈希都不变（同一次验的）。11-14 记过 `.ico`、`.html`、`.css` 也不会被改，这次没重试。
- **容器里 apt 装完包就把下载的 .deb 删掉**：容器是 Docker 镜像，带着 `/etc/apt/apt.conf.d/docker-clean`（12-01 验：文件在）。要在容器里演 CI 那套「把 .deb 存进缓存」（`scripts/ci-install-chromium-deps.sh`），先把这个文件临时挪开，演完放回；GitHub 的 runner 是虚拟机，没有它（沿用 10-26，没重演）。
- **容器里你是 root**（11-11 验）。Linux 版客户端拒绝以 root 启动，真开客户端要先处理这个（见第 7 节）。
- **`electron/codexhost-host.test.ts` 在 root 下红 8 条是容器的事**（12-25 验）。报「CodexHost 仅允许在普通用户权限下运行」，不是回归。换普通用户单跑这一个文件就全过：`mkdir -p /tmp/nb && chown nobody /tmp/nb && HOME=/tmp/nb TMPDIR=/tmp/nb setpriv --reuid=65534 --regid=65534 --clear-groups npx vitest run electron/codexhost-host.test.ts --configLoader runner --testTimeout=30000`。
- **`electron/native-chat/claude/` 的用例在 root 下红 5 条也是容器的事**（12-26 验）。root 下 Claude 不给「完全访问」这一档。照上一条换成 nobody 跑整个 `electron/native-chat`，全过。`electron/recovery-account.test.ts` 和 `electron/code-workbench/git-changes.test.ts` 各有 1 条同样只在 root 下红（12-27 验）。
- **改首页对话要用真工具对一遍**（12-26 验）。假工具跟真的常常不一样：真 Codex 的批准请求多带几项、配置目录不存在就直接退出，都是真跑才发现的。装法和命令写在 `electron/native-chat/real-tools.test.ts` 开头，模型是本机假的，不连账号站。三个坑：也要用普通用户跑；`node` 要拷进工具目录，不然先找到容器自带的旧 Claude Code，型号对不上；工具要装推荐版本（`docs/CLI-VERIFIED-VERSIONS.md`）。
- **容器自带的 Claude Code（`/opt/node22/bin/claude`）以前让 `npm test` 红 29 条装工具的用例，已修**（11-18 验）：`electron/system-service.{certificate-trust,disk-space,download-stall,install-cancel}.test.ts` 的夹具现在把 PATH 换成夹具自己的目录，不再读容器的 PATH。直接跑 `npm test` / `npm run selfcheck` 就是 0 失败，不用再把那份挪出 PATH。自己写装 CLI 的用例时照同样写，见 `docs/TEST-BASELINE.md`「装命令行工具的用例：夹具要连 PATH 一起换掉」。

- **另开的工作目录要链两份依赖**：根目录的 `node_modules` 和 `tooling/legacy-renderer/node_modules`（12-26 验）。少后一份，旧界面的用例全红。链接过来的依赖，浏览器夹具取不到字体（Vite 只放行本目录下的文件），控制台报 `outside of Vite serving allow list`，不影响操作类用例，看画面要回真装过依赖的目录。

## 4. Electron 二进制装不上时

11-11 `node scripts/ci-ensure-electron-binary.cjs` 一次成功。它以前在容器里经代理失败过（报 undici 的 `AssertionError: assert(!this.paused)`，重试也一样）。再碰到时，用 curl 把压缩包下到 Electron 的缓存里，再让安装脚本接着装（沿用 10-03，11-11 没重演；11-21 又报了两次，脚本自己的第 3 次重试成功，先等它重试完再走下面这条）：

```bash
V=$(node -p "require('./node_modules/electron/package.json').version")
URL_DIR=https://github.com/electron/electron/releases/download/v$V
H=$(printf %s "$URL_DIR" | sha256sum | cut -d' ' -f1)
mkdir -p ~/.cache/electron/$H
curl -fL -o ~/.cache/electron/$H/electron-v$V-linux-x64.zip "$URL_DIR/electron-v$V-linux-x64.zip"
node node_modules/electron/install.js
```

缓存子目录名是「下载目录网址」的 sha256。安装脚本照常按包里的校验和核对后才解压，这条退路没有绕过校验。

**在容器里打 Windows 目录包**（比对打包前后的文件清单时用，11-20 验）：`npm run compile` 之后，
`XINGMANG_LOCAL_BUILD=1 CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --config electron-builder.config.cjs --win --x64 --dir --publish never`
能出 `release/win-unpacked`，不用装 wine。打包器自己下 win32 压缩包时经代理断在一成多（同一个 `assert(!this.paused)`），
照上面的办法把 `electron-v$V-win32-x64.zip` 用 curl 下进同一个缓存目录再打，打包器照样按 `checksums.json` 核对。
Linux 目录包把 `--win` 换成 `--linux dir`、加 `XINGMANG_LINUX_PACKAGE=1`。Mac 包不在容器里打（项目规矩）。

**抬只在打包时用的依赖（比如 overrides 里的 minimatch）时怎么比打包前后**（12-02 验）：
- 改完 `package.json` 的 overrides 版本号，`npm install --package-lock-only` 可能留着某一份旧的嵌套副本不换（12-02 抬 minimatch 时 `node_modules/app-builder-lib/node_modules/minimatch` 一直是旧版，`npm update` 也不动，`audit:ci` 照样红）。从锁文件里删掉那一条再跑一次 `npm install --package-lock-only`，它就按新版本重新放；改完用 `npm ls <包> --package-lock-only` 看每份都对。
- 先 `npm run compile` 一次，旧依赖、新依赖各 `npm ci` 一遍，用同一份编好的产物各打一次 Linux、Windows 目录包（`XINGMANG_OUTPUT_DIR` 分开放），逐文件比 SHA-256，`resources/app.asar` 用 `@electron/asar` 的 `extractAll` 解开再比。正常只差包里 `package.json` 的 overrides 那几行，以及 Windows 主程序里跟着变的 asar 校验值。
- Mac 那半：打包时 `NODE_OPTIONS=--require <记录脚本>` 把 electron-builder 每次 `new Minimatch(规则, 选项)` 记下来，再加上 Mac 自己的 `extraResources` 过滤（`macos-system-proxy-${arch}` 展开成 arm64、x64），拿新旧两版在 `platform` 为 darwin、linux、win32 下对仓库里的全部路径各判一遍（目录另判 `partial`），结果一条不差才算。12-02 抬到 11.0.9 时 32 条规则、2 万多个路径、394 万次判断 0 差别。
- 换的是大版本、接口变了的（12-02 tar 7→8）：同样用 `NODE_OPTIONS=--require <记录脚本>` 把 `require('tar')` 拿到的导出函数包一层，打 Linux、Windows 目录包时记下每次调用；12-02 两边都是 0 次（只在 app-builder-lib 加载时引进来，没调用）。`npx` 起的 npm 自己也会加载它随带的那份 tar（`/opt/node22/lib/node_modules/npm/...`），那几行跟打包无关。再拿新旧两版把打包器源码里实际写的调用原样跑一遍，确认用得到的那几处行为一样。
- 只想换某个包底下的一个依赖时，overrides 写嵌套的 `"temp": { "rimraf": "2.2.8" }`，别写按版本的 `"rimraf@~2.6.2": "2.2.8"`（12-05 验）：按版本那种写法 `npm install --package-lock-only` 时先是原样留着旧版，删掉锁文件里 temp、rimraf 两条再跑，换是换了，`npm ls` 却报 `invalid`。嵌套写法删掉那两条再跑一次，`npm ls` 显示 `overridden` 才算对。
- 只是把几份副本换成同一个补丁版、各家原来的范围不变时（12-16 semver 7.7.4、7.8.5 → 7.8.6），别跑 `npm install --package-lock-only` 重算整份锁文件：容器里的 npm 10.9 会顺手改二十来条无关的 `peer` 标记（main 上原样跑一遍也是这样），还会在 @electron/get、node-abi 等底下另放新的嵌套副本而不升根目录那份。直接改锁文件里那几条的 `version`、`resolved`、`integrity`（integrity 跟 `https://registry.npmjs.org/<包>/<版本>` 返回的 `dist.integrity` 对上，再拿下回来的包算一遍 sha512 核），然后 `npm ci` 装得上、`npm ls <包> --package-lock-only --all` 没有 `invalid`、再跑一次 `npm install --package-lock-only` 除了那些 `peer` 标记不改任何版本，就算对。按版本写的 overrides（`"semver@~7.7.3": "7.8.6"`）这回 `npm ls` 显示 `overridden`，跟上一条 rimraf 那次不一样，写完照样要看。
- 照上一条手改时，新版本把自己的依赖钉在更高的补丁版上，那些依赖要跟着一起改（12-16 vite 8.1.6 → 8.1.7：它要 `rolldown ~1.1.7`，rolldown 又把 15 个 `@rolldown/binding-*` 钉成同一个版本，wasm32-wasi 那个的 `@napi-rs/wasm-runtime` 从 `^1.1.6` 改成写死 `1.1.6`）。先拿 `https://registry.npmjs.org/<包>/<新旧版本>` 两份比 `dependencies`、`optionalDependencies`、`peerDependencies`、`os`、`cpu`、`engines` 这些字段，变了的照新版本写进锁文件那一条。改到画布用的包（vite、react 这类，`canvas-v2/package.json` 里有的）时，`canvas-v2/package-lock.json` 里同样那几条也要改成一样，不然 `scripts/verify-canvas-provenance.test.cjs` 红；它只核 `version`、`resolved`、`integrity` 跟根目录一致。换构建工具（vite、rolldown）后 `npm run compile` 新旧各出一遍比 `dist`、`dist-canvas`、`dist-electron`：12-16 那次逐字节一样，只有 `dist-sourcemaps` 里资源占位名（`__VITE_ASSET__…`，每次构建都不同）和第三方声明里的两行版本号不同。
- 换 `@electron/asar` 这种自己写归档的包（12-05 3.4.1→4.3.4）：4.x 把内容一样的文件只存一份（几条记录指向同一个 offset），所以解开后逐文件一样，归档本身却变小、文件头也不同，光比 SHA-256 会以为变了很多。这样比：解开逐文件比；文件头逐条比，把键排好序、去掉 `offset`，正常只差 `package.json`；再用 `ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron <脚本>` 经 Electron 自己的 asar 支持把新归档里每个文件读一遍，跟旧归档解出来的比；最后对新目录包跑 `node scripts/verify-packaged-hardening.cjs <目录>`。
- asar 4 只有 ESM，`exports` 里没有 `main`：脚本里 `require('@electron/asar')` 在 Node 22 上照常能用，按绝对目录 `require('/…/node_modules/@electron/asar')` 会报找不到模块，草稿脚本在仓库外跑时用 `require('node:module').createRequire('<仓库>/x.js')('@electron/asar')`。

## 5. 容器能连哪些网站

出网都经过一个代理，只放行一部分主机。（下表 11-11 用 `curl -I` 各试过一次，12-01 又试了一遍，两次一样的不另标）

| 能连 | 连不上 |
|---|---|
| `registry.npmjs.org`（npm 官方源） | `registry.npmmirror.com`（国内 npm 镜像） |
| `github.com` 的克隆和发布包下载 | `cdn.jsdelivr.net` |
| `raw.githubusercontent.com` | `xm.solov.cc`（星芒的账号和中转站点）、`dl.solov.cc`（下载注册页，12-01） |
| `api.github.com` 上本仓库的接口 | `github.com`、`api.github.com` 上别的仓库的网页和接口（回 403，12-01） |
| `nodejs.org/dist` | `persistent.oaistatic.com`（Codex 桌面端的官方下载站，12-01） |
| `storage.googleapis.com` | `sentry.io`、`x.ai`（12-01） |

- 连不上生产站点正好：自动化测试本来就不许对它发真实请求，一律 mock（`AGENTS.md` 第 1 节）。**星芒自己的站点（`*.solov.cc`）不用再从容器去试连不连得上**，照表里写的当连不上就行；万一哪天镜像放开了，试的那一下就真发到线上了。
- 历史账号站 `api.solov.cc` 和更新服务器以前记的也是连不上（沿用 10-27），照上一条没去试。`claude.com`、`www.anthropic.com` 10-26 记的是连不上，12-01 试是能连的。
- 想在容器里真跑仓库里某段下载代码，Node 自带的 `fetch` 默认不走代理，要加 `NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt`。主进程的单个模块先用 esbuild 打成一个文件再跑：`npx esbuild electron/<模块>.ts --bundle --platform=node --format=cjs --external:electron --outfile=<草稿目录>/x.cjs`。（沿用 10-27；12-01 只核了 esbuild 还在 `node_modules/.bin/` 里）
- Node 官方包的签名容器里能验（12-01 验，容器自带 `gpgv`）：`curl -fsSO https://raw.githubusercontent.com/nodejs/release-keys/main/gpg/pubring.kbx`，`curl -fsSO https://nodejs.org/dist/<版本>/SHASUMS256.txt.asc`，再 `gpgv --keyring ./pubring.kbx SHASUMS256.txt.asc`，看到 `Good signature` 才信里面的哈希。抬代装的 Node 版本时用。
- `npm audit signatures` 在容器里报 `Failed to download`（12-01 验）：它先去 `tuf-repo-cdn.sigstore.dev` 取 sigstore 的根数据，代理回 403。只核某一个包的 npm 源签名能绕开它：`https://registry.npmjs.org/-/npm/v1/keys` 能连，取 `https://registry.npmjs.org/<包>/<版本>` 里 `dist.signatures` 的 `sig`，按 keyid 找到公钥（base64 的 SPKI DER），用 Node 的 `crypto.verify('sha256', Buffer.from('<包>@<版本>:<dist.integrity>'), 公钥, sig)` 验，得 `true` 才算（12-01 用 cross-spawn 7.1.2 验过）。依赖修复时用来确认新版本确实是 npm 源签过的；带出处证明（provenance）的包，出处那一半在容器里验不了。
- Grok 的 Windows 包、xAI stable 版本号不用走 `x.ai`：同一份在 `storage.googleapis.com/grok-build-public-artifacts/cli/` 下（`stable`、`grok-<版本>-windows-x86_64.exe`、`…-aarch64.exe`），容器能下（12-14 验）。拿到 exe 只能读里面的字符串：容器里装得上 `wine64`，但一跑就 `free(): invalid pointer` 退出，Windows 上的行为借 `windows-latest` 跑一次性探测工作流（`docs/COLLABORATION.md` §3）。
- 代理的说明在容器的 `/root/.ccr/README.md`，连不上时先看它，不要关掉证书校验。

## 6. 看 CI

- **CI 测的不是你推上去的那个提交，是它和 main 试合出来的树。** `quality.yml` 挂在 `pull_request` 上（11-11 验）。分支落后 main 时，CI 可能红在你根本没改的文件上。最省事的识别办法：把报错栈里的行号拿去和本地文件对，对不上就是落后了。先 `git fetch origin main` 看落后多少，合进来，四道在合并后的树上重跑，再推。别把「同一个失败最多重跑一次」的额度花在这上面。（沿用 09-19）
- **PR 有合并冲突时，CI 根本不会触发**，也不留任何记录，看起来像 GitHub 排队慢。推完两三分钟还没看到 `quality` 运行，先看 PR 是不是有冲突，有就合 main 解掉再推。不要推空提交去催。（沿用 09-19）
- **CI 跑着的时候 PR 才变成有冲突的，也没有任何提醒**：这一轮照样跑完、全绿，但开着的自动合并不会合，看起来像「绿了却卡着」。#1774 就是这样（11-11）：等 CI 的两个小时里，main 上另一个 PR 也往 `package.json` 的 `posttest:scripts` 加了一条脚本测试，那是一整行，两边各加一条就撞。绿了没合，先看 PR 的 `mergeable_state` 是不是 `dirty`；是就合 main、两边加的都留下、重跑快的几道再推。加了 `scripts/*.test.cjs` 的 PR 尤其留意。
- **`test` 和 `quality-gate` 红只是转述。** 这两个作业自己不跑测试，只读前面各作业的结果（`quality.yml` 里的 `JOB_RESULTS`，12-01 验）；先找真正红的那个作业，这两个不用单独查。看到 `quality-gate` 红还要核对它是哪个提交上的，旧提交上的红不算现在这个 PR 头的结果（沿用 09 月）。
- **`quality` 运行偶尔停在 queued、一个作业都没派出来，等多久都不会动。** 跟没冲突、没被取消是两回事：运行在列表里、`jobs` 是空的，后来推的别的 PR 都照常跑。这时取消回 409「has not been queued yet」，重跑回 403「already running」，两条路都走不通。办法只有往分支上推一个真改动（合进 main 的新提交，或者把这次踩到的坑补进文档），新的那次照常派作业；不要推空提交，也不要关了 PR 再开。#1806 碰到过，推完 1 小时还是这样，靠补这一条重新推起来的。（11-12）
- **GitHub 上的东西用 `gh api` 读**（12-01 验）。12-01 这个容器里已经没有 GitHub 工具（`mcp__github__*`）了，只有 `gh`，而且只有走 REST 的 `gh api` 能用；`gh pr` 这类走 GraphQL 的会被拒（试的是 `gh pr list`），报错里写着该换成哪条 `gh api`。常用的几条（`<仓库>` 是 `xufei5620/xingmang-ai-manager`）：
  - 某个提交上各检查的结果：`gh api "repos/<仓库>/commits/<提交>/check-runs?per_page=100"`。
  - 一次运行里的作业：`gh api "repos/<仓库>/actions/runs/<运行号>/jobs?filter=all&per_page=100"`。带 `filter=all` 才连重跑前的那几次一起列出来。
  - 作业日志：`gh api repos/<仓库>/actions/jobs/<作业号>/logs`，整份都给（一份 linux-test 的日志 11494 行，一行没少）。存成文件再搜，按 `FAIL`、`not ok` 找。
  - 作业结论是 `cancelled`、不是 `failure`，多半是整步卡死被作业时限收掉：`gh api repos/<仓库>/actions/jobs/<作业号> --jq '.steps'` 看停在哪一步。这种作业的日志以前记过取不到（回 404，沿用 09-19，没重演）。

  别的线程的容器要是还有 GitHub 工具：`get_job_logs` 要加 `return_content: true`（它给的下载链接被代理拦），而且最多只回最后 5000 行，`macos-test` 这种更长的日志前半段取不到（沿用 10-05、10-06）。
- **Actions 运行产物（artifact）容器里下不了。** 下载链接在 `productionresultssa*.blob.core.windows.net`，代理拒连；`gh api repos/<仓库>/actions/artifacts/<产物号>/zip` 也是跳到那里，一样拿不到（12-01 验）。产物有哪些、多大能列出来：`gh api repos/<仓库>/actions/runs/<运行号>/artifacts`。要把产物交给人，就给运行页上那个 artifact 的链接（`https://github.com/<仓库>/actions/runs/<运行号>/artifacts/<产物号>`），对方登录 GitHub 才能下；哈希从作业日志里取。（11-18）
- **只在 Windows 上跑的用例（`it.runIf(process.platform === 'win32')`）容器里跑不到。** 想确认它在 CI 上真跑了，看 Windows 作业日志里那个测试文件的那一行，形如 `✓ legacy electron/xxx.test.ts (9 tests | 2 skipped)`，拿跳过数对一下。（沿用 10-06）

## 7. 在容器里真开客户端走一遍

**直接用 `npm run verify:app`**（11-17 验：编译完一条命令，登录加走完侧栏 13 页 16 秒）。它起的是 `npm run compile` 编出来的真客户端，不是浏览器夹具：

```bash
npm run compile                                   # 改了代码就要重编，它不替你编（首次缺 dist-orca/main 见第 1.1 节）
npm run verify:app                                # 侧栏每一页截一张（画布除外）
npm run verify:app -- settings tap:网络连接 shot:网络连接 "expect:重开星芒后生效，不会切换账号。"
npm run verify:app -- --account api --theme dark account:keys
npm run verify:app -- --help                      # 全部选项和步骤写法
```

- 没有图形界面时它自己套 `xvfb-run -a` 再跑一遍，不用手写。
- 账号站（星芒账号、历史账号，两条线路都在）是 `e2e/verify-app-fixture.cjs` 里的假接口，余额用 `--balance` 调；别的网站一律不连，CLI 的更新检测会报「连不上」，这是故意的。假接口没答的请求列在报告里，那一屏显示「读不到」是夹具缺路由，不是产品的毛病。
- 每到一页（或 `shot:`、`look:`）存一张 `NN-名字.png` 和同名 `.txt`。`.txt` 是整页的字，滚出屏幕的部分也在，核字用它比看图准。结尾写 `report.md`（贴进真机要点的「机器能核」那段，见 `docs/COLLABORATION.md` §7.6）、`steps.json` 和这次的运行日志。默认放 `output/verify-app/<时间>`，`--out` 改位置。
- 步骤没过、页面报错（`pageerror`）都算没过，命令退出码是 1；截图照样留着，最后一张是没过那一刻。
- AI 作品文件夹不在它那个临时沙箱里：没打包的客户端把它放在仓库的 `output/`（`electron/ai-output-location.ts`，不入 git），跑完不清。假账号站不出图，平时那里是空的；自己另写脚本往里存了东西（融合第 5 步在主进程里替画布存过图），跑完删掉 `output/user-*` 和 `output/realms/`，不然下一次的作品库里会多出上一次的图。画布项目的工作文件夹在沙箱的假主目录里，随沙箱清掉。
- 下面四个坑它都处理了。自己另写脚本时照它的写法，或者直接在它上面加步骤。

它做不到的：原生对话框（选文件、保存）、系统通知和托盘菜单的样子、`title` 悬停提示的样子（`hover:` 只把提示的字记下来）、真网络、真装 CLI、真付款。这些留在真机要点的「必须真机」那段。另外工具检测照容器自己的 PATH 来：容器自带一份 Claude Code，首页会显示它装着（版本旧）。

CI 的 Windows（`windows-package`）和 Mac（`macos-test`）作业每个 PR 都跑一次不带步骤的 `verify:app`，哪一页打不开或报错，作业就红。Windows 那次的截图和每页的字在运行产物 `electron-smoke-artifacts` 的 `output/verify-app/` 里，想看 Windows 上某一页长什么样先去那里找；Mac 作业按规矩不传任何产物（`scripts/ci-workflow-config.test.cjs` 钉着），只在日志里留每一步过没过。Windows 运行机的桌面可能比要的窗口小，报告第二行写实际截到的大小。

四个不处理就走不通的地方（沿用 10-26，11-17 在 `verify:app` 里重演过）：

1. 容器是 root，`linux-launch-guard` 拒绝启动。夹具里先 `process.geteuid = () => 1000` 再加载入口。只许在夹具里这么做。
2. 出网代理会换证书。要在夹具里对 `defaultSession` 和 `app.on('session-created')` 新建的会话都设 `setCertificateVerifyProc`，只放行代理那一个签发者；装工具用的是 `fromPartition` 出来的会话，只改默认会话不够。
3. 写密钥那一步走 `Session.prototype.fetch`，不经过换掉的 `net.request`，要把它也对账号站转给假接口。
4. 容器的 PATH 里自带一份 Claude Code（`/opt/node22/bin/claude`，11-11 验；11-18 验时它链到 `/opt/claude-code/bin/claude`，不在 npm 全局目录里，客户端会当成别处装的），客户端会当成「已装好」。要走干净机器的路，给 `PATH=/usr/bin:/bin`。

另外，容器的环境变量里有一批 `ANTHROPIC_*`、`CLAUDE_*`（11-11 验）。在子进程里真跑某个 CLI 时用 `env -i` 起，否则这些变量会把它的请求带到真服务上。还有一个不带下划线的 `CLAUDECODE`：客户端探测 Claude Code 的插件列表时，它会让 Claude Code 报「cannot be launched inside another Claude Code session」退出（11-17 验）。

用 Playwright 起 Electron 时，Electron 的入口脚本里 `require.main === module` 不成立（Playwright 先加载自己的东西），按它判断「是不是被 Electron 当入口」的夹具一句都不会执行，窗口永远等不到（11-17 踩过）。改看 `process.type === 'browser'`。

只写一个 `settings.json` 种子时要带 `workspace`（非空字符串）和 `uiSkin`：缺 `workspace` 整份会被换成默认值，你种的「提示已看过」一起丢；缺 `uiSkin` 会被当成老文件、主题强制改成浅色。有了 `settings.json` 客户端就当这台机器跑过，没有 `last-run-version.json` 又会弹「已更新到…」（11-17 验）。

容器没设 `LANG`。起 Electron 时带上 `LANG=C.UTF-8`，否则碰到中文文件名会整个崩掉，只打一行 `Trace/breakpoint trap`，看着像产品的毛病。11-12 验：同一个剪贴板探针粘贴复制的 `截图.png`，不带 `LANG` 每次都崩，带上就正常；英文文件名两种都正常。

### 7.1 验证崩溃、卡住上报真发得出去（11-20 验）

`verify:app` 起的是开发态，`app.isPackaged` 是 false，崩溃上报不发。要看一条报错真从客户端发到 Sentry 那个地址、格式对不对，用一个本机假的 Sentry 接收端：

1. 给 Electron 二进制做一个**硬链接**，名字不叫 `electron`（比如 `ln -f node_modules/electron/dist/electron node_modules/electron/dist/xingmang-ai-manager`），用它起，`app.isPackaged` 就是 true。软链接不行，读到的还是原名。
2. 入口指向一个只有 `package.json`（name 写 `xingmang-ai-manager`，version 写要冒充的版本）的目录，里面的 main 再 require 夹具。直接给一个 .js 文件，`app.getVersion()` 是 Electron 自己的版本号，release 就不对。
3. 夹具在 require `dist-electron/platform/entry.js` 之前：`app.commandLine.appendSwitch('host-resolver-rules', 'MAP o4512110916009984.ingest.us.sentry.io 127.0.0.1:<端口>')` 只把 Sentry 地址指到本机，加 `no-proxy-server`；`setCertificateVerifyProc` 只给这一个地址放行自签证书；`webRequest.onBeforeRequest` 拦掉别的网址；`process.geteuid = () => 1000`（同上面第 1 条）。
4. 假接收端就是一个 `https.createServer`，把收到的每个请求体存下来。envelope 第三行是事件 JSON，看 release、environment、level、mechanism 和帧。
5. 触发：`XINGMANG_CRASH_REPORT_TEST=1` 发一条自检；`webContents.forcefullyCrashRenderer()` 是界面进程崩；卡住上报只在抽中的两成打开里发，夹具里 require 入口那一刻临时把 `Math.random` 换成返回 0 的，require 完换回来。

### 7.2 在容器里编一遍 Windows 安装程序（11-20 验）

改了 `build/installer.nsh`，容器里能用 electron-builder 的真模板把安装、卸载两半都带 `-WX` 编一遍，语法错、没人调用的函数当场红；装、卸、升级的行为容器里跑不了（没有 wine），只能靠 PR 上的 `uninstall-smoke`。

1. `node -e "require('app-builder-lib/out/toolsets/windows.js').getMakeNsisPath().then(r=>console.log(r))"` 先把 makensis 下到缓存（第一次可能断，再跑一次）。
2. 摆一个假的 `win-unpacked`：主程序 `星芒AI管理工具.exe`（随便一个 exe）、`resources/`、`locales/` 和几个文件就行。
3. 安装程序要 `!include` 打包时写出的名单 `build/installer-package-entries.nsh`（D05），`--prepackaged` 不跑 afterPack，先手动写：`node -e "require('./scripts/windows-installer-package-entries.cjs').writePackageEntriesInclude({appOutDir:'<假目录>',buildResourcesDir:'build',executableName:'星芒AI管理工具.exe'})"`。这份文件不进仓库，编完删掉。
4. 写一个小脚本：先 `require('electron-builder')`（先引 `app-builder-lib` 里的单个文件会报循环依赖），把 `app-builder-lib/out/vm/WineVm` 的 `WineVmManager.prototype.exec` 换成「往 `<安装包名>__uninstaller.exe` 拷一个随便的 exe」，再调 `build({ config: require('./electron-builder.config.cjs'), targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64), prepackaged: '<假目录>', publish: 'never' })`，环境带 `XINGMANG_LOCAL_BUILD=1 CSC_IDENTITY_AUTO_DISCOVERY=false XINGMANG_OUTPUT_DIR=<临时目录>`。卸载程序那一遍先编，假装 wine 跑完以后接着编安装程序那一遍。想看生成的整份脚本，同样换掉 `NsisTarget.prototype.executeMakensis` 把第三个参数存下来。

### 7.3 复现「系统代理指着一个关掉的代理软件」

客户电脑上常见的情形：代理软件关了，系统代理还指着它。容器里能用真 Electron 把它做出来（11-12 修付款窗口不跟着改直连时用的，#1823）。

- Linux 上 Chromium 把代理环境变量当系统代理。起 Electron 时给 `https_proxy=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9`（9 号端口没人听），外面套 `xvfb-run -a`，带 `--no-sandbox` 和 `LANG=C.UTF-8`。12-01 验：`session.defaultSession.resolveProxy('https://192.0.2.2:8443/')` 回 `PROXY 127.0.0.1:9`。
- **目标地址不能用 `127.0.0.1` 或 `localhost`**，它们不走代理，同一次里回的是 `DIRECT`（12-01 验），结果看着像「没受影响」。用容器网卡的地址（`hostname -I`，12-01 是 `192.0.2.2`）起一个自签证书的 https 服务，主进程加 `app.commandLine.appendSwitch('ignore-certificate-errors')`。
- 容器自己的环境里本来就设着代理变量（指向出网代理）。要一个「没有系统代理」的对照，起 Electron 时把 `https_proxy`、`HTTPS_PROXY`、`http_proxy`、`HTTP_PROXY`、`all_proxy`、`ALL_PROXY` 都去掉，这时四个地址都回 `DIRECT`（12-01 验）。
- 结论两样一起看：`resolveProxy` 回的是什么，页面真加载出来没有。
- 沿用 11-12、这次没重演的三条：`app` 就绪后马上 `setProxy({ mode: 'direct' })` 再问，偶尔还回 `PROXY …`，等 1 秒再设就稳；每种情形单独起一个 Electron，同一个进程里连着试曾经报 `ERR_FAILED` 后崩；要对比改之前的代码，把 `git show origin/main:<文件>` 临时写成 `electron/` 下另一个名字，照第 5 节的写法用 esbuild 打包，打完删掉。
- 11-12 记的还有一条「容器的 `NODE_OPTIONS=--use-openssl-ca` Electron 不认，要去掉」。12-01 用 Electron 45.4.1 试、12-16 用 45.7.0 再试，留着它也照常跑、没有报错，这一条现在对不上。

### 7.4 一份 config.toml Codex 读不读得了：装真 Codex 当裁判

改 `electron/codex-config-syntax.ts`（哪些报错算「Codex 也读不了」）时，别只凭 `@iarna/toml` 的报错下结论：它只懂 TOML 0.5，Codex 读的是 TOML 1.1。往名单里加一句报错、或者判断某种写法算不算坏之前，正反例都拿真 Codex 跑一遍再写用例（11-20 #1946 用过，12-01 用 0.171.0 重验）。

```bash
# 在草稿目录里装，不要装进仓库；版本用 electron/cli-verified-versions.ts 里现在推荐的那个
npm init -y && npm install --registry=https://registry.npmjs.org/ @openai/codex@<推荐版>    # 约 7 秒
mkdir home && cp <要判的那份> home/config.toml
env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=$PWD/home CODEX_HOME=$PWD/home ./node_modules/.bin/codex features list
```

- 读得了退出码 0；读不了退出码 1，报错里有 `config.toml:行:列: 原因`（两个同名的键报 `config.toml:2:1: duplicate key`）。不连网，一次约 0.05 秒。
- 12-01 验的一对：跨行、带注释的内联表，`@iarna/toml` 报 `Unterminated inline array`，Codex 退出码 0。这正是那份名单把这句单独放一组的原因。
- `env -i` 是为了不带容器里那批 `ANTHROPIC_*`、`CLAUDE_*` 变量（见上面第 7 节）。它会多打一行 `could not create PATH aliases` 的警告，因为草稿目录在 `/tmp` 下，不影响结果。

## 8. 仓库里的规则，云端线程读到哪些

- 根目录 `CLAUDE.md`（导入 `AGENTS.md`）每个线程开工就读。
- `.claude/rules/` 下按路径加载的那 4 份规则在云端线程里是生效的：**用读文件、改文件的工具碰到匹配路径的文件时才进上下文**。用命令行看或改（`cat`、`tail`、`sed`）不会触发。所以要动 `electron/macos-*`、`electron/linux-*`、`src/renderer-v2/`、legacy 树之前，先用读文件的工具打开一个要改的文件。（11-11 验：读和改各试一次，规则都进来了；命令行 `tail` 没触发）
- 仓库里的自定义斜杠命令、技能、钩子和 `.claude/settings.json` 的权限设置，云端项目的线程不读（官方文档，2026-11-11 查的，没逐项实测）。所以要让每个线程都照做的流程，写成 npm 脚本加文档（`npm run selfcheck` 就是这么来的），别做成命令或钩子。
- 云端项目的记忆只有云端项目自己读得到，而且每个线程开工只读索引那一页。**下一个人也会踩的开发经验写进仓库文档**，不要只记在记忆里（`AGENTS.md` 第 8 节「收尾」，`docs/COLLABORATION.md` §7.4）。

## 9. 这份文档怎么维护

- 发现哪条和现在的容器对不上：在手头的 PR 里顺手改掉，把日期换成当天。
- 新踩到一个下一个线程也会踩的坑：加一条，写明哪天验的、怎么验的。只和你这一件事有关的排查经过不用写。
- 命令、路径、版本号都要现跑现核再写，不照抄旧记录。
- 每月 1 号有一次例行整理：把云端记忆里还管用的开发经验搬进仓库文档，过期的记忆列给 yoyo 看过再清（`docs/COLLABORATION.md` §7.4）。
