# xingmang/panels（1.0 新界面）

React 19 + 自己的 Vite 入口，跟现在的 `src/renderer-v2/` 并存，还没接进主程序。现在有的是样板：窗口外框、左侧栏、首页，和首页上能打开的菜单、弹窗。

## 怎么看

```bash
npm run panels:preview                     # 装进真的软件窗口里点着看，只用示例数据，不联网
npx vite -c xingmang/panels/vite.config.ts # 浏览器里看，改了马上变
npm run panels:compare -- --mockup <界面稿文件夹> [--out <放图的文件夹>] [画面名的一部分]
```

`?scenario=<画面名>` 直接打开某一张，`&platform=macos` 看 Mac 的排法。云端容器里比对要先设 `XINGMANG_E2E_CHROMIUM=/opt/pw-browsers/chromium`。

界面稿的源码在分支 `claude/project-thread-60tpw4` 的 `design/1.0-mockup`，只给比对用，不合进主线，不要从那里引用文件。取出来放到仓库外面：

```bash
git fetch origin claude/project-thread-60tpw4
git archive -o ../mockup.tar FETCH_HEAD design/1.0-mockup
mkdir ../mockup && tar -xf ../mockup.tar -C ../mockup
npm run panels:compare -- --mockup ../mockup/design/1.0-mockup 登录1   # 只比名字里带“登录1”的
```

浏览器打开 `local.html#<页面编号>` 能直接看界面稿。

## 目录

| 目录 | 放什么 |
|---|---|
| `app/` | 窗口外框、左侧栏、账号菜单、消息、搜索、公告、重新登录；页面标题栏（`PageHeader`）、应用的外框和左栏（`AppLayout`）、设置弹窗的外框（`SettingsDialog`）；开放了哪些（`features.ts`）、左侧栏有哪些入口（`navigation.ts`）、返回到哪里（`page-trail.ts`） |
| `ui/` | 公用部件。不许引用 `app/`、`pages/` |
| `pages/<页面>/` | 一页一个文件夹：画面、参数类型、纯逻辑、自己的样式 |
| `styles/` | `tokens.css` 是颜色、阴影、字体的唯一出处；其余几份是公用部件的样式。某一页自己的样式放在那一页的文件夹里，由页面自己引入 |
| `assets/<页面>/` | 只有这一页用的图；几页都用的由界面线程放 |
| `fixtures/<页面>.ts` | 示例数据，只给预览、比对和测试用 |
| `preview/pages/<页面>.tsx` | 这一页在预览里怎么打开、有哪些画面，自动收集 |
| `preview/`、`testing/` | 预览入口、比对脚本，不进安装包 |

## 写一页的规矩

