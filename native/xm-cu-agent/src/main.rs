//! 电脑操控助手。由星芒的主进程起，标准输入输出是它们之间唯一的一条路：没有窗口、没有端口、不写文件、不联网。
//!
//! 不带参数只能看有哪些软件；客户点了“允许一次”，主进程才会带着 `--operate` 另起一个。双击它什么也不会发生。
//! 判断都在 `xm_cu_agent` 里，这里只有真的去问系统、真的动鼠标键盘的那几个接口（`win/`），用例碰不到。

#![windows_subsystem = "windows"]

use std::process::ExitCode;

#[cfg(windows)]
mod win;

#[cfg(windows)]
fn main() -> ExitCode {
    win::run()
}

/// Mac 那一份另做，见 docs/1.0/20-desktop-control.md 第 10 节。
#[cfg(not(windows))]
fn main() -> ExitCode {
    ExitCode::FAILURE
}
