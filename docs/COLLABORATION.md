# 多 Agent 协作规范

本项目由多名开发者 + 多个 AI 编码 agent 并行开发。本文档定义任务分发、分支、提交与验证规范。

> 🤖 **如果你是 AI agent 且要立刻开始干活，直接看 [`docs/AGENT-RUNBOOK.md`](./AGENT-RUNBOOK.md)** —— 那是可执行的操作手册（领任务 → 干活 → 提 PR 的完整流程）。本文档是规范细则，供查阅。
>
> 动手前必读 `AGENTS.md`（架构地图、关键不变量、改动陷阱）。

---

## 1. 参与方

| 角色 | 环境 | 职责 |
|---|---|---|
| Nova | 云端的 Claude 项目 | 日常技术分歧由它定（见 §7.1）；改动照样走 PR，由 Alex 合并 |
| 云端 Claude | 云端会话 | **主开发**：功能设计与实现；发版的定版、合并、触发 `publish-release`（Alex 定了才做，见 §7.1）；跨仓库方案（教程站那类）；规范文档维护（分工细则与两条硬要求见 §7） |
| Claude-mac | 另一个项目里的云端会话 | 2026-10-17 起与云端**轮换开发**同一个仓库，规矩和云端相同；两边看不到对方的项目文件和记忆，仓库是唯一共用的地方。开工前先看开着的 PR、最近合进 `main` 的提交和 `claude/` 开头的分支，对方开着的不碰；Claude-mac 开的 PR 正文第一行写明「Claude-mac」 |
| Claude·win（Claude Code） | 本地 Windows | **真机验证、找问题、提 issue，不再写功能代码**；按 Alex 触发，不是每个 PR 的必经关卡（见 §7.1） |
| Claude Code | 本地 macOS | Mac 适配、跨平台任务 |
| Codex | 本地 | 与平台无关的任务、新产品线 |
| Alex | 人工 | 发版、合并、花钱、放宽安全检查由 Alex 本人定；另有发版的两次批准、装机验收、业务取舍拍板（见 §7.1） |

> 参与方会增加。所有标识都用词表，加人加 AI 只需扩词表，不改规范。

**词表**
- `<ai>`：`claude` / `codex` / `human`（纯人工改动也要能标）
- `<端>`：`win` / `mac` / `cloud` / `linux`

### GitHub 上的署名

几个 AI 和 Alex 共用 GitHub 账号 `xufei5620`，只看账号分不清是谁写的，所以靠标记区分：

| 标记 | 谁写的 |
|---|---|
| `[Nova]` | Nova |
| `[Codex-win]` | Windows 上的 Codex |
| 没有标记 | Alex 本人 |

- **评论和 issue**：标记写在正文第一行。
- **PR**：标记写在正文开头，它就是 PR 模板要的「哪边做的」那一行。Nova 的 PR 开头有两行固定署名（一行 HTML 注释，一行「Requested by」），`[Nova]` 紧跟在这两行后面。
- **Claude-mac 的写法不变**：PR 正文第一行写明「Claude-mac」，这也算标记。
- **其他 AI**（云端 Claude、Claude·win、Codex 云端、Gemini 等）用什么标记还没定，等 Alex 定。定之前照旧在正文里写明自己是谁；写明是 AI 的，不管写在正文里还是末行，都不算 Alex 本人。
- **没有标记不等于批准**：AI 也可能漏写标记。发版、合并、花钱、放宽安全检查，要有 Alex 对那件事明确说的话，光凭一条没标记的留言不能当作批准。别的 AI 验收通过，也不等于 Alex 同意合并。
- **从这条规矩合进 `main` 起算**。在那之前的评论、issue 和 PR，没有标记不能说明是 Alex 写的。
- 只管用 `xufei5620` 发的内容；GitHub 机器人用的是它们自己的账号，不用标。

本文以前写的 yoyo 就是 Alex，2026-12-22 起改称 Alex。代码注释、工作流和别的文档里还没改的 yoyo，指的也是 Alex。

