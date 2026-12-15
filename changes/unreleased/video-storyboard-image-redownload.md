## 开发

- 视频页分镜「AI 生成图片」出图扣过费、照链接没下下来时，那一镜的红字下面放「重新下载」（下载中「正在重新下载…」），
  旁边小字「图片仍可重新下载，不会再次产生扣费」，字全用对话页现成的。点了走 `chat:retry-image-download`，拿画图那一次的请求号
  让主进程照留着的链接再下一次，不发生图请求、不扣费；下成了跟当时就下成一样换上这张图，没成按原因换说明（链接失效、换过账号时按钮去掉）。
  `project.ts` 新增 `drawDownload`（只在这一次打开页面时有、不存）、`setVideoStudioShotDrawDownload`、`recoverVideoStudioShotDrawing`。
  发版前复查第 4 块 C4-10（yoyo 回「第四块字全按推荐」）。
