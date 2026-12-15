## 开发

- 改密码没改成时不再清画图技能密钥（`ipc/handlers/account.ts` 的 `clearSkillSecretsWhenAccountChanged` 只在换了人、退出时清）。
  #2350 加了「当前是历史账号就清」，那时历史账号不能画图；#2364 让历史账号也签画图那一把以后，历史账号改密码失败（原密码
  输错、超时）人还登着，三个工具里的画图密钥被清掉，没人再补，要等重启或重新登录。登录、换号以后的同步照旧按新账号重写；
  `main.ts` 换人时那次清没动。新加用例 `keeps a history account's own image Skill secret when its password change fails`，改之前红。
  0.2.27 发版前复查第 2 块。