---

## 2. 任务分发：GitHub Issues 作为任务队列

任务一律写进 Issue。Claude·win 查清楚的问题写成可直接动手的 Issue 交给云端；云端无法推送任务给本地 agent，派给本地的任务同样写进 Issue，**本地 agent 主动拉取**。

**审查报告不进本仓**（Alex 2026-11-24 同意收起）：本仓是公开的。全面审查、复查、红队这类报告，写明哪些问题还没修的，一律放云端项目的共享文件夹，不提交进仓库；代码注释、变更分片里提到审查编号（U03、R29-01 这类）只写编号，不写报告路径。原来的 `docs/audits/` 已于 2026-11-24 搬出。

### 标签体系

> 2026-08-10 拍板：环境标签**以 `env:*` 为唯一标准**（与 `docs/AGENT-RUNBOOK.md` 一致）。
> 早期文档写过 `agent:win/mac/codex/cloud` 一套，已废弃——环境要求是任务的内在属性，
> 与哪个 agent 来做无关。GitHub 上若还残留 `agent:*` 标签，见到即改为对应 `env:*`。

| 标签 | 含义 |
|---|---|
| `env:any` / `env:windows` / `env:macos` / `env:server` | 任务要求的执行环境 |
| `batch:0` … `batch:4` | 对应 `docs/IMPROVEMENT-PLAN.md` 的批次 |
| `needs-decision` | 阻塞，等人类决策，agent 不要动 |
| `serial-only` | **必须串行**，同一时间只能有一个人做（见第 4 节） |
| `blocked` | 依赖其他 Issue 先完成 |

### 本地 agent 的循环

Claude·win 不走这个循环：它不写功能代码，按 Alex 触发做验证、提 Issue（见 §7.1）。

```bash
# 1. 拉取适合本机环境且未被认领的任务
gh issue list --label env:macos --state open

# 2. 认领（留言，避免重复认领）
gh issue comment <n> --body "开始处理 — claude/mac"

# 3. 建分支
git checkout main && git pull
git checkout -b <github-用户名>/<ai>-<端>/<简短描述>

# 4. 开发 → 验证（见第 5 节硬门槛）

# 5. 提 PR
gh pr create --title "[<用户名>·<ai>·<端>] <类型>: <描述>" --body "..."
```

**认领规则**：动手前必须在 Issue 上留言。看到已有他人认领留言的 Issue，跳过。

---

## 3. 分支与提交规范

### 分支名

```
<github-用户名>/<ai>-<端>/<简短描述>

例：xufei5620/claude-mac/fix-cross-platform-tests
    xufei5620/claude-win/mirror-fallback
    xufei5620/claude-cloud/add-claude-md
    <对方用户名>/codex/provider-registry
```

### PR 标题

```
[<用户名>·<ai>·<端>] <类型>: <描述>

例：[xufei5620·claude·mac] fix: 给 Windows 专有测试加平台门控
    [xufei5620·claude·cloud] docs: 增加 CLAUDE.md

云端会话由平台指定分支名（`claude/<描述>-<随机后缀>`），照平台给的用，不必改成上面的格式。
```

`<类型>` 用约定式提交：`feat` / `fix` / `docs` / `refactor` / `test` / `chore` / `perf`

### PR 正文

按 `.github/pull_request_template.md` 写：第一行写哪边做的，然后 Before / After 各一段、一句说明、How；自查把每道检查结尾的汇总行原样贴上。修 issue 写 `Fixes #N`。

### 提交粒度

- **一个 PR 只做一件事。** 顺手修的无关问题请单开 Issue
- 不要在同一个 PR 里混合「重构」和「功能改动」——review 时无法区分行为变化

### 纯搬运重构的特殊规范（#30 #32 这类）

> #30（拆 legacy `App.tsx`）已随 legacy 冻结于 2026-09-19 关闭，这里留作范式说明。

