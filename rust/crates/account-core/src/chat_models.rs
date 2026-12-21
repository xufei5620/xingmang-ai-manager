//! Account-scoped, offline model discovery. Host workers only list metadata.
//! Sending a turn requires a separate, current check via `ChatModels::target`.
//! Drafts, messages, transport and credentials stay with the host.
//!
//! Call `begin_refresh` on entry, focus, menu open, or a manual refresh.
//! Complete the directory read with `complete_groups`. Drain `take_requests`
//! after every completion, including rejected old completions. Complete each
//! dispatched read once, even on cancellation. Recreate the owner on sign-out.

mod catalog;
mod protocol;

use crate::{AccountId, Failure, Ticket};
pub use catalog::{BillingChange, Blocked, Catalog, MenuItem, Section, Selection, Target};
pub use protocol::{ImageFamily, image_family};
use protocol::{Model, identifier};
use std::collections::{HashMap, HashSet};

const MAX_IN_FLIGHT: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Text,
    Image,
    Video,
}

/// Classify a visible model using the account menu's rules. Use
/// [`image_family`] to choose its image transport. Neither lookup authorizes
/// a request without the selected account's current group membership.
pub fn model_mode(id: &str) -> Option<Mode> {
    let id = protocol::identifier(id)?;
    protocol::classify(id, &id.to_ascii_lowercase())
}

/// Same metadata as AiChatGroupSummary. Use the resolved, account-specific
/// flags from the host, including renamed groups. No rate is better than a guess.
#[derive(Clone, Default)]
pub struct Group {
    pub name: String,
    pub recommended: bool,
    pub image: bool,
    pub ratio: Option<f64>,
}

