use super::protocol::{self, IMAGE_ORDER, Model, VENDORS, sol_version};
use super::{ChatModels, Group, Mode, Phase};
use crate::{AccountId, Failure, Realm};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Intent {
    /// A default offered before all groups were read may have a better billing
    /// group later. It must not be mistaken for an explicit user choice.
    Automatic,
    Restored,
    Current,
}

/// Store one selection per conversation (and the original selection per turn).
/// Deliberately contains no draft, messages, parameters or attachment fields.
#[derive(Clone, PartialEq, Eq)]
pub struct Selection {
    account: AccountId,
    mode: Mode,
    model: String,
    group: String,
    intent: Intent,
}

impl Selection {
    pub fn new(account: AccountId, mode: Mode) -> Self {
        Self {
            account,
            mode,
            model: String::new(),
            group: String::new(),
            intent: Intent::Automatic,
        }
    }

    /// The group is read only from saved settings, never from a menu control.
    pub fn restore(
        account: AccountId,
        mode: Mode,
        group: &str,
        model: &str,
    ) -> Result<Self, Failure> {
        let clean = |s: &str| {
            if s.is_empty() {
                Ok(String::new())
            } else {
                protocol::identifier(s)
                    .map(str::to_owned)
                    .ok_or(Failure::InvalidIdentifier)
            }
        };
        Ok(Self {
            account,
            mode,
            group: clean(group)?,
            model: clean(model)?,
            intent: Intent::Restored,
        })
    }

    pub fn mode(&self) -> Mode {
        self.mode
    }
    pub fn group(&self) -> &str {
        &self.group
    }
    pub fn model(&self) -> &str {
        &self.model
    }
    pub fn label(&self) -> &str {
        protocol::alias(&self.model.to_ascii_lowercase()).map_or(&self.model, |a| a.label)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blocked {
    WrongAccount,
    Loading,
    ReadFailed,
    Unavailable,
    NoSelection,
}

impl Blocked {
    pub fn message(self) -> &'static str {
        match self {
            Self::WrongAccount => "账号已切换，请重新选择模型。",
            Self::Loading => "模型准备中，请稍后发送",
            Self::ReadFailed => "模型尚未就绪，请先点击模型菜单中的「刷新模型」再发送",
            Self::Unavailable => "当前模型已不可用，请更换模型。已保存的消息和草稿将继续保留。",
            Self::NoSelection => "请先选择模型",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct BillingChange {
    pub from: String,
    pub to: String,
}

impl BillingChange {
    pub fn message(&self) -> String {
        format!(
            "原分组「{}」已不可用，已切换为「{}」，此后按「{}」分组计费。",
            self.from, self.to, self.to
        )
    }
}

/// A route validated against the current account and the exact prepared group.
#[derive(Debug, PartialEq, Eq)]
pub struct Target<'a> {
    pub account: AccountId,
    pub mode: Mode,
    pub model: &'a str,
    pub group: &'a str,
}

#[derive(Debug, PartialEq, Eq)]
pub struct MenuItem<'a> {
    pub model: &'a str,
    pub label: &'a str,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Section<'a> {
    pub vendor: &'static str,
    pub items: Vec<MenuItem<'a>>,
}

struct Entry<'a> {
    model: &'a Model,
    groups: Vec<&'a Group>,
}

/// Borrow one snapshot per mode and share it across all conversations.
pub struct Catalog<'a> {
    owner: &'a ChatModels,
    mode: Mode,
    entries: Vec<Entry<'a>>,
    recommended: Option<&'a str>,
    pending: bool,
}

impl ChatModels {
    pub fn catalog(&self, mode: Mode) -> Catalog<'_> {
        let mut entries: Vec<Entry<'_>> = Vec::new();
        let mut indices = HashMap::new();
        for slot in &self.slots {
            let image_group = slot.group.is_image();
            if image_group && mode == Mode::Text {
                continue;
            }
            let mut models: Vec<_> = slot.models.iter().filter(|m| m.mode == mode).collect();
            if image_group {
                models.sort_by_key(|m| {
                    IMAGE_ORDER
                        .iter()
                        .position(|&id| id == m.id)
                        .unwrap_or(usize::MAX)
                });
            }
            for model in models {
                let index = *indices.entry(&model.id).or_insert_with(|| {
                    entries.push(Entry {
                        model,
                        groups: Vec::new(),
                    });
                    entries.len() - 1
                });
                entries[index].groups.push(&slot.group);
            }
        }
        let preferred = match self.account.realm() {
            Realm::Xingmang => "GPT",
            Realm::Legacy => "Codex_pro",
        };
        let recommended = self
            .slots
            .iter()
            .find(|s| s.group.recommended)
            .or_else(|| self.slots.iter().find(|s| s.group.name == preferred))
            .map(|s| s.group.name.as_str());
        Catalog {
            owner: self,
            mode,
            entries,
            recommended,
            pending: self.slots.iter().any(|s| s.phase.pending()),
        }
    }

