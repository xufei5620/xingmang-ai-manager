## 开发

- 窄条图标的名字提示画在侧栏里，侧栏是拖窗口的地方。Electron 45（#1508）起 `app-region` 会传给子元素，也传给浏览器垫在提示底下、铺满窗口的 `::backdrop`，提示开着时整个窗口都只当是在拖窗口（W32）。`.xm-tooltip-panel` 自己写 `no-drag`，它的背板不画出来：少了前一行，提示盖着的那一块照样点不动；少了后一行，整个窗口点不动，或者提示开着时顶栏拖不动。
- `app-check.mjs` 每条用例收尾时核对这条用例里弹出来过的提示、菜单和弹窗（`e2e/dragging-popup-recording.mjs`）：在侧栏、顶栏里弹出来又漏写的会红。CI 的 Chromium 不认拖动区，真点击仍以真机为准（`docs/RELIABILITY-CHECKLIST.md` R01）。
