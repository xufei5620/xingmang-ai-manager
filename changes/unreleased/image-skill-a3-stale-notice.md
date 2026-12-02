## 开发

- 画图技能：客户改过技能文件、自动更新不动它们时，首页给一句带「更新」的提示（「星芒画图 skill 优化需求」A3 的界面那一半，
  yoyo 12-02 回「这些都按照建议」）。`account:sync-managed-cli-keys` 的结果新加 `imageSkillStale`：32 位十六进制的一串字
  （`xingmangAiSkillStaleFingerprint`，这一版随包的文件加上哪几个文件夹的哪几个文件对不上），不带路径、文件名和客户写的内容；
  首页凭它在提示区出一句（`features/tools/image-skill-stale.ts`），右边「更新」和「×」。点「×」把这串字记进 localStorage，
  同一串不再出；下一版技能文件有更新、或者他又改了别的文件，这串字变了才再提示一次。**新加一条主窗口通道
  `account:update-image-skill`，不带参数**：换哪几份、换成什么都由主进程照随包的文件定（`updateStaleXingmangAiSkillCopies`，
  #2247 已经在 main 上），界面给不了路径也给不了内容；算账号工作（同一个文件夹里放着当前账号的画图密钥）。结果只有
  `updated` 和 `busy` 两项：没换成的原话带着本机路径，只进运行日志（`xingmang-ai-skill.update`），界面按「是不是文件被占着」
  挑固定的两句之一。
