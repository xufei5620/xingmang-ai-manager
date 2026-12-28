## 开发

- Windows 单测从六台分到七台，每个文件的用时按 #2752 三轮重量过：1.0 的 canvas-video、service-drafts、canvas-service 三份原来没登记，全分在第六台，跑满 15 分钟被掐断。时限没动，用例一条不少
- 两条抢跑的用例改成等真的发生的事：画布素材翻页、换账号时切断 Codex 的请求
