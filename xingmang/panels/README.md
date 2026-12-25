# xingmang/panels（1.0 新界面）

React 19 + 自己的 Vite 入口，跟现在的 `src/renderer-v2/` 并存，还没接进主程序。现在有的是样板：窗口外框、左侧栏、首页，和首页上能打开的菜单、弹窗。

## 怎么看

```bash
npm run panels:preview                     # 装进真的软件窗口里点着看，只用示例数据，不联网
npx vite -c xingmang/panels/vite.config.ts # 浏览器里看，改了马上变
npm run panels:compare -- --mockup <界面稿文件夹> [--out <放图的文件夹>] [画面名的一部分]
```

`?scenario=<画面名>` 直接打开某一张，`&platform=macos` 看 Mac 的排法。

## 目录

| 目录 | 放什么 |
|---|---|
| `app/` | 窗口外框、左侧栏、账号菜单、消息、搜索、公告、重新登录 |
| `ui/` | 公用部件。不许引用 `app/`、`pages/` |
| `pages/<页面>/` | 一页一个文件夹：画面、参数类型、纯逻辑、自己的样式 |
| `styles/` | `tokens.css` 是颜色、阴影、字体的唯一出处；`ui.css`、`shell.css`、`dialog.css` 是公用样式 |
| `fixtures/` | 示例数据，只给预览、比对和测试用 |
| `preview/`、`testing/` | 预览入口、比对脚本，不进安装包 |

## 写一页的规矩

- **页面只收参数，不自己取数。** 数据和动作都从参数进来，页面里没有联网、没有宿主桥、没有密钥。接后端时另写一层把 `@xingmang/core` 的结果转成参数；这里只许 `import type`。
- 颜色、阴影、字体只用 `tokens.css` 里的，深色只换那一张表，不在页面里写深色专用的颜色（图片上的字除外）。
- 主面板是一个容器（`container: xm-main / size`）。按面板的宽高排版，用 `@container` 和 `cqi`、`cqb`，不要按整个窗口算，左侧栏展开和收起时宽度不一样。
- 最小窗口 960×560：不许横向滚动，主要按钮不许掉出去。窗口窄于 1180 时左侧栏自动收成图标。
- 一行几张卡片用 `useFitCount`：放不下的不画，键盘就走不到看不见的地方。
- **界面显示的就是会发出去的。** 界面不替客户换值：编号在列表里找不到，就当作没选。原来选的已经没有了，由传数据的那一层定好换成什么、存回去、再传进来（写法见 `pages/home/composer-state.ts` 的 `settleSelection`）。
- 退回时只用工具标明的默认值，不拿列表里的第一个或最后一个顶替。权限只许退回“每次都问”（`ask`），没有就空着，不能发送；不许悄悄调高。
- 菜单用 `Popover`，弹窗用 `Dialog`，提示条用 `useToast`。它们已经管好焦点、Esc、点空白处关闭和盖住窗口按钮的问题，别自己再写一套。
- 要客户做决定的弹窗不写 `closeOnScrim`；不能关的不给 `onClose`。
- 每个只有图标的按钮都要有 `label`。
- 图标从 `ui/icon-data.ts` 取，缺了就在 `scripts/generate-icons.mjs` 里加名字重新生成，不要从 `lucide-react` 引：仓库里那一版有些图形不一样。

## 做完一页怎么算完

1. 在 `preview/scenarios.ts` 加上这一页的画面，键用 `testing/mockup-states.json` 里的名字。
2. `npm run panels:compare` 通过：字的位置差不超过 1 像素，字号、粗细、颜色一样，明显不同的点不超过 0.5%（首页实测最多 0.21%）。
3. 960×560、1100×700、1920×1080 各看一张，没有切掉、没有重叠；深色看一张。
4. 有逻辑的写成纯函数加用例，页面用 `renderToStaticMarkup`。要真的点、要看焦点的，加到 `e2e/panels-overlays.test.mjs`。
5. `npm run typecheck`、`npx vitest run xingmang/panels`、`node --test scripts/verify-panels-boundary.test.cjs scripts/verify-renderer-style.test.cjs`。

比对脚本不比动画，也不比雨、雪、烟花、花瓣（每次飘的位置都是随机的），这几样要用眼看。
