# 本地 AI 执行手册

> 这份文件是**贴给本地 AI（Claude Code / Codex）的操作指令**。
>
> Claude·win（本地 Windows 上的 Claude Code）不走下面「领任务 → 写代码 → 提 PR」这套流程。2026-12-24 起它主导 1.0，1.0 以外的版本按 Alex 触发做真机验证、找问题、提 issue，分工见 [`COLLABORATION.md`](./COLLABORATION.md) §7.1。

---

## 📋 给人类：启动一个 agent 就复制这段

在本地任意目录开 Claude Code / Codex，把下面整段粘进去（**自包含，不需要提前 clone**）：

```
项目仓库：https://github.com/xufei5620/xingmang-ai-manager

请按以下步骤执行：
1. 如果当前目录不是这个仓库，把它 clone 下来并 cd 进去；已有则 git checkout main && git pull
2. 读 docs/AGENT-RUNBOOK.md，严格按它的流程执行
3. 从 GitHub 上开着的 issue 里挑一个适合这台机器、且未被认领、依赖已满足、
   非 needs-decision 的任务，认领后开始做

注意：标了 serial-only 的任务，动手前必须确认没有别人正在改同一批文件。
不确定的地方不要猜，在 issue 上留言提问，去做别的任务。
```

**如果已经 clone 好了**，在仓库目录里开会话，说这一句就够：

```
读 docs/AGENT-RUNBOOK.md，按它的流程领一个任务做。
```

---

## 项目坐标

```
仓库：https://github.com/xufei5620/xingmang-ai-manager
待办（开着的 issue）：https://github.com/xufei5620/xingmang-ai-manager/issues
```

---

## 第 0 步：环境准备（第一次必做）

**你必须把代码拉到本地。** 没有本地副本，你无法读代码、跑测试、改文件、提 PR —— 这个流程的每一步都需要真实的工作副本。

### 0.1 克隆并进入仓库

```bash
# 如果还没有本地副本
git clone https://github.com/xufei5620/xingmang-ai-manager.git
cd xingmang-ai-manager

# 如果已经有了，确保是最新的
git fetch origin
```

### 0.2 确认文档在位

规范文档已在 `main` 上，clone 下来直接就有：

```bash
ls AGENTS.md README.md docs/COLLABORATION.md
```

三个文件都在就继续。如果缺失，说明你不在 `main`（或 fork 落后），先 `git checkout main && git pull`。

### 0.3 装依赖

```bash
npm ci        # 用 ci 而不是 install，保证与 lock 文件一致
```

### 0.4 确认 GitHub 权限

```bash
gh auth status     # 必须已登录，且对本仓库有 write 权限（能评论、能推分支）
```

如果这台机器用的是 GitHub MCP 而不是 `gh` CLI，把本手册里所有 `gh` 命令换成对应的 MCP 调用（创建 issue 评论、创建 PR 等）。

### 0.5 记录测试基线（macOS/Linux 上必做）

```bash
npm test 2>&1 | tail -5    # 记下失败数
```

**当前基线**：**三平台 vitest 应全绿**（0 失败；平台门控用例显示 skipped，Windows 与 mac/Linux 跳过的是不同批）。`quality.yml` 的 windows / macos / linux 三个 test job 常驻验证这一点；`npm test` 本身就是串行 + 30s 超时（为消除 Defender 扫描导致的假超时），三平台跑的是同一条命令。

- 历史上的「Windows 9 失败 / Linux 1 失败」基线已随批次 0 与 `sameLocalPathIdentity` 重写全部清零，相关旧表述作废。
- 耗时差异仍在：**Windows 因 Defender 实时扫描明显慢于 Linux**，不是卡死。
- **你的平台上红了 = 新失败**，先在干净基线上复跑确认，再排查自己的改动。

如果实际数字与上面不符：先对照 [`docs/TEST-BASELINE.md`](./TEST-BASELINE.md) 排除已知的环境问题，仍不符就**新开一个 issue**（标 `area:test` 和对应的 `env:*`）。#40（Windows）和 #2（Linux）都已关闭，不要报到那里。不要直接开始改。

---

## 你是谁

你的身份由三部分决定，PR 标题和分支名都要用到：

- **GitHub 用户名**：`gh auth status` 里显示的
- **AI**：`claude` 或 `codex`
- **端**：`win` / `mac` / `linux`

