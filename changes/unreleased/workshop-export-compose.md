## 用户

- 创作工坊的时间轴可以直接导出成片：剪好的镜头、字幕、配音和配乐一起合成一个 MP4，存进作品库。

## 开发

- 桌面构建把画布内核的 `timeline/composition-binding` 换成 `src/renderer-v2/features/video-studio/canvas-timeline/load.ts`（`canvas-v2/vite.config.ts` 只替换时间轴宿主这一处固定导入，内核同步副本不改），按需加载的 `codecs.ts` 复用创作页「视频」拼片的 mediabunny、字幕排版和挑编码（`compose.ts` 导出 `readableFormats`、`musicFormats`、`mediabunnyEncodeProbe`）。浏览器解码、编码的英文报错换成中文一句；画布读写函数自己的报错（换了账号、已取消）原样交回。
- `canvas-v2/package.json` 登记 mediabunny（与根目录同为 `^1.61.4`，锁文件由 `trim-canvas-lockfile.cjs` 裁出），`docs/canvas-third-party.json`、`docs/CANVAS-THIRD-PARTY.md` 补记 MPL-2.0；网络和凭据两道画布边界门禁把这个目录一起扫，渲染边界门禁另核替换只对时间轴宿主生效、并拿内核接口类型检查加载入口。
- 真浏览器用例（`video-studio/browser-check.mjs` 的 workshop 三条）走内核合成加桌面编解码：剪两段、带字幕和配乐合成后量颜色、字幕和声音，另核宿主报错原样上屏并释放保存、字幕放不下时不开写入。接手 GPT #2375 的 canvas-timeline-export 一组；它按构建标记藏时间轴那套不收（kernel-v0.1.30 起没接合成时只给「保存原片」，不再假装导出）。
