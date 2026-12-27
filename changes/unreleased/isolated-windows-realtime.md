## 开发

- 作品网页跟群聊的网页预览用同一道限制：网页自己的脚本开始跑以前先拿掉实时通话的接口（`electron/isolated-window.ts` 的 `removeRealtimeCalls`），放不上就不打开；整个软件不再提前查网页里写的外面的地址。