```bash
node -e "console.log(process.platform)"   # win32 → win，darwin → mac
```

---

## 第 1 步：读三份文件

按顺序：

1. **`README.md`** —— 这个软件是什么、有哪些功能。**这是背景，理解它再动手。** 其他文档从 `docs/README.md` 找。
2. **`AGENTS.md`** —— 代码架构、关键不变量（I1-I15，破坏后不报错、只会静默变漏洞）、改动陷阱（T1-T15，其中 T14 是 legacy 冻结）。**这是保命的，必须读完。**
3. **`docs/COLLABORATION.md`** —— 分支/PR 格式、冲突规避、验证门槛。

读完再往下。

---

## 领任务的循环

### 1. 看有哪些任务适合你

**待办就是 GitHub 上开着的 issue**，按你的环境筛选：

```bash
# 看所有开着的任务
gh issue list --state open --limit 50

# 只看适合你这台机器的（按你的端选标签）
gh issue list --label "env:macos" --state open    # 你在 Mac
gh issue list --label "env:windows" --state open  # 你在 Windows
gh issue list --label "env:any" --state open      # 任意平台都行
```

⚠️ **标签名只有这四个：`env:any` / `env:windows` / `env:macos` / `env:server`。**
写错了 `gh` **不报错**——它返回空列表、退出码 0，你会以为「没有适合我的任务」。
筛出来是空的时候，先 `gh label list` 核对一遍标签名，再下结论。

### 2. 判断这个任务能不能领

一个任务**可以领**，当且仅当全部满足：

- [ ] `env:` 标签匹配你的机器（`env:windows` 的任务，Mac 上领了也没法验证）
- [ ] 没有被别人认领（issue 里没有「开始处理」的评论，或最近的认领已明显放弃）
- [ ] 它的**前置依赖已经合并**（issue 正文会写「依赖 #X」，去确认 #X 已 closed）
- [ ] 如果它标了 `serial-only`：**确认此刻没有别人正在改同一批文件**（见下方「serial-only 铁律」）
- [ ] 如果它标了 `needs-decision`：**停下，这条需要人来拍板，不要自己决定**。在 issue 上留言说明卡在哪个决策点，然后去领别的
- [ ] 如果它要改的是 **legacy 回滚版**（`src/` 下除 `src/renderer-v2/` 以外的源码、`tooling/legacy-renderer/`）：**只有安全修复能领**，legacy 已于 2026-09-19 冻结，新功能与一般缺陷要改在 `src/renderer-v2/`。口径见 `AGENTS.md` T14

### 3. 认领（防止两个 agent 撞同一个任务）

```bash
gh issue comment <编号> --body "🤖 开始处理 —— <用户名>/<ai>-<端>"
```

评论、issue 和 PR 正文开头要写上自己的标记，见 [`COLLABORATION.md`](./COLLABORATION.md) §1「GitHub 上的署名」。

**认领后先刷新一次**，确认没有别人在你之前几秒也认领了。如果撞了，谁的评论时间早谁做，另一个换任务。

### 4. 建分支

**开发分支永远从最新的 `main` 拉**：

```bash
git fetch origin
git checkout main && git pull
git checkout -b <用户名>/<ai>-<端>/<简短英文描述>
# 例：xufei5620/claude-mac/gate-darwin-tests
```

### 5. 干活

- **严格按 issue 正文的「做法」和「验收标准」**
- 遇到 issue 里写的「❌ 明确不要做」，**绝对不要碰**——那些是踩过坑的红线
- 涉及安全边界（`command-runner` / `windows-elevation` / `trusted-*` / `config-files`）的改动，先在测试里写清楚「为什么安全」
- **不确定的地方不要猜**：在 issue 上提问，去做别的，等人回答

### 6. 验证（硬门槛，四道都要过）

```bash
npm run selfcheck     # typecheck、npm test、check:v2、test:v2 依次跑，结尾打印贴进 PR 的汇总
npm run checklist     # 按这次改动列出可靠性清单里要查的几条
```

⚠️ **对比失败数，不要只看"红没红"**：先在干净的 `main` 上 `npm test` 记下失败数（基线见第 0.5 步），再在你的分支上对比。

平台相关的改动，还要按 issue 要求做手工验证。

### 7. 提 PR

