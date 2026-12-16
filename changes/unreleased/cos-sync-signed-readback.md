## 开发

- 存储桶上锁准备：同步作业读桶改成带同步密钥签名（`scripts/cos-sync-utils.cjs` 的 `createCosStore`，上传前查有没有、
  上传后完整读回、读候选清单都算），只有 `OVERWRITABLE_POINTER_KEYS` 那十份上锁后仍公开的清单照旧不带凭证读。
  正式发布的 `cos-sync`、`cos-sync-api` 和各个离线包同步都走这一处。桶改私有读以前必须先合；同步密钥要有
  GetObject、HeadObject（`docs/cos-sync-policy.json` 本来就有，上锁前在腾讯云核一眼，见 `docs/COS-SYNC.md`「读回带凭证」）。
