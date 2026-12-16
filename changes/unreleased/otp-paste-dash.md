## 开发

- 6 格验证码输入框把横杠跟空白一样去掉（`OtpCodeInput.tsx` 的 `cleanOtpCharacters`，粘贴整句时 `extractPastedOtpCode` 第二轮也去横杠）。
  #2349 换成 6 格框以后，从验证器、密码管理器粘贴「123-456」会先截成「123-45」，两步验证再报「请输入验证器里的 6 位数字」；
  #2393 加的整句取码也认不出「123-456」（按标点切开只剩两段 3 位），照旧落到逐字输入。`parseTwoFactorCode` 本来认这个写法，
  邮件验证码里也没有横杠。新加用例 `drops the dash an authenticator or password manager copies…`，改之前红。
  0.2.27 发版前复查第 2 块。