拆文件、收口常量这类重构，**风险不在写错逻辑，在于夹带了逻辑改动却没人发现**。所以：

1. **纯搬运的 PR，diff 里不能有任何行为改动。** 只能是「删 N 行 + 新文件 N 行 + import 调整」。看到 diff 里出现新的条件判断、改了默认值、调了顺序 —— 一律打回。
2. **搬运与改逻辑必须拆成两个 PR。** 如果一个模块既要搬走又要改，先提「纯搬运」PR 合并，再提「改逻辑」PR。
3. **验证方式写明「零行为变化」**：现有测试全绿 + e2e smoke 通过，不新增也不修改断言（除非断言本身跟着文件路径走）。
4. review 时的判据：**如果 reviewer 需要理解业务逻辑才能确认这个 PR 安全，那它就不是纯搬运，退回重拆。** 纯搬运应该「肉眼扫一遍就知道没动逻辑」。

### 一次性探测工作流

容器里做不到、只能在 GitHub 托管 runner 上看一眼的事（下载官方安装包拆开看、在 Windows runner 上跑一条命令看输出），可以在 agent 分支上临时放一个工作流跑一次。它只用来核对事实，不产出任何要发出去的东西。先例：`claude/project-thread-14ti64` 上的 `tmp-claude-desktop-locales.yml`，核 Claude Desktop 安装包带不带中文界面，核完删了工作流，但分支一直留着（第 8 条要补的就是这个）。

为什么要立规矩：工作流文件跟着分支走，往任意分支推一个就会跑；而仓库级 secret（巡检密钥、访问统计令牌，没挂 environment，2026-10-18 定了照旧）任何分支上的工作流都读得到。下面这些边界只能靠约定守，**只许收紧，不许放宽**：

1. **单独一条分支，不进 `main`**。文件名 `.github/workflows/tmp-<用途>.yml`，第一行注释写「临时：核什么，核完就删」。不要放在要开 PR 的分支上；已经放了的，合并前删掉，PR 的最终 diff 里不能有它。
2. **只用 `push` 触发**，`branches:` 只写这条分支自己的名字。
3. **只读**：顶层写 `permissions: contents: read`，哪个作业都不加 `write`。
4. **不挂 `environment:`**。`release`、`cos-sync` 这些 environment 里放着签名、发布和上传用的密钥。
5. **不读 secret**：文件里不出现 `secrets.`，包括 `secrets.GITHUB_TOKEN`。`actions/checkout` 默认带的令牌已被第 3 条限成只读。
6. **不往外写**：不上传到 COS / R2 / 更新目录，不发 Release，不推别的分支，不开 issue、不发评论；不对生产 `xm.solov.cc` / `api.solov.cc` 发请求（同 `AGENTS.md` 第 1 节「自动化测试绝不对生产实例发真实请求」）。结果只看运行日志。仓库是公开的，日志谁都看得到，别往日志里打印账号、密钥、本机用户名这类东西。
7. **写 `timeout-minutes`**；用到的 action 照仓库其它工作流钉到完整提交号。能用 `ubuntu-latest` 就别占 macOS runner，那是最紧张的。
8. **用完就删**：核完先提交一次删掉这个工作流，再删远端分支（`git push origin --delete <分支>`）。删不了分支（比如会话只许推自己那条），就在结论里写明留下了哪条、等谁删。结论连同运行链接写进用到它的 PR 正文或交接里。

要写东西的（发包、同步、改线上状态）一律不走这条路，走正式工作流和它的审批。

---

## 4. 冲突规避（重要）

四个 agent 并行的最大风险不是 git 冲突，而是**文本合并成功但语义冲突**。

### 4.1 必须串行的改动（标 `serial-only`）

**① 修改 `src/styles.css`**

单文件、无模块化、全局作用域。两个 agent 同时加样式几乎必冲突。（已随 legacy 冻结，见 ③。）

