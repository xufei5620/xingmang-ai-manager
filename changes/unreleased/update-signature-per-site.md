## 开发

- 更新包签名分站（0.2.27 发版前复查第 2 块第 9 条）：两套包（星芒站、历史站）版本号、文件名一样，又用同一把钥匙签，老签名只签「版本号 + 文件地址 + SHA-512」，能往桶里写东西的人把一个站的清单连包拷进另一个站的目录照样验得过。现在 `publish-release` 给每一项签两个：老格式的 `xingmangSignature` 照签，0.2.26 及更早的客户端照旧能升；新加的 `xingmangSiteSignature` 签的内容多一行站名（`xingmang-update-signature/v2`）。0.2.27 起的客户端（`update-package-signature.ts` 的 `verifyUpdateEntrySignature`，按 `package-site.ts` 定的本包那一站）只认分站签名：只带老签名的当没签名拒装，签的是另一站的报 `UPDATE_SIGNATURE_OTHER_SITE`（客户看到的字跟签名不对一样，没有新字）。
- `scripts/update-manifest-signature.cjs` 的 `sign` / `verify` / `rollback` 都要带 `--site xm|api`，没给、拼错不签不验；`publish-release.yml` 按目录写死站（Linux 只有 `xm`），发完按各自的站再验一遍线上清单。`rollback-release` 退回 0.2.18～0.2.26 只带老签名的星芒站备份时，老签名先验过、再跟 GitHub Release 上同版本的安装包逐字节对上，才补上 `xm` 的分站签名，老签名原样留着；GitHub Release 上没有那个包就原样退回并给黄色提示。历史站备份从 0.2.27 起发布时就带齐两个签名，只验不补。
- 升级冒烟（`upgrade-smoke.cjs`）照发布的签法给假更新源签两个签名，站按打包用的 `XINGMANG_PACKAGE_SITE` 取，装上旧版本后核对它就是这一站的包；`scripts/update-manifest-signature.cjs` 进了 `ci-change-scope.cjs` 的升级冒烟名单。
