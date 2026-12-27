## 开发

- CI：Windows 的 `test:browser` 从一台分到四台跑（`test:browser:1` 到 `:4`）。1.0 的画面用例合到一起以后一台超过 10 分钟；用例一条不少，时限没改，本地仍是整份跑。
- CI：Linux 和 macOS 的 `test:browser` 也按同样四份分开跑：Linux 放到 `linux-renderer-v2-browser` 旁边两台，macOS 由 `macos-test` 跑前两份、两台 `macos-vitest` 各跑一份。整份跑已占去 24 分钟，快到作业时限；用例一条不少，时限没改。
- CI：`test:browser` 再从四份分到六份（`test:browser:5`、`:6`）。画面用例到了三百条，Windows 第二台满 10 分钟被切断，跑到的全过。Linux 两台各跑三份，macOS 仍由 `macos-test` 跑前两份、两台 `macos-vitest` 各跑两份；用例一条不少，时限没改。