**② 大范围重构枢纽文件**

`electron/system-service.ts`、`src/App.tsx` 的结构性改动（后者已随 legacy 冻结，见 ③）。

**③ legacy 渲染层已冻结**

`src/` 下除 `src/renderer-v2/` 以外的源码与 `tooling/legacy-renderer/` 自 2026-09-19 起**只接受安全修复**（审查总表 `R-S12`，Alex 拍板）。`src/styles.css` 与 `src/App.tsx` 因此基本不再是并行冲突点——它们的结构性重构不做了。口径见 `AGENTS.md` T14 与 `.claude/rules/legacy-renderer.md`。

### 4.2 热点文件警示

> 行数会过期，这里不写，以 `wc -l` 为准。

| 文件 | 说明 |
|---|---|
| `electron/system-service.ts` / `system-service-context.ts` | 系统服务的门面和各簇共用的上下文；各簇已按 #1070 搬进各自的 `*-service.ts`（其中 `config-save-service.ts` 最大），Codex 桌面端早先按 #34 搬入 `codex-desktop-service.ts` |
| `electron/config-files.ts` / `main.ts` / `new-api-client.ts` | 主进程里另外几个大文件，很多改动都会碰到 |
| `src/renderer-v2/pages-account.tsx` / `features/extensions/PluginsHub.tsx` / `features/settings/SettingsPage.tsx` / `App.tsx` | v2 界面的大文件（`pages-maintenance.tsx`、`pages-management.tsx` 已按 #1070 一页一个文件拆开，只做转出） |
| `src/styles.css` / `src/App.tsx` | legacy 的两个巨型文件，已冻结（§4.1 ③），只在安全修复时会碰 |

**分配任务时，尽量不要让两个 agent 同时改同一个热点文件。**

### 4.3 可安全并行的轨道

四条轨道互不重叠，可同时推进：

1. **`system-service.ts` 独占轨** — 一次只有一个人
2. **`electron/` 叶子模块轨** — `config-files` / `codex-sessions` / `grok-*` / `node-runtime` 等
3. **`scripts/` 与 CI 轨** — 发布脚本、workflow
4. **测试与类型轨** — 平台门控、tsconfig、测试补全

---

## 5. 验证硬门槛

**提 PR 前必须跑，两条都要过：**

```bash
npm run typecheck
npm test            # Windows 因 Defender 实时扫描明显慢于 Linux，不是卡死（命令已内置串行 + 30s 超时）
```

PR 模板「自查」一节要的是四道（再加 `npm run check:v2`、`npm run test:v2`）。`npm run selfcheck` 一条命令把四道按顺序跑完，哪道红了也接着跑后面的，结尾打印一段汇总，原样贴进 PR。

### 门禁删行提醒（只提醒，不挡合并）

每个 PR 上会多一个 `removed-guards / report` 检查（2026-11-17 加，`.github/workflows/removed-guards.yml`，对照 Claude Code 团队讲「验证」的文章：改动不能改自己的裁判）。PR 删掉或改掉门禁里的行（quality 工作流、`scripts/verify-*.test.cjs`、提权子进程的禁用变量表、通道日志策略、密钥扫描、CODEOWNERS 等，名单在 `scripts/report-removed-guards.cjs` 开头），测试少了用例或断言、多了 `.skip` / `.only` / `.todo`，或者 `npm test`、`typecheck` 这几条命令少跑了东西，它就在运行摘要页列出来，并在 Files changed 里原处标一条警告。