- **页面只收参数，不自己取数。** 数据和动作都从参数进来，页面里没有联网、没有宿主桥、没有密钥。接后端时另写一层把 `@xingmang/core` 的结果转成参数；这里只许 `import type`。
- 颜色、阴影、字体只用 `tokens.css` 里的，深色只换那一张表，不在页面里写深色专用的颜色（图片上的字除外）。
- 主面板是一个容器（`container: xm-main / size`）。按面板的宽高排版，用 `@container` 和 `cqi`、`cqb`，不要按整个窗口算，左侧栏展开和收起时宽度不一样。
- 最小窗口 960×560：不许横向滚动，主要按钮不许掉出去。窗口窄于 1180 时左侧栏自动收成图标。
- 一行几张卡片用 `useFitCount`：放不下的不画，键盘就走不到看不见的地方。
- **界面显示的就是会发出去的。** 界面不替客户换值：编号在列表里找不到，就当作没选。原来选的已经没有了，由传数据的那一层定好换成什么、存回去、再传进来（写法见 `pages/home/composer-state.ts` 的 `settleSelection`）。
- 退回时只用工具标明的默认值，不拿列表里的第一个或最后一个顶替。权限只许退回“每次都问”（`ask`），没有就空着，不能发送；不许悄悄调高。
- **选项还在读、或者没读到时，不许替客户定。** 那时列表是空的，不代表客户选的没有了。先原样留着，读到了再定，不然客户选好的会变成默认的。`settleSelection` 遇到空列表会原样留着，照着写的别处也要这样。
- 权限列表是空的，一律不能发送。报不出权限档位的工具由主程序标成“暂不可用”，菜单里灰掉。
- Claude Code 的“计划”在菜单里跟权限放在一起，这是照官方的样子。接数据时它是单独的交互方式（`interactionMode`），不写进 `permissionMode`。
- 返回按钮写着回到哪里，由外面传进来（`BackTarget`），页面不自己猜。左侧栏里直接能到的页面不放返回按钮。
- 菜单用 `Popover`，弹窗用 `Dialog`，提示条用 `useToast`。它们已经管好焦点、Esc、点空白处关闭和盖住窗口按钮的问题，别自己再写一套。
- 提示条在窗口最底下，出现一阵子自己淡掉，只放告诉一声就行的话。要客户处理的（没发出去、要确认、跟钱有关）写在输入框的位置或出事的那一处，处理完才消失；页面顶上不横着放整条的提示。
- 要客户做决定的弹窗不写 `closeOnScrim`；不能关的不给 `onClose`。
- 里面有一块自己滚动的，只写 `overflow: hidden auto`，滚动条的样子在 `styles/base.css` 里统一画。不要写 `scrollbar-width: thin` 和 `scrollbar-color`：写了公用的那几条就不算数，Windows 上会变回带箭头的系统滚动条。弹窗下面那排按钮用 `.xm-dialog-actions`，内容长的时候会一直停在底部。
- 编号、代码、命令这类等宽字用 `var(--font-mono)`，或者直接写 `<code>`、`<pre>`，不要自己写字体名。
- 余额、用量、到账、返利、套餐额度是账号里的钱，按美元写 `$`；付出去的钱（下单、订单、发票）按付款时的货币写，多数是 `¥`。
- 每个只有图标的按钮都要有 `label`。
- **没开放的入口不显示，不画成灰的，也不留着点了没反应。** 哪些开放由接主程序的那一层定一份名单（`app/features.ts` 的 `OpenFeatures`），同一份传给左侧栏、账号菜单、搜索和首页；名单里没写的一律当作没开放。新加一个会打开别处的入口，先在 `featureIds` 里给它一个编号，再用 `openFeatures.has(…)` 包住。
- 名单只管入口，不管数据。功能没开放时，传进来的数据也要是关着的（例如 `teamworkEnabled` 传 `false`、`desktopControl` 传 `off`）；已经选上的技能、正在听写照样显示，因为界面显示的就是会发出去的。
- 打不开分两种。只有一页画不出来用 `pages/error/PageError.tsx`，左侧栏还在：每一页外面包一层 `app/PageBoundary.tsx`，换页和重新加载都走 `app/page-visit.ts`，拿 `visit` 当 key（写法见 `preview/PreviewApp.tsx`）；整个界面都画不出来由主进程换到 `pages/crash/CrashPage.tsx`。后面这一页要在别的都坏了的时候还能打开，所以不读账号、余额和设置，不引用别的页面，也要单独构建一次：跟主界面放在一次构建里，两边会共用同一个脚本文件，那个文件坏了就一起打不开。
- 左侧栏的名字和先后在 `app/navigation.ts`，正式界面和预览都用这一份。以后开放了哪个，它直接出现在原来的位置。客户的作品也能放进去：编号写成 `work:` 加作品编号，图标、底色和 `color` 由接线的那一层经 `pinnedSidebarApps` 的第三个参数给，应用中心开放了才显示。
- 图标从 `ui/icon-data.ts` 取，缺了就在 `scripts/generate-icons.mjs` 里加名字重新生成，不要从 `lucide-react` 引：仓库里那一版有些图形不一样。

## 做一页的步骤

1. 在 [`testing/mockup-pages.md`](testing/mockup-pages.md) 找到这一页的画面和界面稿里的源码文件。
2. `testing/mockup-states.json` 已经写好 504 张画面各自怎么打开：`page` 是页面编号，`script` 是打开以后做的动作。
3. 建 `pages/<页面>/`，照首页分成画面、参数类型、纯逻辑、样式四份，示例数据放 `fixtures/`。
4. 新建 `preview/pages/<页面>.tsx` 登记这一页的画面，写法见下一节。软件一打开就要在的弹窗，画面里要一开始就开着，不要只试点出来的那种。
5. 跑比对。没通过就看 `--out` 文件夹里的“差别”图，红的地方就是不一样的。

公用部件和公用样式（`app/`、`ui/`、`styles/`）只由界面线程改。不够用先说，不要在自己的页面里另做一套。

