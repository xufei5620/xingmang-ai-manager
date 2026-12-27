## 开发

- 新增 `tool-install-board.ts`，首页和「AI 智能体」合用：谁在装、到哪一步、上次哪几个没装完。只记首次安装，更新和重新安装不算；没做完的存在 `<userData>/first-run/unfinished-installs.json`，装好、没装成、取消都会划掉。星芒自己装的 DeepSeek 照旧接着装，不提上次。
- 首页核对磁盘和授权的那一会儿写「正在检测」，真的交给安装服务以后才写「正在安装」。
- 命令行工具（Codex、Claude Code）走 npm，它不报下载了多少，进度条来回走、只写正在做什么；要数字得改安装参数，而且里面一个主程序包占了绝大部分，按个数算出来的也不准。
- 「AI 智能体」没装成、后来在首页装好的，那一页的失败记录跟着划掉。
- 「AI 智能体」装好、卸掉以后，先看清楚装没装上再换掉进度，不再闪一下「安装」；首页装的也一样。
- 首页装的工具，在「AI 智能体」点「取消」：先问安装服务停不停得下来，停不下来的照实说，接着装完。
- 首页在核对、在等授权时，通过 `tool-install-board.ts` 的 `prepare()` 告诉「AI 智能体」，不进「没装完」的记录。
- 没装成归在哪一类，两页都用 `first-run/install-failure.ts`，字都从 `pages/first-run/install-copy.ts` 出；认不出的才用安装服务自己那句。更新和桌面应用首页不做，安装服务自己说得更具体时（例如先关掉它）照旧用它的。要重启电脑的不摆「重试」。
- 步骤只往前走（`install-progress.ts` 的 `keepForward()`，两页都用）：换下载源、装完再补组件时步骤名不跳回去，那一段的百分比也不写。查版本归到「准备运行环境」。
- 首页停在「需要授权」时，装别的工具把运行环境装好了，DeepSeek 接着装；拒绝过授权的换回「安装」按钮。装工具没成功也走 `noteToolsChanged()`，运行环境可能已经装好了。
- DeepSeek 的下载百分比是真的：`npm ci` 加 `--loglevel=http`，按清单里这台电脑要下的包数，数已经下完几个。准备运行环境、核对、写入这几步没有真实进度，不写数字。没下成时先去掉这些下载记录，免得把真正的原因挤掉。
- 契约加的字段都可以不给：`FirstRunInstallState.step`、`interrupted`，首页快照的 `otherInstalls`，「AI 智能体」的 `interrupted`、`needsAuthorization`、`reason`、`diskSpace`。
- 给客户的几句并进了 `v1-install-from-home.md`。