- 它平常永远是绿的，不在 `quality-gate` 里，自动合并不等它。**合并前看一眼它有没有标警告**：是放宽安全校验、少跑检查、少测东西的，要 Alex 亲手打字同意，PR 正文写上 Alex 同意的那句话；只是挪位置、换写法、跟着删掉的功能一起删的，PR 正文里说一句为什么。
- 名单和脚本从 main 读（`pull_request` 触发，检出时写死 PR 的 `base.sha`），PR 里改它们只影响以后的 PR。工作流文件本身用的是 PR 里那一份：改了它的 PR，复核时要看它还跑不跑脚本。PR 的提交只当文字读，不执行，作业不读 secret（工作流开头写了为什么安全，测试钉住）。
- 它自己红了说明提醒失灵（拿不到 PR 的提交之类），去看日志，不要当成「PR 有问题」。它整个没出现、或者 Actions 页上是 `startup_failure`，也是失灵：2026-12-03 到 12-06 它一直这样，因为 GitHub 12-02 起在公开仓库默认拦掉 `pull_request_target`，当时它正用这个触发（后来换成 `pull_request`，`scripts/ci-workflow-config.test.cjs` 不许任何工作流再用它）。
- 本机先看自己的分支会被报什么：`node scripts/report-removed-guards.cjs origin/main HEAD`。
- 加它时拿 main 上最近 400 个合并试过：报了 12 个（3%），都是真删了门禁行或测试（退掉旧冒烟、修偶发红时删断言这一类）。2026-12-01 前后复盘这两周的误报，再定要不要改成拦，改成拦要 Alex 点头。

### 平台差异（重要）

| | Windows | macOS | Linux |
|---|---|---|---|
| `npm run typecheck` | ✅ | ✅ | ✅ |
| `npm test` | ✅ 全绿 | ✅ 全绿 | ✅ 全绿 |
| `npm run compile` | ✅ | ✅ | ✅ |
| `npm run build`（打包） | ✅ Windows 包 | ✅ mac 包（`build:mac:dir`） | ✅ deb 测试包（`build:linux`，更新器关着；CI 有 `linux-package` 作业真装真开，发布开关还关着，见 `docs/LINUX.md`） |
| e2e smoke | ✅ | ✅（CI `macos-test` job 跑 dev-origin 与免费分发构建） | ⚠️ 需本机 chromium（容器版本不符时设 `XINGMANG_E2E_CHROMIUM=<chromium 路径>` 复跑，云端容器的写法见 `AGENTS.md` 第 3 节） |

> （2026-08-10 校准：历史上 Linux 的 1 个已知失败已随 `sameLocalPathIdentity` 重写修复，三平台 vitest 应全绿。）
> 无论在哪个平台，**都要对比改动前后的失败数是否一致**——现在基线是 0，红了就是新失败。

### 只能在特定平台验证的改动

- **只能 Windows 验证**：提权逻辑、PowerShell 调用、注册表、Codex 桌面端（Appx）、Grok 安装、真实 CLI 安装流程
- **只能 macOS 验证**：Mac 适配相关的一切
- **任意平台**：纯函数、类型、脚本、文档、CI 配置

**派任务时按这个表来。** 让 Mac agent 去改提权逻辑，它无法验证自己的改动。

---

## 6. 分工

**两位开发者均覆盖全部产品线**，不做产品线切分。因此分派任务的依据不是「谁负责哪块」，而是下面三条，**按顺序判断**：

### 6.1 先看环境（硬约束）

| 任务类型 | 只能派给 |
|---|---|
| 提权 / PowerShell / 注册表 / Appx / 真实 CLI 安装流程 | **有 Windows 环境的人主导**（Alex 或 Claude·win，见 §7.2 ②），云端可以审 |
| Mac 适配相关的一切 | **有 macOS 环境的** |
| 纯函数 / 类型 / 脚本 / 文档 / CI / 后端对接 | 任一 |

**派错了对方无法验证自己的改动，PR 不可信。** 详见 §5 的验证能力矩阵。

### 6.2 再看冲突（见 §4）

**同一时间，同一热点文件只能有一个人。** 因为不再有「各管一摊」的天然隔离，这条比以前更关键：

- `system-service.ts` 的结构性改动 → `serial-only`
- legacy 的 `src/styles.css`、`src/App.tsx` 已冻结（§4.1 ③），不再做结构性改动