## 登记一页的画面

一页一个文件，默认导出 `definePreviewPage({ … })`。`preview/pages/` 里的文件自动收进来，没有总名单要改。

```tsx
import { sampleBots } from '../../fixtures/bots'
import { BotsPage } from '../../pages/bots/BotsPage'
import { definePreviewPage } from '../preview-page'

export default definePreviewPage({
  id: 'bots',
  place: 'main',
  data: { bots: sampleBots },
  scenarios: {
    应用7_Bot_全部Bot: {},
    应用7_Bot_深色: { theme: 'dark' },
    应用7_Bot_某个空状态: { data: { bots: [] } },
  },
  draw: ({ bots }, { back, goTo }) => <BotsPage bots={bots} back={back} onOpenHistory={() => goTo('history')} />,
})
```

- `id`：左侧栏、搜索里有这一页的，用同一个编号（`app/navigation.ts`），点过去就是它；设置里的页用 `app/settings.ts` 的编号；一段对话叫 `conversation`。左边要亮别的一项时写 `highlightId`，例如对话写 `history`。
- `place`：`main` 换掉主面板；`settings` 是设置弹窗里的一页，只画右边，最外层用 `SettingsPage`；`over` 盖在首页上；`window` 占住整个窗口，例如登录。`settings` 和 `over` 底下垫着首页，每张画面都要写 `scene`（`preview/sample-scenes.ts`），不然首页大图跟着今天的日期变，比不过。
- `data` 是从别处点进来时用的示例数据，某张画面不一样就在那张里写自己的 `data`。两张画面只差点一下的，写 `open: '按钮的名字'`，打开以后自动去点。
- 应用中心用 `context.pinnedAppIds` 和 `onPinnedAppsChange` 改左侧栏显示哪几个应用。
- 画面就是首页、只是多了几样东西的，写 `useHome`：一个 hook，返回安装进度条、小鸟、示例数据标签、左侧栏记号这些（`HomeExtras`），状态放在自己的文件里。消息条数跟平时不一样的写 `messages`。
- 要记住状态（选了哪项、开着哪个弹窗），在这个文件里写一个组件，`draw` 返回它。
- 还没做的动作一律接 `context.notYet`。

## 几个人同时写，怎么加不撞

- **画面登记、浏览器用例、示例数据、样式、图片都是一页一个文件**，新建自己的就行：`preview/pages/<页面>.tsx`、`e2e/panels/<页面>.mjs`、`fixtures/<页面>.ts`、`pages/<页面>/<页面>.css`、`assets/<页面>/`。前两样自动收集。
- 页面的样式由页面组件自己 `import './<页面>.css'`，不加进 `styles/index.css`。类名用自己这一页的前缀，不用 `xm-`，那是公用部件的。
- 字号照常写 `font-size: 14px`，颜色用 `tokens.css` 里的名字，“大字模式”和“增强对比度”就都有效：打包时 `scripts/large-text.ts` 给 20px 以内的字号加上一个平时为 0 的量，对比度由 `tokens.css` 换一组颜色。所以放字的一行别把宽度写死到刚好，留两个像素的余地；直接写死的颜色不会跟着变。
- 变更说明一个 PR 一个文件，放 `changes/unreleased/`。
- 门禁按文件夹扫，没有名单要加。
- 下面几样只有一份，由界面线程改，要什么发消息给它：图标（`ui/icon-data.ts`，整份重新生成）、画面清单（`testing/mockup-states.json`，跟着界面稿整份换）、入口名单（`app/features.ts`、`app/navigation.ts`、`app/settings.ts`）、颜色（`styles/tokens.css`）。

## 界面稿里的写法换成什么

