//! Node.js preparation between Queue::dispatch and Queue::runtime_finished.
//! The host supplies fresh, trusted observations. File hints from detect_local,
//! installer exit status and cached npm roots cannot establish readiness.

use crate::{Node, Platform};

mod workflow;
pub use workflow::*;

#[cfg(test)]
mod tests;

pub const PINNED_VERSION: &str = "v24.22.1";
pub const WINDOWS_PUBLISHERS: [&str; 2] = ["OpenJS Foundation", "Node.js Foundation"];
pub const MAC_TEAM: &str = "HX7739G8FX";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Purpose {
    Prepare,
    InstallTool,
    UpdateForCertificates,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Local<'a> {
    /// Trusted probe output. None means missing or unknown, not a failed probe.
    pub node_version: Option<&'a str>,
    pub npm_usable: bool,
    pub detection_failed: bool,
    /// Only true if the selected executable is the verified managed bin/node.
    pub using_managed_node: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Keep,
    Install,
    /// Keep using the previous working installation if this refresh fails.
    RefreshIfPossible,
}

pub type Version = [u64; 3];

fn numbers(text: &str, canonical: bool) -> Option<Version> {
    let mut parts = text.split('.');
    let mut version = [0; 3];
    for out in &mut version {
        let part = parts.next()?;
        if part.is_empty()
            || part.len() > 16
            || (canonical && part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        *out = part.parse().ok()?;
        // Same upper bound as Number.isSafeInteger in the original index.
        if *out > 9_007_199_254_740_991 {
            return None;
        }
    }
    parts.next().is_none().then_some(version)
}

/// Official release indices require a canonical v-prefixed version.
pub fn release_version(text: &str) -> Option<Version> {
    numbers(text.strip_prefix('v')?, true)
}

fn local_version(text: &str) -> Option<Version> {
    if text.len() > 64 * 1024 || text.contains('\0') {
        return None;
    }
    text.split_whitespace()
        .find_map(|part| numbers(part.strip_prefix('v').unwrap_or(part), false))
}

impl Local<'_> {
    fn version(self) -> Option<Version> {
        self.node_version
            .filter(|_| !self.detection_failed)
            .and_then(local_version)
    }

    pub fn node(self) -> Node {
        Node {
            major: self.version().and_then(|v| u32::try_from(v[0]).ok()),
            npm: self.npm_usable && !self.detection_failed,
        }
    }

    /// 23.x only received the flag, never the environment variable.
    pub fn reads_system_certificates(self) -> Option<bool> {
        let [major, minor, _] = self.version()?;
        Some(matches!((major, minor), (22, 19..) | (24, 6..) | (25.., _)))
    }

    pub fn action(self, platform: Platform, purpose: Purpose) -> Result<Action, &'static str> {
        if self.detection_failed {
            return Err("Node.js 或 npm 检测失败，请重新检测后再试。");
        }
        if !self.node().ready() {
            return Ok(Action::Install);
        }
        if purpose == Purpose::UpdateForCertificates
            && platform != Platform::Mac
            && self.reads_system_certificates() == Some(false)
        {
            return Ok(Action::Install);
        }
        if purpose == Purpose::InstallTool
            && platform != Platform::Windows
            && self.using_managed_node
            && self
                .version()
                .zip(release_version(PINNED_VERSION))
                .is_some_and(|(v, pin)| v < pin)
        {
            return Ok(Action::RefreshIfPossible);
        }
        Ok(Action::Keep)
    }

    /// Only call for an identified certificate failure. Unknown versions are
    /// never evidence that an upgrade would fix a TLS problem.
    pub fn certificate_hint(
        self,
        platform: Platform,
        trusted_only: bool,
    ) -> Option<CertificateHint> {
        if trusted_only {
            return Some(CertificateHint::Elevated);
        }
        (self.reads_system_certificates() == Some(false)).then_some(if platform == Platform::Mac {
            CertificateHint::Manual
        } else {
            CertificateHint::OfferReplacement
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CertificateHint {
    Elevated,
    Manual,
    OfferReplacement,
}

impl CertificateHint {
    pub fn message(self) -> &'static str {
        match self {
            Self::Elevated => {
                "星芒正以管理员身份运行，无法使用本机另行安装的证书。请关闭星芒，直接双击重新打开后再试。"
            }
            Self::Manual => {
                "本机的 Node.js 版本较旧，无法识别企业证书。请先升级自行安装的 Node.js，再重试。"
            }
            Self::OfferReplacement => {
                "本机的 Node.js 版本较旧，无法识别企业证书。是否更新 Node.js 后重试？"
            }
        }
    }
}

/// An explicit, non-executing handoff. The host must include other queues
/// (standalone prerequisites, desktop setup, etc.) in its final busy check.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RestartChoice {
    Wait,
    Now,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RestartRequest {
    pub delay_seconds: u32,
    pub notice: &'static str,
}

impl crate::Queue {
    pub fn restart_request(
        &self,
        choice: RestartChoice,
        other_tasks_busy: bool,
    ) -> Result<Option<RestartRequest>, &'static str> {
        if choice == RestartChoice::Wait {
            return Ok(None);
        }
        if self.platform() != Platform::Windows {
            return Err("系统重启仅支持 Windows");
        }
        if self.busy() || other_tasks_busy {
            return Err("仍有安装、卸载或打开工具的任务正在进行，请待其完成后再重启电脑");
        }
        Ok(Some(RestartRequest {
            delay_seconds: 15,
            notice: "星芒AI管理工具将重启电脑，请保存未保存的文件。",
        }))
    }
}