### 6.3 最后看熟悉度

安全边界相关的改动（`command-runner.ts` / `windows-elevation.ts` / `trusted-*.ts` / `config-files.ts` / `safe-local-data.ts`），**优先由更熟悉现有代码库的人主导或 review**。

理由：这个项目的复杂度集中在 Windows 提权 / 可信路径 / 原子写入这套不变量上（见 `AGENTS.md` 第 4 节），**破坏它们不会报错，只会静默变成漏洞**。上下文成本很高，不适合边学边改。

### 6.4 云端 Claude 的定位

**主开发**：功能设计与实现；发版的定版、合并、触发 `publish-release`（Alex 定了才做，见 §7.1）；跨仓库方案（教程站那类）；规范文档维护。架构决策、PR 的架构 review、Issue 拆分与分发、竞品与开源方案调研照旧由云端做。

Windows 专属的设计不归云端主导（§7.2 ②）；无法在真实平台验证、容器是临时的这两点靠 §7.3 的流程补上。

---

## 7. 分工与云端的两条硬要求

> 2026-10-10 Alex 调整分工：云端是主开发，Claude·win 不再写功能代码，改做真机验证、找问题、提 issue。此前 2026-10-08 那次校准（#958）只写到「云端也可以改业务代码」。

### 7.1 分工

**谁来定**（2026-12-22 起）

- **Nova 定**：日常技术分歧，比如几个 AI 对做法看法不一。
- **Alex 本人定**：发版、合并、花钱、放宽安全检查。这四样不算技术分歧，哪个 AI 都不能代定。

**云端（Claude）：主开发**

- 功能设计与实现
- 发版的定版、合并、触发 `publish-release`（发不发、合不合由 Alex 定，定了才做）
- 跨仓库方案（教程站那类）
- 规范文档维护（`AGENTS.md` / `docs/*.md` 等）

**Claude·win：真机验证、找问题、提 issue。不再写功能代码。**

1. **真机验证**：跑 Windows 门槛、装包实测、验证改动在真实环境的行为。云端物理上做不到这部分。
2. **找问题**：核实线上状态、定位根因。
3. **提 issue**：查清楚之后写成可直接动手的 issue 交给云端。

**它按 Alex 触发，不是流水线上的常设关卡。** 云端的 PR 不需要等它，Alex 觉得需要时会叫它去看。

> 现状（2026-10-10）：Windows 真机测试目前由 Codex 在远程测试电脑上做（界面操作 + SSH）。交给 Codex 的测试交接文档在项目共享文件夹里，不在本仓库：`0.2.18-真机新增/02-交给Codex的测试交接.md`。

**Alex 保留**

- 发版、合并、花钱、放宽安全检查的决定（见上面「谁来定」）
- 发版的两次批准（`release` 环境的 required reviewers 只认 Alex，这是刻意的授权墙，见 `docs/RELEASING.md`）
- 装机验收
- 业务取舍拍板

### 7.2 云端的两条硬要求

**① 断言仓库或线上状态之前，必须去读。**

仓库状态读 `main` 上的文件和提交（先 `git fetch`），线上状态读线上实际返回的内容（如更新目录里的 `service-status.json`、GitHub Release）。记忆、交接文档、别的会话的转述都不算读过。

Alex 2026-10-10 指出的两个反例，读一下就能避免：

- 说「我们现在没有『同一时间只许一人碰 IPC』这条规矩」。当时有，三处（本文 §4.1、`AGENTS.md` T1、PR 模板勾选项），是云端 2026-08-07 自己写进去的（提交 `43858ab8`）。这条规矩后来由 #952 去掉。
- 说「0.2.17 现在挂在 20% 放量」。线上 `service-status.json` 当时是 `{"badVersions":["0.2.10"],"updatedAt":"2026-10-01T13:14:22.511Z"}`，根本没有 `rollout` 字段。

云端现在是主开发，错误前提会直接写进代码。这不是提醒，是规矩。