| 界面稿 | 这里 |
|---|---|
| `class="b"`、`b p`、`b q`、`b d` | `Button` 的 `plain`、`primary`、`quiet`、`danger` |
| `class="ib"` | `IconButton`，必须给 `label` |
| `class="sw"`、`class="seg"` | `Switch`、`Segmented` |
| `class="mr"` | `MenuRow` |
| `class="pop"`、`layer('pop-…')` | `Popover` |
| `class="dim"` 加一块居中的卡片 | `Dialog`，弹窗里再开弹窗直接套着写 |
| `setdlg(…)`、`SP.<页>` | `place: 'settings'` 加 `SettingsPage`，标题自动跟左边的名字一样 |
| `hdr(…)`、`chead(…)` | `PageHeader`，带返回按钮的给 `back` |
| `acol(…)`、`sch(…)`、`class="pjh"`、`class="gl"` | `AppLayout`、`ColumnSection`、`ColumnFolder`、`ColumnHeading`，一行用 `ColumnEntry` |
| `bdy(…)` 收起展开 | `ColumnSection`、`ColumnFolder` 自带 |
| `sgn(…)`、`class="wt"`、`class="wqn"` | `StatusMark`、`PendingTag`、`CountBadge` |
| `bkb()` | `BackButton` |
| `class="scr"`、`class="fo"` 的输入行 | `ScrollArea`、`Field` |
| `I('名字', 大小)` | `<Icon name size />` |
| `r`、`c`、`g`、`sb`、`a` 这些排版缩写 | 写进这一页自己的样式，不照搬缩写 |

| 界面稿的颜色名 | 这里 |
|---|---|
| `--ink2`、`--ink3`、`--line2`、`--fill2` | `--ink-2`、`--ink-3`、`--line-2`、`--fill-2` |
| `--win`、`--main`、`--pop` | `--window`、`--panel`、`--popover` |
| `--pri`、`--prit`、`--sel`、`--nav` | `--primary`、`--on-primary`、`--selected`、`--nav-selected` |
| `--ok`、`--err`、`--goldbg`、`--goldln`、`--bar` | `--success`、`--danger`、`--gold-fill`、`--gold-line`、`--track` |
| `--sh`、`--sh2`、`--hi` | `--shadow-card`、`--shadow-popover`、`--highlight` |

## 容易踩的地方

- 界面稿的位置是按 1440×900 写死的数。照着数字抄能通过比对，窗口一变就乱。先按面板的宽高排，再用比对核。
- 行高漏写最常见：每行只差两像素，几段加起来就过不了。报“位置差”而且越往下越大，先查行高。
- 改了公用样式，要把已经做好的画面全部重比一遍。
- 余额这类从服务器读来的数，还没读到或读失败都传 `null`，画面写“—”。正在读时另传 `balanceLoading: true`，画面转圈；读失败不传，画面给重新读取的按钮。读的那一方要有超时，超时算读失败，不然会一直转圈、点不到重新读取。不要用 0 顶替，客户会以为钱没了。
- `Dialog` 居中会算出半个像素，字会发虚，用 `topPercent` 对到整数。
- 编号、代码、命令用 `var(--font-mono)`，同时写 `font-variant-ligatures: none`。
- 中文引号由单独一份字体画，不要改 `--font` 的顺序。

## 做完一页怎么算完

1. `preview/pages/<页面>.tsx` 里有这一页的全部画面，键用 `testing/mockup-states.json` 里的名字，写错了用例会红。
2. `npm run panels:compare` 通过：字的位置差不超过 1 像素，字号、粗细、颜色一样，明显不同的点不超过 0.5%（首页实测最多 0.21%）。
3. 960×560、1100×700、1920×1080 各看一张，没有切掉、没有重叠；深色看一张。
4. 有逻辑的写成纯函数加用例，页面用 `renderToStaticMarkup`。要真的点、要看焦点的，写进 `e2e/panels/<页面>.mjs`（照 `login.mjs`），`e2e/panels-overlays.test.mjs` 会自动收进来，跟大家共用一个浏览器。
5. `npm run typecheck`、`npx vitest run xingmang/panels`、`node --test scripts/verify-panels-boundary.test.cjs scripts/verify-renderer-style.test.cjs`。

比对脚本不比动画，也不比雨、雪、烟花、花瓣（每次飘的位置都是随机的），这几样要用眼看。

## 还没做的

- 窗口最大化以后按钮换成“还原”：参数（`maximized`）已经留好，接主程序时传进来。
- 字体（含 `assets/fonts/` 里的 JetBrains Mono，OFL 1.1）、图标、各家标志写进第三方许可清单：第一次进安装包之前。
- 弹窗盖在画布上面：画布是单独的窗口，盖不住，做画布那一批之前先商量办法。
- 新建对话和帮助的快捷键（搜索的 Ctrl K 已做）。
- Windows、Mac 真机上的字体粗细和 125%、150% 缩放：还没人看过。
