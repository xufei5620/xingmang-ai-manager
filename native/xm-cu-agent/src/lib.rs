//! 电脑操控助手里只管判断和说话的那一半，不碰系统。
//!
//! 看屏幕、动鼠标键盘的那几个系统接口只在可执行文件自己的模块里（`src/main.rs`、`src/win/`），这里只有
//! `desktop::Desktop` 和 `desktop::Hands` 两个接口。用例和 `examples/dry.rs` 接的都是编出来的假桌面，
//! 真的那一份它们连都连不到。做法见 docs/1.0/20-desktop-control.md。

#![forbid(unsafe_code)]

mod base64;
pub mod desktop;
#[cfg(any(test, feature = "fake"))]
pub mod fake;
pub mod files;
pub mod gate;
pub mod geometry;
pub mod keys;
pub mod pattern;
pub mod placement;
pub mod protocol;
pub mod roles;
pub mod rules;
#[cfg(test)]
mod rules_tests;
pub mod server;
#[cfg(test)]
mod server_tests;
pub mod session;
#[cfg(test)]
mod session_tests;
pub mod watch;
