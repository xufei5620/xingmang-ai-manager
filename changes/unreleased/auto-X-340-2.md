## 开发

- X-340 第二轮在应用中心增加「照样显示」。只在确认记录损坏时提供，客户确认后保留这份记录的原始字节并重新开始记录。暂时读不到、超过读取上限或版本不识别时只允许重读。
- 接入位置为 `electron/ai-asset-metadata-store.ts`、`electron/ai-media-asset-service.ts` 和 1.0 的 `works` 接口。
