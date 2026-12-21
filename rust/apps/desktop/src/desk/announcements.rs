//! Per-login native announcement reader. Only inert text reaches the view.
//! A promotion can suggest a wallet amount after an explicit selection.
use super::*;
use std::time::Duration;
use xingmang_account_core::{AccountId, Failure};
use xingmang_account_service::{
    Session,
    announcements::{Announcements, Entry as Article, Feed, PromoKind, ReadState, now_ms},
};

mod actions;
mod controller;
mod filters;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
mod records;
#[cfg(test)]
mod tests;
mod view;

use records::Records;

#[derive(Default)]
pub(super) struct Panel {
    source: Option<Announcements>,
    // A row index is valid only in the exact list from which it was rendered.
    revision: u64,
    feed: Option<Feed>,
    records: Records,
    loading: bool,
    failed: bool,
    marking: Vec<usize>,
    mark_errors: Vec<usize>,
    reminder: Option<usize>,
    overlay: Option<Overlay>,
    timer: Option<Task<()>>,
}

struct Overlay {
    trap: FocusHandle,
    search: Entity<InputState>,
    _search_listener: Subscription,
    filter: filters::Filter,
    selected: Option<usize>,
    cursor: usize,
    list_scroll: ScrollHandle,
    detail_scroll: ScrollHandle,
}

impl Overlay {
    fn new(w: &mut Window, cx: &mut Context<Desk>) -> Self {
        let search = cx.new(|c| {
            InputState::new(w, c)
                .placeholder("搜索公告标题或正文")
                .validate(|query, _| filters::valid_search_input(query))
        });
        let listener = cx.subscribe_in(&search, w, |desk, input, event, w, c| {
            let Some(panel) = &mut desk.announcements.overlay else {
                return;
            };
            if *input != panel.search || input.read(c).is_composing() || panel.selected.is_some() {
                return;
            }
            match event {
                InputEvent::Change => {
                    panel.filter.search(&input.read(c).value());
                    panel.cursor = 0;
                    panel.list_scroll.scroll_to_item(0);
                    c.notify();
                }
                InputEvent::PressEnter { .. } => desk.open_announcement_cursor(w, c),
                _ => {}
            }
        });
        Self {
            trap: cx.focus_handle().tab_stop(false),
            search,
            _search_listener: listener,
            filter: Default::default(),
            selected: None,
            cursor: 0,
            list_scroll: ScrollHandle::new(),
            detail_scroll: ScrollHandle::new(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Open,
    Close,
    Back,
    Reload,
    Filter(bool),
    Category(Option<&'static str>),
    Detail(usize),
    ReadAll,
    RetryMark(usize),
    Snooze(usize),
    Dismiss(usize),
    HideBar,
    See,
    HomeTier(usize, u64),
    Prefill(usize, u64),
}

impl Panel {
    pub(in crate::desk) fn open(&self) -> bool {
        self.overlay.is_some()
    }

    pub(in crate::desk) fn saving(&self) -> bool {
        self.records.saving()
    }

    #[cfg(feature = "ui-tests")]
    pub(in crate::desk) fn signed_out(&self) -> bool {
        self.source.is_none()
            && self.feed.is_none()
            && self.overlay.is_none()
            && self.timer.is_none()
            && self.reminder.is_none()
            && self.marking.is_empty()
            && self.mark_errors.is_empty()
            && !self.loading
            && !self.failed
    }

    fn reset(&mut self) {
        let records = std::mem::take(&mut self.records);
        *self = Self {
            revision: self.revision.wrapping_add(1),
            records,
            ..Default::default()
        };
    }

    fn owner(&self) -> Option<AccountId> {
        self.source.as_ref().map(Announcements::account)
    }

    fn data(&self) -> Option<(&Feed, &ReadState)> {
        Some((self.feed.as_ref()?, self.records.get(self.owner()?)?))
    }

    fn current(&self, session: &Session) -> bool {
        self.source.as_ref().is_some_and(|source| {
            source.account() == session.profile().account
                && source.current()
                && self.feed.as_ref().is_none_or(|feed| feed.current(session))
        })
    }

    fn selected(&self) -> Option<usize> {
        self.overlay.as_ref()?.selected
    }

    fn visible(&self) -> Vec<usize> {
        self.feed
            .iter()
            .flat_map(|feed| feed.entries.iter().enumerate())
            .filter_map(|(idx, entry)| {
                self.overlay
                    .as_ref()
                    .is_none_or(|p| p.filter.matches(entry))
                    .then_some(idx)
            })
            .collect()
    }

    fn unseen(&self) -> bool {
        self.data().is_some_and(|(feed, state)| state.unseen(feed))
    }

    fn valid_tier(&self, index: usize, amount: u64, now: i64) -> bool {
        let Some((feed, _)) = self.data() else {
            return false;
        };
        self.selected() == Some(index)
            && !self.loading
            && !self.failed
            && offered(feed, index, amount, now)
    }

    fn valid_home_tier(&self, index: usize, amount: u64, now: i64) -> bool {
        let Some((feed, state)) = self.data() else {
            return false;
        };
        !self.open()
            && !self.loading
            && !self.failed
            && state.bar_visible(now)
            && offered(feed, index, amount, now)
            && state
                .visible(feed, now)
                .is_some_and(|promo| promo.id == feed.entries[index].id)
    }
}

fn offered(feed: &Feed, index: usize, amount: u64, now: i64) -> bool {
    feed.can_topup
        && amount > 0
        && feed
            .entries
            .get(index)
            .and_then(|entry| entry.promo.as_ref())
            .is_some_and(|promo| matches!(promo.kind, PromoKind::Recharge) && promo.active(now))
        && feed.tiers.iter().any(|tier| {
            tier.amount == amount && tier.percent > 0 && tier.pay.is_finite() && tier.pay > 0.
        })
}