    /// Check at send time, including Enter, edits, offline retries and regeneration.
    /// A retry checks its original turn's settings, not the current menu selection.
    pub fn target(&self, selected: &Selection) -> Result<Target<'_>, Blocked> {
        if selected.account != self.account {
            return Err(Blocked::WrongAccount);
        }
        if !self.loaded {
            return Err(if self.group_error.is_some() {
                Blocked::ReadFailed
            } else {
                Blocked::Loading
            });
        }
        let Some(slot) = self.slots.iter().find(|s| s.group.name == selected.group) else {
            let progress = self.progress();
            return Err(if progress.pending > 0 {
                Blocked::Loading
            } else if progress.failed > 0 && progress.ready == 0 {
                Blocked::ReadFailed
            } else if selected.model.is_empty() {
                Blocked::NoSelection
            } else {
                Blocked::Unavailable
            });
        };
        match slot.phase {
            Phase::Queued | Phase::Loading(_) => return Err(Blocked::Loading),
            Phase::Failed(_) => return Err(Blocked::ReadFailed),
            Phase::Ready => {}
        }
        if selected.model.is_empty() {
            return Err(Blocked::NoSelection);
        }
        let model = slot
            .models
            .iter()
            .find(|m| {
                m.id == selected.model
                    && m.mode == selected.mode
                    && !(slot.group.is_image() && selected.mode == Mode::Text)
            })
            .ok_or(Blocked::Unavailable)?;
        Ok(Target {
            account: self.account,
            mode: model.mode,
            model: &model.id,
            group: &slot.group.name,
        })
    }
}