impl Group {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            ..Self::default()
        }
    }

    /// Older group lists encode the multiplier as text, sometimes with a
    /// trailing unit. Match the numeric prefix accepted by Number.parseFloat.
    pub fn parse_ratio(text: &str) -> Option<f64> {
        let text = text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
        let digits = |c: char| c.is_ascii_digit();
        let mut tail = unsigned.trim_start_matches(digits);
        if let Some(fraction) = tail.strip_prefix('.') {
            tail = fraction.trim_start_matches(digits);
        }
        if let Some(exponent) = tail.strip_prefix(['e', 'E']) {
            let number = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
            let rest = number.trim_start_matches(digits);
            if rest.len() < number.len() {
                tail = rest;
            }
        }
        text[..text.len() - tail.len()]
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite() && *n >= 0.0)
    }

    fn is_image(&self) -> bool {
        self.image || matches!(self.name.as_str(), "图片模型" | "生图分组")
    }

    fn rate(&self) -> f64 {
        self.ratio
            .filter(|v| v.is_finite() && *v >= 0.0)
            .unwrap_or(f64::INFINITY)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refresh {
    /// First entry, foreground, or opening the menu. Read only newly added groups.
    Background,
    /// Explicit refresh or retry. Read every group, including previously failed ones.
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupRequest {
    account: AccountId,
    ticket: Ticket,
}

impl GroupRequest {
    pub fn account(self) -> AccountId {
        self.account
    }
}

/// A request to read the models of a group, never a request to issue a key.
#[derive(Clone, PartialEq, Eq)]
pub struct ModelRequest {
    account: AccountId,
    group: String,
    ticket: Ticket,
}

impl ModelRequest {
    pub fn account(&self) -> AccountId {
        self.account
    }

    pub fn group(&self) -> &str {
        &self.group
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Queued,
    Loading(Ticket),
    Ready,
    Failed(Failure),
}

impl Phase {
    fn pending(self) -> bool {
        matches!(self, Self::Queued | Self::Loading(_))
    }
}

struct Slot {
    group: Group,
    phase: Phase,
    // A reload keeps these visible until it finishes, but can't authorize a turn.
    models: Vec<Model>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    pub reading_groups: bool,
    pub groups_loaded: bool,
    pub group_error: Option<Failure>,
    pub pending: usize,
    pub ready: usize,
    pub failed: usize,
}

impl Progress {
    pub fn busy(self) -> bool {
        self.reading_groups || self.pending > 0
    }

    pub fn hint(self) -> Option<&'static str> {
        if let Some(error) = self.group_error {
            return Some(error.message());
        }
        if self.pending > 0 || self.failed == 0 {
            return None;
        }
        Some(if self.ready == 0 {
            "未获取到模型，请点击「刷新模型」"
        } else {
            "部分分组的模型未能获取，请点击模型菜单中的「刷新模型」。"
        })
    }
}

pub struct ChatModels {
    account: AccountId,
    directory: Option<GroupRequest>,
    refresh: Refresh,
    loaded: bool,
    group_error: Option<Failure>,
    slots: Vec<Slot>,
    // A removed or superseded request still occupies a worker until it returns.
    in_flight: Vec<ModelRequest>,
}

impl ChatModels {
    pub fn new(account: AccountId) -> Self {
        Self {
            account,
            directory: None,
            refresh: Refresh::Background,
            loaded: false,
            group_error: None,
            slots: Vec::new(),
            in_flight: Vec::new(),
        }
    }

    pub fn progress(&self) -> Progress {
        let ready = self
            .slots
            .iter()
            .filter(|slot| slot.phase == Phase::Ready)
            .count();
        let pending = self
            .slots
            .iter()
            .filter(|slot| slot.phase.pending())
            .count();
        Progress {
            reading_groups: self.directory.is_some(),
            groups_loaded: self.loaded,
            group_error: self.group_error,
            pending,
            ready,
            failed: self.slots.len() - ready - pending,
        }
    }

    /// Coalesce directory reads. A manual refresh can upgrade an outstanding
    /// background read without asking the host for the same directory twice.
    pub fn begin_refresh(&mut self, refresh: Refresh) -> Option<GroupRequest> {
        if self.directory.is_some() {
            if refresh == Refresh::Manual {
                self.refresh = refresh;
            }
            return None;
        }
        if self.refresh == Refresh::Manual && self.progress().pending > 0 {
            return None;
        }
        self.refresh = refresh;
        self.group_error = None;
        let request = GroupRequest {
            account: self.account,
            ticket: Ticket::next(),
        };
        self.directory = Some(request);
        Some(request)
    }

    /// Return false for unrelated or stale completions. A failed directory
    /// read preserves the last good snapshot, unlike a successful empty list.
    pub fn complete_groups(
        &mut self,
        request: GroupRequest,
        result: Result<Vec<Group>, Failure>,
    ) -> bool {
        if self.directory != Some(request) {
            return false;
        }
        self.directory = None;
        let groups = match result.and_then(validate_groups) {
            Ok(groups) => groups,
            Err(error) => {
                self.group_error = Some(error);
                return true;
            }
        };
        self.loaded = true;
        let mut old: HashMap<_, _> = self
            .slots
            .drain(..)
            .map(|slot| (slot.group.name.clone(), slot))
            .collect();
        self.slots = groups
            .into_iter()
            .map(|group| {
                if let Some(mut slot) = old.remove(&group.name) {
                    if self.refresh == Refresh::Manual {
                        slot.phase = Phase::Queued;
                    }
                    slot.group = group;
                    slot
                } else {
                    Slot {
                        group,
                        phase: Phase::Queued,
                        models: Vec::new(),
                    }
                }
            })
            .collect();
        true
    }

    /// The host can dispatch the entire batch concurrently, without a runtime
    /// dependency in this crate. Queued groups count as pending from the start.
    pub fn take_requests(&mut self) -> Vec<ModelRequest> {
        let mut requests = Vec::new();
        for slot in &mut self.slots {
            if self.in_flight.len() == MAX_IN_FLIGHT {
                break;
            }
            if slot.phase != Phase::Queued
                || self.in_flight.iter().any(|r| r.group == slot.group.name)
            {
                continue;
            }
            let request = ModelRequest {
                account: self.account,
                group: slot.group.name.clone(),
                ticket: Ticket::next(),
            };
            slot.phase = Phase::Loading(request.ticket);
            self.in_flight.push(request.clone());
            requests.push(request);
        }
        requests
    }

    /// Pass the group echoed by the response, not an unchecked mapping from
    /// completion order. An invalid echo fails just this group.
    pub fn complete_models(
        &mut self,
        request: &ModelRequest,
        result: Result<(&str, Vec<String>), Failure>,
    ) -> bool {
        let Some(index) = self.in_flight.iter().position(|r| r == request) else {
            return false;
        };
        self.in_flight.swap_remove(index);
        let Some(slot) = self
            .slots
            .iter_mut()
            .find(|s| s.phase == Phase::Loading(request.ticket))
        else {
            return false;
        };
        match result {
            Ok((name, ids)) if name == request.group => {
                slot.models = protocol::models(ids, self.account.realm().supports_video());
                slot.phase = Phase::Ready;
            }
            other => {
                slot.models.clear();
                slot.phase = Phase::Failed(other.err().unwrap_or(Failure::Unknown));
            }
        }
        true
    }
}

fn validate_groups(mut groups: Vec<Group>) -> Result<Vec<Group>, Failure> {
    let mut names = HashSet::new();
    for group in &mut groups {
        let name = identifier(&group.name).ok_or(Failure::Unknown)?;
        if !names.insert(name.to_owned()) {
            return Err(Failure::Unknown);
        }
        group.name = name.to_owned();
    }
    Ok(groups)
}

#[cfg(test)]
mod tests;
