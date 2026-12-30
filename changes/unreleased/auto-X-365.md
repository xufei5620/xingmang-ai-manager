## 开发

- X-365（#2562，第一份）调整 1.0 登录页的返回时机和主进程的登录恢复顺序，补充两步验证、取消、过期和迟到回执的模拟用例。涉及 `xingmang/panels/pages/login/LoginPage.tsx` 和 `electron/realm-account-service.ts`。
