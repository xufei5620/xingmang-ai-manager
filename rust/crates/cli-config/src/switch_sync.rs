//! A saved-account switch is already complete when this optional step starts.
//! No result here can sign the user out, switch back or restart a program.

pub mod follow;
mod profile;
mod sample;
#[cfg(test)]
mod tests;

use crate::post_install::{Scope, Source, Status};
use xingmang_tool_planner::Tool;

pub use profile::{Profile, ReadBack, Target};
pub use sample::SampleHost;

/// All observations come from the host, never a UI-supplied configuration.
/// Check the actual installation in the tool queue. A cached detection is
/// display-only. Recheck session, install and key validity at commit time.
pub trait Host {
    fn scope(&self) -> Option<Scope>;
    fn installed(&self, tool: Tool) -> Status;
    fn profile(&self, tool: Tool, previous: Scope) -> Result<Profile, Failure>;
    fn apply(&self, target: Target) -> Result<ReadBack, Failure>;

    fn running(&self, _tool: Tool) -> Running {
        Running::Unavailable
    }

    /// Only a verified, same-site replacement of an account-owned key
    /// produces this notification. Never infer borrowing by matching text.
    fn follow(&self, _update: &follow::Update<'_>) {}
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Running {
    Open,
    Closed,
    Unknown,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Failure {
    AccountChanged,
    Unavailable,
    Changed,
    Credential,
    Expired,
    Write,
    ReadBack,
}

impl Failure {
    pub fn message(self) -> &'static str {
        match self {
            Self::AccountChanged => "账号已变化，已停止同步，请重新检查。",
            Self::Unavailable => "无法确认工具或配置，请重新检测。",
            Self::Changed => "工具配置已变化，已保留现有配置。",
            Self::Credential => "未能核对当前账号的密钥和可用型号。",
            Self::Expired => "密钥已过期，请到密钥页确认是否更换。",
            Self::Write => "配置保存失败，请检查原配置和备份。",
            Self::ReadBack => "写入后复查未通过，请检查配置和备份。",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Reason {
    Account,
    Manual,
    Unconfirmed,
    Official,
    Missing,
    Other,
    NotInstalled,
    Unverified,
}

impl Reason {
    fn label(self) -> &'static str {
        match self {
            Self::Account => "当前账号",
            Self::Manual => "自己的密钥",
            Self::Unconfirmed => "密钥待确认",
            Self::Official => "官方账号",
            Self::Missing => "尚未配置密钥",
            Self::Other => "正在使用其他来源的配置",
            Self::NotInstalled => "尚未安装",
            Self::Unverified => "尚未完成检测",
        }
    }

    fn eligible(self) -> bool {
        matches!(self, Self::Account | Self::Manual | Self::Unconfirmed)
    }
}

pub struct Candidate {
    pub tool: Tool,
    pub selected: bool,
    reason: Reason,
    profile: Option<Profile>,
}

impl Candidate {
    pub fn eligible(&self) -> bool {
        self.reason.eligible()
    }

    pub fn reason(&self) -> &'static str {
        self.reason.label()
    }

    fn inspect(host: &impl Host, profile: Tool, previous: Scope) -> Self {
        let (tool, status) = installed_entry(host, profile);
        let snapshot = (status == Status::Verified)
            .then(|| host.profile(profile, previous).ok())
            .flatten()
            .filter(|p| p.tool == profile);
        let reason = match status {
            Status::NotInstalled => Reason::NotInstalled,
            Status::Verified => snapshot
                .as_ref()
                .map_or(Reason::Unverified, |p| p.reason(previous)),
            _ => Reason::Unverified,
        };
        Self {
            tool,
            selected: reason == Reason::Account,
            reason,
            profile: snapshot,
        }
    }
}

fn installed_entry(host: &impl Host, tool: Tool) -> (Tool, Status) {
    let cli = host.installed(tool);
    if tool == Tool::Codex && cli != Status::Verified {
        let desktop = host.installed(Tool::CodexDesktop);
        if desktop == Status::Verified {
            return (Tool::CodexDesktop, desktop);
        }
        if cli == Status::NotInstalled && desktop != Status::NotInstalled {
            return (tool, desktop);
        }
    }
    (tool, cli)
}

/// The panel owns one move-only approval for each shared profile. It holds
/// no login, plaintext credential or profile bytes across the account switch.
pub struct Selection {
    previous: Scope,
    candidates: Vec<Candidate>,
}

impl Selection {
    pub fn inspect(host: &impl Host) -> Option<Self> {
        let previous = host.scope()?;
        let mut candidates = Vec::new();
        for tool in crate::TOOLS {
            if host.scope() != Some(previous) {
                return None;
            }
            candidates.push(Candidate::inspect(host, tool, previous));
        }
        (host.scope() == Some(previous)).then_some(Self {
            previous,
            candidates,
        })
    }

    pub fn scope(&self) -> Scope {
        self.previous
    }

    pub fn candidates(&self) -> &[Candidate] {
        &self.candidates
    }

    pub fn toggle(&mut self, tool: Tool) -> bool {
        let requested = crate::Destination::from(tool).tool;
        let Some(row) = self
            .candidates
            .iter_mut()
            .find(|row| row.eligible() && crate::Destination::from(row.tool).tool == requested)
        else {
            return false;
        };
        row.selected = !row.selected;
        true
    }

    /// Only call after the saved login has been independently verified.
    /// A failed or cancelled switch discards the selection without calling finish.
    #[must_use]
    pub fn finish(self, expected: Scope, host: &impl Host) -> Report {
        let mut report = Report::default();
        let mut stopped = self.previous.account == expected.account
            || self.previous.generation >= expected.generation;
        for row in self.candidates.into_iter().filter(|row| row.selected) {
            let tool = row.tool;
            let outcome = if stopped || host.scope() != Some(expected) {
                Outcome::Failed(Failure::AccountChanged)
            } else {
                apply_one(row, self.previous, expected, host)
            };
            stopped |= outcome == Outcome::Failed(Failure::AccountChanged)
                || host.scope() != Some(expected);
            report.items.push(Item { tool, outcome });
        }
        if !stopped {
            report.inspect_running(host, expected);
        }
        report
    }
}

fn apply_one(row: Candidate, previous: Scope, expected: Scope, host: &impl Host) -> Outcome {
    let Some(before) = row.profile else {
        return Outcome::Skipped(row.reason());
    };
    let fresh = Candidate::inspect(host, before.tool, previous);
    if host.scope() != Some(expected) {
        return Outcome::Failed(Failure::AccountChanged);
    }
    if !fresh.eligible() {
        return Outcome::Skipped(fresh.reason());
    }
    let Some(profile) = fresh.profile else {
        return Outcome::Skipped("未能确认工具配置");
    };
    if before.pin != profile.pin || !before.compatible(&profile, previous) {
        return Outcome::Skipped("工具配置已变化");
    }
    let target = Target {
        scope: expected,
        entry: fresh.tool,
        profile,
    };
    let result = host.apply(target);
    if host.scope() != Some(expected) {
        return Outcome::Failed(Failure::AccountChanged);
    }
    let checked = match result {
        Ok(checked) => checked,
        Err(failure) => return Outcome::Failed(failure),
    };
    if !checked.verified(before.tool, expected) {
        return Outcome::Failed(Failure::ReadBack);
    }
    if row.reason == Reason::Account && previous.account.realm() == expected.account.realm() {
        host.follow(&follow::Update {
            previous,
            expected,
            before: &before,
            after: &checked,
        });
    }
    Outcome::Configured
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Configured,
    Skipped(&'static str),
    Failed(Failure),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Item {
    pub tool: Tool,
    pub outcome: Outcome,
}

impl Item {
    pub fn configured(&self) -> bool {
        self.outcome == Outcome::Configured
    }

    pub fn message(&self) -> &'static str {
        match self.outcome {
            Outcome::Configured => "已同步并回读核对",
            Outcome::Skipped(reason) => reason,
            Outcome::Failed(failure) => failure.message(),
        }
    }
}

#[derive(Default, Debug, Clone, Eq, PartialEq)]
pub struct Report {
    pub items: Vec<Item>,
    open: Vec<Tool>,
    unknown: Vec<Tool>,
}

impl Report {
    fn inspect_running(&mut self, host: &impl Host, expected: Scope) {
        for item in self.items.iter().filter(|item| item.configured()) {
            let profile = crate::Destination::from(item.tool).tool;
            for tool in [
                Some(profile),
                (profile == Tool::Codex).then_some(Tool::CodexDesktop),
            ]
            .into_iter()
            .flatten()
            {
                if host.scope() != Some(expected) {
                    self.open.clear();
                    self.unknown.clear();
                    return;
                }
                match host.running(tool) {
                    Running::Open => self.open.push(tool),
                    Running::Unknown => self.unknown.push(tool),
                    Running::Closed | Running::Unavailable => {}
                }
            }
        }
        if host.scope() != Some(expected) {
            self.open.clear();
            self.unknown.clear();
        }
    }

    pub fn needs_attention(&self) -> bool {
        self.items.iter().any(|i| !i.configured())
            || !self.open.is_empty()
            || !self.unknown.is_empty()
    }

    pub fn restart_hint(&self) -> String {
        fn names(tools: &[Tool]) -> String {
            tools
                .iter()
                .map(|tool| tool.title())
                .collect::<Vec<_>>()
                .join("、")
        }
        let mut text = String::new();
        if !self.open.is_empty() {
            text.push_str(&format!(
                "{} 仍在运行，需关闭后重新打开才会使用当前账号。",
                names(&self.open)
            ));
        }
        if !self.unknown.is_empty() {
            text.push_str(&format!(
                "如 {} 仍在运行，需关闭后重新打开才会使用当前账号。",
                names(&self.unknown)
            ));
        }
        text
    }
}
