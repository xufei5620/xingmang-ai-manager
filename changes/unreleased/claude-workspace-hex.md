## 开发

- Claude 桌面端 20.12914.0 把安装包里大数字写成十六进制，工作区清单整份读不出来：离线包同步从 2026-12-30 起一直红（#2767），客户端也不替新版 Claude 放 Cowork 工作区。`claude-desktop-component-manifest.ts` 现在认十六进制整数，大小上限和 SHA-256 核对不变。