**② Windows 专属的东西不要盲设计。**

提权、可信路径、命令执行、真机行为（`AGENTS.md` 第 4 节 I1~I15 那一套）——**设计需要能测的人**。云端跑不了 Windows 门槛，这部分交给 Alex 或 Claude·win 主导，云端可以审。

### 7.3 云端验证不到的部分怎么补

- **无法在真实 Windows/macOS 环境验证** → 开 PR 前照 §5 与 `AGENTS.md` 第 3 节跑完自查；只能在 Windows / macOS 上验证的部分，以 PR 上 `quality` 工作流对应平台作业的结果为准，挂了看日志修。CI 也覆盖不到的（真机装包、`test:mac:visual` 这类）在 PR 里写明没验证到什么：Windows 由 Alex 觉得需要时叫 Claude·win 去看，macOS 交给有 macOS 环境的本地 agent 或开发者，发版前的装机验收是 Alex 的。
- **容器是临时的** → 进度只留在分支和 PR 上，不留在容器里。容器里怎么装依赖、浏览器套件怎么跑、哪些网站连不上，见 `docs/CLOUD-SANDBOX.md`。

### 7.4 经验写回仓库，不只记在云端项目的记忆里

云端项目有一份自己的记忆，但它只有云端项目读得到：Claude·win、本地会话、别的工具都读不到；云端的线程开工也只读索引那一页，其余要自己去翻。所以开发经验只记在那里，等于下一个人还得重摸一遍。

- **下一个人也会踩的坑，随 PR 写回仓库文档**：云端容器的进 `docs/CLOUD-SANDBOX.md`，假红和偶发失败的用例进 `docs/TEST-BASELINE.md`，改代码的陷阱进 `AGENTS.md` 第 5 节或 `.claude/rules/` 里对应的那份，CI 和打包的进 `docs/CI-PACKAGING.md`。命令、路径、版本号现跑现核再写，写明哪天验的。
- **记忆里留什么**：Alex 的决定、现状、沟通规矩、还在进行的事。这些不进仓库。
- **每月整理一次**（Alex 2026-11-11 同意）：每月 1 号云端开一条线，把记忆里还管用的开发经验照上面搬进仓库文档（只动文档的 PR），过期的记忆列成清单给 Alex 看，**Alex 点头之前一个都不删**。

### 7.5 要 Alex 点头的界面改动怎么报

改客户看得见的字，先把改完的字逐字贴给 Alex，等 Alex 点头再合（规矩在云端项目的指令里，以那边为准，这里只记一笔）。

**动了版面的再配一张图**（Alex 2026-11-11 定）：加按钮、挪位置、新页面这类，帖子里除了逐字的字，再配一张改完的样子的截图；纯改字的照旧只贴字。

- 图在分支上用本地夹具截：`node scripts/audit/v2-page-screenshot.mjs <夹具页和参数> <输出.png> [data-testid]`，几秒一张，数据全是本地假数据（用法在脚本开头）。
- 截出来的是 Chromium 里的样子，帖子里写明，别说成真机截图。
- 截图放仓库外面（临时目录或项目共享文件夹），不进源码 PR。

### 7.6 真机要点文件：先让机器看掉能看的

合并后写在项目共享文件夹 `<下一版本>-真机新增/<PR号>.md` 里的那份要点（规矩在云端项目的指令里），**分成「机器能核」和「必须真机」两段**（2026-11-17 起）。以前一份文件里所有点都等人去点，0.2.24 攒了 278 份、一份都没点过；其实大半是「某页上写着某句字」「点了跳到哪」，机器打开客户端看一眼就知道。