impl<'a> Catalog<'a> {
    fn preferred<'b>(&'b self, entry: &'b Entry<'a>) -> &'b Entry<'a> {
        let Some(alias) = entry.model.alias else {
            return entry;
        };
        self.entries
            .iter()
            .filter_map(|item| {
                let other = item.model.alias?;
                (other.order == alias.order).then(|| {
                    let image = item.groups.iter().any(|group| group.is_image());
                    ((!image, other.rank), item)
                })
            })
            .min_by_key(|(score, _)| *score)
            .map_or(entry, |(_, item)| item)
    }

    /// Stable vendor sections. Only the alias slots move when the Nano Banana
    /// series is reordered. The menu has no manual billing-group inputs.
    pub fn menu(&self) -> Vec<Section<'a>> {
        let mut seen = HashSet::new();
        let mut unique: Vec<_> = self
            .entries
            .iter()
            .filter_map(|entry| {
                if let Some(alias) = entry.model.alias
                    && !seen.insert(alias.order)
                {
                    return None;
                }
                Some(self.preferred(entry).model)
            })
            .collect();
        let mut aliases: Vec<_> = unique
            .iter()
            .filter_map(|&m| m.alias.map(|a| (a.order, m)))
            .collect();
        aliases.sort_by_key(|(order, _)| *order);
        let mut sorted = aliases.into_iter();
        for model in &mut unique {
            if model.alias.is_some()
                && let Some((_, next)) = sorted.next()
            {
                *model = next;
            }
        }
        VENDORS
            .iter()
            .filter_map(|&(vendor, _)| {
                let items: Vec<_> = unique
                    .iter()
                    .filter(|m| m.vendor == vendor)
                    .map(|m| MenuItem {
                        model: &m.id,
                        label: m.alias.map_or(m.id.as_str(), |a| a.label),
                    })
                    .collect();
                (!items.is_empty()).then_some(Section { vendor, items })
            })
            .collect()
    }

    fn pick(&self, entry: &Entry<'a>, current: &str) -> &'a str {
        let groups = &entry.groups;
        let active = groups.iter().copied().find(|g| g.name == current);
        if self.mode != Mode::Text
            && let Some(image) = active
                .filter(|g| g.is_image())
                .or_else(|| groups.iter().copied().find(|g| g.is_image()))
        {
            return &image.name;
        }
        if let Some(group) = active {
            return &group.name;
        }
        if self.mode == Mode::Text
            && let Some(name) = self.recommended
            && groups.iter().any(|g| g.name == name)
        {
            return name;
        }
        // Strictly lower rate only. Equal, missing and invalid rates preserve
        // the original order of the directory, independent of completion order.
        groups
            .iter()
            .copied()
            .reduce(|best, group| {
                if group.rate() < best.rate() {
                    group
                } else {
                    best
                }
            })
            .map_or("", |g| &g.name)
    }

    fn default_entry(&self) -> Option<&Entry<'a>> {
        let defaults = self.mode.defaults();
        if self.pending {
            return self
                .entries
                .iter()
                .find(|entry| entry.model.id == defaults[0]);
        }
        for &name in defaults {
            if let Some(entry) = self.entries.iter().find(|e| e.model.id == name) {
                return Some(entry);
            }
        }
        if self.mode == Mode::Text {
            let best = self
                .entries
                .iter()
                .filter_map(|e| sol_version(&e.model.id).map(|v| (v, e)))
                .reduce(|best, item| if item.0 > best.0 { item } else { best });
            if let Some((_, entry)) = best {
                return Some(entry);
            }
        }
        self.entries.first()
    }

    pub fn select(&self, selection: &mut Selection, model: &str) -> bool {
        if selection.account != self.owner.account || selection.mode != self.mode {
            return false;
        }
        let Some(entry) = self.entries.iter().find(|e| e.model.id == model) else {
            return false;
        };
        let entry = self.preferred(entry);
        selection.group = self.pick(entry, &selection.group).to_owned();
        selection.model.clone_from(&entry.model.id);
        selection.intent = Intent::Current;
        true
    }

    /// Only explicit mode changes clear the previous model. A mode switch can
    /// keep its current group if the new model is offered there.
    pub fn select_mode(&self, selection: &mut Selection) -> bool {
        if selection.account != self.owner.account
            || (self.mode == Mode::Video && !self.owner.account.realm().supports_video())
        {
            return false;
        }
        selection.mode = self.mode;
        selection.model.clear();
        selection.intent = Intent::Restored;
        self.settle(selection, false);
        true
    }

    /// Reconcile the *latest* conversation settings after a directory or model
    /// change. Do not touch drafts or a turn already in progress. Display any
    /// returned billing notice for the active conversation.
    pub fn settle(&self, selection: &mut Selection, generating: bool) -> Option<BillingChange> {
        if generating || selection.account != self.owner.account || selection.mode != self.mode {
            return None;
        }
        let original = self
            .owner
            .slots
            .iter()
            .find(|slot| slot.group.name == selection.group);
        if !selection.model.is_empty() && original.is_some_and(|s| s.phase.pending()) {
            return None;
        }
        let remembered = self.entries.iter().find(|e| e.model.id == selection.model);
        let entry = if let Some(entry) = remembered {
            self.preferred(entry)
        } else {
            if !selection.model.is_empty() && (self.pending || selection.intent == Intent::Current)
            {
                return None;
            }
            if self.owner.loaded
                && !self.pending
                && !selection.model.is_empty()
                && self.entries.is_empty()
            {
                // There was no fallback at first load. A future background
                // addition must not silently replace this remembered model.
                selection.intent = Intent::Current;
                return None;
            }
            self.preferred(self.default_entry()?)
        };
        let automatic = selection.intent == Intent::Automatic;
        let group = self.pick(entry, if automatic { "" } else { &selection.group });
        // A previous list is useful for keeping keyboard navigation stable.
        // It cannot confirm a change of billing group until that group is ready.
        if self.pending
            && self
                .owner
                .slots
                .iter()
                .any(|s| s.group.name == group && s.phase.pending())
        {
            return None;
        }
        let moved = !automatic
            && !selection.group.is_empty()
            && original.is_none()
            && selection.model == entry.model.id
            && selection.group != group;
        let notice = moved.then(|| BillingChange {
            from: selection.group.clone(),
            to: group.to_owned(),
        });
        selection.model.clone_from(&entry.model.id);
        selection.group = group.to_owned();
        if !automatic || !self.pending {
            selection.intent = Intent::Current;
        }
        notice
    }
}
