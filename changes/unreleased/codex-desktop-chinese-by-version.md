## 开发

- Codex 桌面端认中文多一道兜底（`codex-desktop-locale.ts` 的 `codexDesktopShipsChineseByVersion`）：26.1201 及以后的版本，
  文件里没认出中文（OpenAI 又挪了中文文件的位置）也照有中文办，默认打补丁、自动设中文照常，配置页不再出「请更新 Codex
  桌面端」，`chineseResources.inferredFromVersion` 标出是按版本推的，主进程每个版本在运行日志里记一次
  `codex-desktop.locale.inferred`，看到它就该补认法了。认得出的照旧走文件；26.1201 以前、版本读不到的照旧按文件判。
  #2437 的目录头超过 8 MB 也算认不出：26.1201 起同样按版本当有，`codex-desktop.locale.asar-header-too-large` 那句日志改成
  「未能从文件认出中文资源」；它那两条用例分开钉文件这一层（`frontendChunk`）和版本兜底。
- 起因：yoyo 2026-12-15 截图，Codex 26.1212.2500.0 配置页报「缺少完整中文资源」。在他电脑上拆 26.1212.4238.0：中文还在
  `webview.asar` 的 `webview/assets/locales/zh-CN.keys.<h>.<h>.json.codex-gzip`、`app.asar` 的 `native-menu-locales/zh-CN.json`、
  `app/locales/zh-CN.pak`，开关代码 72216192 / enable_i18n / locale_source 都在，main 上的认法（#2307 / #2310）认得出；
  报错的是只看 `app.asar` 的 0.2.26（推测）。26.1212 的 Windows 版已是 OpenAI 自己的 OWL 运行时（`app/ChatGPT.exe` + `chrome.dll`）。
