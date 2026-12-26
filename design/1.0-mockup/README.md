# 1.0 界面稿源码

只给 `xingmang/panels` 的截图比对用，**不合进 `main` 和 `v1-orca`，不进安装包**。真实界面写在 `xingmang/panels/`，不要从这里引用文件。

- 直接看：用浏览器打开 `local.html#<页面编号>`，不用联网。
- 比对：先把这个文件夹导出到仓库外面，再运行 `npm run panels:compare -- --mockup <导出的文件夹>`。

```bash
git fetch origin claude/project-thread-60tpw4
git archive -o ../mockup.tar FETCH_HEAD design/1.0-mockup
mkdir ../mockup
tar -xf ../mockup.tar -C ../mockup
# --mockup 填 ../mockup/design/1.0-mockup
```

里面的人名、金额、邮件、订单都是示例。`fonts/` 是 Fontsource 打包的 Inter、JetBrains Mono、Noto Sans SC、Noto Serif SC，都是 OFL 许可，许可证在各自文件夹里。各家标志归各自的公司。

`conversation-states.md` 是对话页每种状态、批准卡片和 Markdown 的规则。`crash-fallback.md` 是界面出错时兜底页的规则。`mockup-states.json` 和 `mockup-pages.md` 是跟这份源码对应的画面清单和分批表，以这里的为准，照抄到 `xingmang/panels/testing/` 用。
