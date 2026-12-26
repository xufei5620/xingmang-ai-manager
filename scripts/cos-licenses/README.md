# 存储桶里转发的开源工具的许可文件

星芒的腾讯云存储桶原样转发两样开源工具：Windows 版 Grok CLI（`grok.exe`）和 Mac 版 OpenCode 桌面端（`.app.tar.gz`），
另有语音输入用的两个模型文件（`speech-models/`，见表格下面那段）。
两家的许可都允许转发，条件是许可文字跟着程序走，所以同步脚本把这里的文件一起传进桶，写进各自清单的 `license`
（决定单 D98，yoyo 2026-11-11「决定单照推荐」，即「桶照旧」）。上传和清单格式见 `scripts/cos-license-files.cjs`
和 `docs/COS-SYNC.md`。

除了 `speech-models/NOTICE.txt`，这里的每个文件都是上游原样的字节，不改一个字；`scripts/cos-license-files.test.cjs` 按 SHA-256 钉住。

| 文件 | 许可 | 从哪来 | SHA-256 |
| --- | --- | --- | --- |
| `grok-cli/LICENSE.txt` | Apache-2.0 | `https://www.apache.org/licenses/LICENSE-2.0.txt`。xAI 的 npm 包 `@xai-official/grok` 和 Windows 两个平台包 `grok-win32-x64`、`grok-win32-arm64` 的 1.0.52、1.0.77 都写 `"license": "Apache-2.0"`，但包里不带许可原文（2026-11-11 核过 1.0.77） | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |
| `grok-cli/THIRD_PARTY_NOTICES.md` | 第三方声明 | `@xai-official/grok-win32-x64@1.0.77` 包里的同名文件。`grok.exe` 里嵌着 ripgrep，还移植了 Codex（Apache-2.0）、OpenCode（MIT）的代码，这些声明要随程序带上。2026-11-11 核过 1.0.52、1.0.77（x64、ARM64）、1.0.80 四份，内容一字不差 | `e8785a6098a7ee780cd2db35745b8e53061cfb1b6da19147a308579466ea4e50` |
| `opencode-desktop/LICENSE.txt` | MIT | npm 包 `opencode-ai@1.19.5` 里的 `LICENSE`。2026-11-11 列过 1.19.5 的 `opencode-desktop-mac-arm64.app.tar.gz` 里的文件：只有两个依赖库各自的许可，没有 OpenCode 自己的（`app.asar` 里面没拆开看） | `625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b` |
| `speech-models/NOTICE.txt` | 出处和署名 | 我们自己写的：两个模型各自的原名、作者、原始出处、从哪个仓库哪个修订拷来的 | `5bd56cdaaffbd840a831ddf750fa373635dfc9047dfd50ae9346f37fc7643c4a` |
| `speech-models/SenseVoiceSmall-MODEL_LICENSE.txt` | FunASR Model Open Source License Agreement 1.1 | `https://github.com/modelscope/FunASR/blob/a9eb1a7c89226118a09e79da4226585e601019bf/MODEL_LICENSE` | `31cd43b90a6deee4effd002a4f76f5d591e5b3903992472858b97836acc9d1e5` |
| `speech-models/SenseVoiceSmall-MODEL_LICENSE.md` | 作者对上面那份许可的说明 | `https://github.com/QwenAudio/SenseVoice/blob/995f3f014d60436dd3f0272b1cad4daa6a46d35c/MODEL_LICENSE.md`。写明允许商用，转换、压缩过的权重和让用户单独下载都包括在内，建议分发权重时随附（2026-12-27 取） | `43e61671aac902b3b60ca4f86f66c0e2b682f1326140ff3a7a7f602b184d8f91` |
| `speech-models/silero-vad-LICENSE.txt` | MIT | `https://github.com/snakers4/silero-vad` 的 `LICENSE` | `2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b` |

语音模型没有清单，这四份就放在 `xingmang/offline/speech/1/licenses/sha256-<摘要>/`，比模型先传。FunASR 那份许可要求写明
出处、作者并保留模型原名，不照做许可自动失效，所以 `NOTICE.txt` 不能省，也不能把模型文件改名成别的牌子。

## 什么时候要改

- 上游换了许可或改了声明（比如 xAI 的 `THIRD_PARTY_NOTICES.md` 多了一个库）：把新文件原样拷进来，改测试里钉的 SHA-256，
  再改上表。下一次同步会把新文件传到新的 `sha256-<摘要>/` 目录、清单指过去，旧文件留在桶里不删。
- 要再放一份文件：加进 `cos-license-files.cjs` 的 `LICENSE_SETS`，同上。
- 文件一律存 LF（`.gitattributes`），Windows 和 Mac 两台同步机器算出来的摘要才一样。
