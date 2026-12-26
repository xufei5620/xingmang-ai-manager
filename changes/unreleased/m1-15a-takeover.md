## 开发

- M1-15a：新增 1.0 接管写入端（`recovery-takeover.ts`、`media-root-setup.ts`、`recovery-stored-clips.ts`），写出的收件箱和根表与 0.2.28 互读；还没有接进启动流程。
- `recoverySnapshot` 在 1.0 接管策略下会补登退回旧版期间新增的任务，并认领旧版已经取回的成片；不传策略时与 0.2.28 行为一致。
