## 开发

- 登录时 WorkBuddy 不再被自动连两次：密钥那一轮写完首页先重画，认出 WorkBuddy 的那一次（`detect`）先开始连，
  登录那一轮（`connectExternalAfterLogin`）随后读到的检测结果里它还是从没配置过，以前不看 `autoConnectAttempts`
  就再连一遍；第二次被主进程 `assertAutomaticTarget` 拦下，没有重复写，但多发一轮读密钥、列型号的请求，运行日志里
  还多一行「WorkBuddy 自动连接（登录后）：连接失败，…已有配置或正在运行」，跟实际连好的结果对不上。现在登录那一轮
  遇到已经试过的同一份安装就跳过（`useToolInstall.tsx`），浏览器用例 `app-check.mjs` 钉住只写一次、只记一行。
