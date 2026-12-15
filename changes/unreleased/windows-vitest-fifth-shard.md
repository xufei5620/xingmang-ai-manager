## 开发

- Windows CI 的 vitest 从四片切成五片（`test:vitest:1~5` 改用 `--shard=i/5`，`quality.yml` 的矩阵加一个 `vitest-5`，上限仍是 15 分钟）。
  12-15 那天四片一起贴着 15 分钟：最近十二次全绿的运行里四片各跑 6.5~14.2 分钟、每一片都有过 12 分钟以上，#2503 的第四片 14.5 分钟，
  #2506 的第二片跑到第 315 个文件被 15 分钟掐掉（没有用例红）。整个 vitest 已到约 41 个机器分钟。
- `scripts/vitest-shards.mjs` 的用时表按这十二次运行（当天 main 每次推送都把上一轮取消了，没有跑完的，所以取 PR 的运行）逐文件中位数重量，
  收 4.5 秒以上的 77 个文件；按新表发五片，每片计划 8.4 分钟，同样十二次的实际用时折算下来每片 6.5~10.6 分钟。
- `electron/system-service.test.ts` 在这十二次里一个文件占 98~225 秒（中位 147），几乎全在 `describe('createSystemService')` 那一段的 123 条用例上。
  这一段按主题搬成三个文件：`system-service.test.ts`（设置读写、Console 密钥与官方账号、查工具与 Git、验密钥，以及后面其余的 describe）、
  `system-service.route-follow.test.ts`（线路偏好、按选中的线路写配置、自动换线路跟着写）、`system-service.model-catalog.test.ts`
  （保存进注入的目录、Codex 型号目录、开机换下架型号、Claude Code 备用型号和 /model 菜单）。三个文件都包在同名 describe 里，
  346 条用例的完整名字一条不差；共用的 `createService`、临时目录和每条之后的复原挪进 `system-service.test-support.ts`。