- **机器能核**：界面上的字和按钮、页面打不打得开、点了去哪、弹框长什么样、深浅色和窗口大小、假账号下的余额密钥用量怎么显示、运行日志里有没有某一行。用 `npm run verify:app` 在容器里真开编译好的客户端看（用法见 `docs/CLOUD-SANDBOX.md` §7），每一点后面写看到了什么、对应哪张截图。截图和 `report.md` 放在要点文件旁边的 `<PR号>-verify/` 目录里。
- **必须真机**：Windows 的管理员授权框、Mac 的钥匙串和签名、真装包和自动更新、真网络和真线路、真付款、真 CLI 对话、原生的选文件框、系统通知和托盘菜单的样子、显卡和缩放这类硬件差异、客户电脑上旧版本留下的东西、卡不卡和占多少资源。每一点写一句**为什么机器看不了**，Alex 或 Claude·win 只看这一段。
- **只在 Windows 上才有的字**：先去这个 PR 上 CI `windows-package` 作业的产物 `electron-smoke-artifacts` 里找 `output/verify-app/` 那一套截图和 `.txt`（不带步骤，侧栏每页一张，`.txt` 是整页的字）。在里面能看到就算机器能核，写明是哪个文件；不在默认那几页上的，归必须真机。**只在 Mac 上才有的字**归必须真机：Mac 作业也走一遍各页，但不传截图，只证明页面打得开。
- 一点里一半能看、一半不能（比如「点安装，装完版本号变成某某」：按钮上的字能看，真装不能），拆成两点分别放两段。
- 机器看了对不上的，那一点就是问题：照常修，修好再看一遍。不要写进必须真机留给人去碰。
- 截图是容器里 Linux 版客户端的样子，账号站是假的，写的时候说「沙箱截图」，别说成真机截图（同 §7.5）。

模板：

```markdown
# #<PR号> <标题>

合并提交 <短哈希>，跟 <版本>。验证：四道自查 / CI 三平台 / 沙箱截图 / 真机：没演过

## 机器能核（已经看过，不用你点）

命令：`npm run verify:app -- <步骤>`，截图和报告在 `<PR号>-verify/`。

1. **<哪一页 › 哪一块>**：<看到的字或样子>。✓ `<PR号>-verify/03-网络连接.png`

## 必须真机（留给 Alex 或 Claude·win）

1. **<要看什么>**：<怎么点、应该看到什么>。机器看不了：<授权框 / 钥匙串 / 真装包 / 付款 / 真网络 / ……>

## 没演过

- <CI 和机器都没覆盖到、也不打算在真机上专门找的>
```

### 7.7 每个 PR 写明「怎么验证的」

PR 正文「验证」一节、真机要点文件第二行、**最后一个提交的说明**里各写同一行（2026-11-17 起），没做的也照写：

```
验证：四道自查 / CI 三平台 / 沙箱截图 / 真机：没演过
```

- 四项依次是：本地四道自查过没过；CI 三个平台；有没有用 `verify:app` 看过（没动界面的写「沙箱截图：不适用」）；真机（「没演过」「Alex 看过」「Claude·win 看过」；客户看不到的改动，比如只动测试、CI、文档，写「不适用」）。
- 写进提交说明，是因为 squash 合并会把分支上各个提交的说明拼进 main 上那一个提交，以后能直接查：`git log --since=2026-11-17 --grep='真机：没演过' --oneline origin/main` 列出合进去、真机还没看的。早上的日汇总用它数。

---

## 8. 常见问题

**Q：我的改动需要加 IPC 通道，但有人正在改 IPC？**
A：不用等。`ipc.test.ts` 排序后比对注册的通道和契约，新通道放在哪一行都行；三处（`ipc-contract.ts` / `ipc/handlers/` 下那个域的文件 / `preload.ts`）保持一致即可，见 `AGENTS.md` T1。

**Q：测试在我的平台上是红的，怎么判断是不是我改坏的？**
A：三平台基线均为全绿（2026-08-10 起）。先在干净的 `main` 上复跑确认，仍红即为环境或新回归，不要带着红提交。

**Q：能不能顺手把某个不规范的地方改了？**
A：不要。单开 Issue。混合改动会让 review 无法区分行为变化。
