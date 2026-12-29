## 开发

- `test:browser` 的画面用例从十片切成十四片（`test:browser:1~14`，`XINGMANG_TEST_SHARD=i/14`）：第二十二批在 Windows 上十片已到 7 到 10 分钟，第二片零失败时撞上 10 分钟上限。单片上限不动，不少跑任何用例；Mac 每台三片、Linux 两台各七片（#2758）。