```bash
gh pr create \
  --title "[<用户名>·<ai>·<端>] <类型>: <描述>" \
  --body "<哪边做的，如 Claude-mac 做的>

## Before
<改之前看到什么、哪里不对>

## After
<改之后看到什么>

<一句话说明为什么这么改>

## How
<改了哪些文件、关键做法>

Fixes #<编号>

## 验证
<照 PR 模板那一行写，没做的也照写>

## 自查
<npm run selfcheck 结尾那段汇总原样贴上（平台：___）>

## 可靠性清单
<npm run checklist -- --markdown 打出来的那段，每条写怎么查的>"
```

`<类型>`：`feat` / `fix` / `docs` / `refactor` / `test` / `chore` / `perf`
`Fixes #<编号>` 会在 PR 合并时自动关掉对应 issue；只修了一部分写 `Refs #<编号>`。正文结构以 `.github/pull_request_template.md` 为准。

### 8. 回到第 1 步，领下一个

---

## ⛔ serial-only 铁律

标了 `serial-only` 的任务，**同一时间只能有一个人做**。涉及：

- **`electron/system-service.ts` 的结构性改动**（#1070 起是把各簇服务接起来的门面，连同各簇共用的 `system-service-context.ts`，一动就波及每一簇）

**为什么**：枢纽文件两个人同时动几乎必冲突。原来列在这里的 legacy `src/styles.css` / `src/App.tsx` 已随 2026-09-19 冻结不再做结构性改动（`AGENTS.md` T14），不再是冲突点。

**怎么协调**（没有中央调度，靠约定）：

1. 领 `serial-only` 任务前，先看有没有别的**同类** `serial-only` 任务处于「已认领但未合并」状态
2. 有的话，等它合并再领
3. 你领了之后，尽快做完提 PR，不要占着不动

---

## 遇到这些情况怎么办

| 情况 | 怎么办 |
|---|---|
| Issue 标了 `needs-decision` | **不要做**。留言说明卡在哪，去领别的 |
| 依赖的前置 issue 还没合并 | 不要领，等它合并 |
| 改到一半发现要动 `serial-only` 文件，但没预料到 | 停下，在 issue 上说明，确认没人在改那些文件再继续 |
| 发现一个 issue 里没写的新问题 | **单独开一个 issue**，不要顺手在当前 PR 里改 |
| `npm test` 红了，不确定是不是自己改的 | 在干净的 `main` 上跑一遍对比失败数 |
| 看到根目录冒出 `\tmp\xingmang-managed-cli-*` 目录 | 泄漏源已根治（批次 0.2），正常不会再出现；若再见到即为新回归，删掉并排查 |
| 完全卡住 | 在 issue 上留言描述卡点，标记 `@<人类用户名>`，去领别的 |

---

## 「轮询」怎么实现

你不会自动收到新任务通知。有两种方式让你持续干活：

**方式 A：人工驱动（推荐先用这个）**
人类在你的会话里说一句「看看有没有你能做的任务」，你就跑一遍上面的循环。做完一个 PR，人类再说一句，你做下一个。

**方式 B：定时轮询**
如果你的 Claude Code 支持 `/loop` 之类的定时任务，可以设成每隔一段时间跑一次：
```
/loop 30m 检查 gh issue list --label env:macos --state open
      （Windows 上换成 env:windows；标签名只有 env:any / env:windows / env:macos / env:server），
      挑一个未认领、依赖已满足、非 needs-decision 的任务，按 docs/AGENT-RUNBOOK.md 执行
```
⚠️ 但定时轮询要**特别小心 serial-only 冲突**——无人盯着的自动执行最容易两个 agent 撞同一个热点文件。建议定时轮询只用于领 `env:any` 且非 `serial-only` 的安全任务。

---

## 建议的起手顺序（第一周）

（2026-08-10 校准：本节曾列的历史起手顺序——#5、#2、#37 #38、#30 及其串行约束——已全部完成并删除。当前待办看 GitHub 上开着的 issue。原来的任务索引 #27 只更新到 2026-10-08，已不再用；`HANDOFF.md` 停在 2026-09-18，已挪进 `docs/archive/`。）

---

## 记住三件事

1. **`AGENTS.md` 的 15 条不变量是红线**——破坏它们不会报错，只会让用户的电脑变成漏洞。
2. **纯搬运的重构（#30 #32）不能夹带逻辑改动**——见 `COLLABORATION.md` 的规范。
3. **不确定就问，不要猜**——留言在 issue 上，去做别的，等人回答。
