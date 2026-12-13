# 星芒无限画布 v2（节点式 AI 媒体工作流）

架构、安全边界和验收门禁见 [`../docs/CANVAS-V2-PLAN.md`](../docs/CANVAS-V2-PLAN.md)，第三方来源见 [`../docs/CANVAS-THIRD-PARTY.md`](../docs/CANVAS-THIRD-PARTY.md)。

> **落点说明**：v2 位于主仓 `canvas-v2/` 目录；根项目的 `npm run canvas:prepare`
> 会用根构建依赖生成并复制 `dist-canvas/`。本目录仍可独立安装依赖和开发。

## 开发

```bash
cd canvas-v2
npm install
npm run dev        # 浏览器演示模式：文件走下载/选择，不连接生产服务
npm run build      # tsc + vite，产物在 dist/
```

浏览器演示模式不读取登录会话、不签发分组 Key，也不执行真实 AI 请求；桌面宿主中的分组协调、主进程运行服务和账号资产隔离才是生产路径。

桌面上的端到端冒烟在仓库根目录跑（先 `npm run compile`；只在 Windows 上跑，别的平台打印 SKIP，Windows CI 每次都跑）：

```bash
node e2e/canvas-kernel-smoke.mjs
```

## 桌面时间轴编解码

正式桌面构建设置 `XINGMANG_RENDERER=v2`。只有内核时间轴宿主静态导入 `../../timeline/composition-binding` 时，Vite 才接到桌面自有的 [按需加载器](../src/renderer-v2/features/video-studio/canvas-timeline/load.ts)。锁定的内核不含这个入口时，构建不会引入该模块。启用成片仍需按 T13 正式同步支持此接口的上游版本。网页构建与旧版界面不接入。

- 适配器复用视频工作台的 Mediabunny、字幕布局、分块输入输出和实际编码能力探测。只接收已绑定的字节读取函数、画布及按位置写入函数，不接受素材路径和网址，不增加 IPC。项目、账号、站点或窗口失效会阻止旧任务继续。
- 成片固定为 MP4，画面依次测试 H.264、VP9、AV1，有声音时依次测试 AAC、Opus。播放器对这些组合的支持不同。没有适用编码器就停止导出，只有原本无声或全部静音的时间轴才省略音轨。
- 同步后运行 `npm run canvas:prepare` 并设置 `XINGMANG_REQUIRE_CANVAS_DIST=1` 检查网络、凭据和来源。渲染边界测试会核对绑定范围并用真实内核类型检查适配器。产物清单应包含独立加载的编解码模块与对应的第三方包。

## 当前状态（生态增强 v1）

- 10 类核心媒体节点、类型化端口、节点注册表和未知节点降级占位。
- Undo/Redo、复制/粘贴/重复、分组/解组、自动布局、资产拖入和三套原创模板。
- 主进程 DAG 运行服务：有界并发、取消、缓存、运行历史、候选预览/采纳、下游增量失效。
- 支持全部、仅变更、选中链路、运行到节点四种运行范围；采纳候选只标记下游为待更新，不自动触发付费任务。
- 当前账号专属的本地资产库，存放在安装根目录 `output/`，支持重启恢复和右键操作。
- Schema v2、v1 迁移、敌意输入修复，以及可携带本地图片的有界 `.xingcanvas` 项目包。
- 默认暗色画布，首帧、节点、媒体区、Controls 和 MiniMap 使用同一主题。

## 桌面宿主边界

- 画布 renderer 运行在独立 sandbox 窗口中，CSP 禁止网络连接。
- API Key、access token、refresh token 和供应商请求只存在于 Electron 主进程。
- 桌面资产按当前登录用户隔离，账号切换会取消旧账号的在途任务。
- `.xingcanvas` 导入由主进程预览、校验、暂存和提交；浏览器模式只提供轻量 JSON 兼容格式。

## 开发纪律

- 测试绝不对生产 `xm.solov.cc` 发真实请求（T12）；引擎和模型层保持零框架依赖，便于纯函数测试。
- renderer 不接触 API Key、session token 或生产 API；所有 AI/资产操作经独立、有界、校验 sender 的宿主 IPC。
- 产物必须使用相对路径（`base: './'`，受自定义协议加载约束）。
- GPL/AGPL、限制许可和无许可证来源只作 idea-only 调研；React Flow Pro 付费示例不复制。
