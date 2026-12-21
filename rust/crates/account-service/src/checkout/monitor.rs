//! Event-driven controller. The host supplies Unix milliseconds, drives tick
//! independently of page or order requests, and runs Poll::read off the UI
//! thread. Only an authenticated order read can construct a settlement receipt.
use super::{AccountId, Failure, OrderStatus, Purpose, Target, Ticket, Weak, WindowPolicy, policy};
use crate::{ProfileWatch, orders::Orders};
use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

const OPEN_TIMEOUT: u64 = 30_000;
const SHOW_DELAY: u64 = 1_500;
const WINDOW_LIMIT: u64 = 10 * 60_000;
const FOLLOW_UP: u64 = 15 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowId(u64);

impl WindowId {
    fn next() -> Self {
        static IDS: AtomicU64 = AtomicU64::new(1);
        Self(
            IDS.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
                .expect("payment window identifiers exhausted"),
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseReason {
    User,
    TimeLimit,
    PageExpired,
    PageFailed,
    AccountSwitch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Closed {
        reason: CloseReason,
        confirming: bool,
    },
    Success,
    Failed,
    Expired,
    Unconfirmed,
    OpenFailed(Failure),
}

pub struct Event {
    pub account: AccountId,
    pub purpose: Purpose,
    pub trade_no: Option<String>,
    pub after_close: bool,
    pub status: Status,
}

impl Event {
    pub fn refresh(&self) -> Option<Purpose> {
        (self.status == Status::Success).then_some(self.purpose)
    }
}

struct Window {
    id: WindowId,
    policy: WindowPolicy,
    // Dropped (and zeroized) as soon as this window is no longer needed.
    target: Target,
    committed: Option<u64>,
    ready: bool,
    armed: bool,
    expires: Option<u64>,
}

enum Phase {
    Window(Window),
    Background { since: u64 },
    Suspended { since: u64, was_open: bool },
}

struct Track {
    owner: ProfileWatch,
    purpose: Purpose,
    trade_no: Option<String>,
    phase: Phase,
    deadline: u64,
    next: u64,
    epoch: Arc<()>,
    in_flight: Weak<()>,
}

fn watch(profile: &ProfileWatch) -> ProfileWatch {
    ProfileWatch {
        id: profile.id,
        active: profile.active.clone(),
        until: profile.until,
    }
}

impl Track {
    fn window(&self) -> Option<&Window> {
        match &self.phase {
            Phase::Window(window) => Some(window),
            _ => None,
        }
    }

    fn query(&self) -> Option<&str> {
        // Xingmang accepts longer display numbers than its keyword endpoint.
        // Never truncate a number and then verify another customer's order.
        self.trade_no.as_deref().filter(|v| v.len() <= 128)
    }

    fn schedule(&mut self, now: u64) {
        let delay = match self.phase {
            Phase::Window(_) => 3000,
            Phase::Background { since } if now.saturating_sub(since) < 120_000 => 5000,
            Phase::Background { .. } => 30_000,
            Phase::Suspended { .. } => return,
        };
        self.next = now.saturating_add(delay).min(self.deadline);
    }

    fn background(&mut self, since: u64, now: u64) {
        self.phase = Phase::Background { since };
        self.epoch = Arc::new(());
        self.deadline = since.saturating_add(FOLLOW_UP);
        self.schedule(now);
    }
}

/// An in-flight poll holds a lease, not a credential. Dropping either the poll
/// or its unread receipt permits a retry. A replacement invalidates its epoch.
pub struct Poll {
    owner: ProfileWatch,
    trade_no: String,
    epoch: Weak<()>,
    lease: Arc<()>,
}

pub struct Receipt {
    poll: Poll,
    result: Result<OrderStatus, Failure>,
}

impl Poll {
    pub fn read(self, orders: &Orders) -> Receipt {
        let current = || {
            self.epoch.strong_count() != 0
                && self.owner.current().is_some()
                && orders.matches(self.owner.id, &self.owner.active)
        };
        let result = if current() {
            let reply = orders.status(&self.trade_no);
            if current() {
                reply
            } else {
                Err(Failure::Stale)
            }
        } else {
            Err(Failure::Stale)
        };
        Receipt { poll: self, result }
    }
}

#[derive(Default)]
pub struct Monitor {
    order: Option<Track>,
    events: VecDeque<(ProfileWatch, Event)>,
}

impl Monitor {
    /// Bind to the revision captured before the order was submitted. A late
    /// ticket must never displace the current account's window.
    pub fn start(
        &mut self,
        ticket: Ticket,
        profile: &ProfileWatch,
        now_ms: u64,
    ) -> Result<WindowId, Failure> {
        if profile.current() != Some(ticket.account) || !profile.active.ptr_eq(&ticket.active) {
            return Err(Failure::Stale);
        }
        if ticket.deadline_ms.is_some_and(|n| now_ms >= n) {
            return Err(Failure::Timeout);
        }
        let policy = WindowPolicy::for_target(&ticket.target)?;
        let id = WindowId::next();
        self.destroy();
        let window = Window {
            id,
            policy,
            target: ticket.target,
            committed: None,
            ready: false,
            armed: false,
            expires: ticket.deadline_ms,
        };
        self.order = Some(Track {
            owner: watch(profile),
            purpose: ticket.purpose,
            trade_no: ticket.trade_no,
            phase: Phase::Window(window),
            deadline: now_ms.saturating_add(OPEN_TIMEOUT),
            next: u64::MAX,
            epoch: Arc::new(()),
            in_flight: Weak::new(),
        });
        Ok(id)
    }

    fn current(&self) -> Option<&Track> {
        self.order.as_ref().filter(|order| {
            !matches!(order.phase, Phase::Suspended { .. }) && order.owner.current().is_some()
        })
    }

    pub fn window_id(&self) -> Option<WindowId> {
        Some(self.current()?.window()?.id)
    }

    pub fn policy(&self, id: WindowId) -> Option<&WindowPolicy> {
        let window = self.current()?.window()?;
        (window.id == id).then_some(&window.policy)
    }

    pub fn deadline_ms(&self) -> Option<u64> {
        Some(self.current()?.deadline)
    }

    pub fn confirming(&self) -> bool {
        self.current().is_some_and(|order| {
            order.query().is_some()
                && order
                    .window()
                    .is_none_or(|window| window.committed.is_some())
        })
    }

    pub fn after_close(&self) -> bool {
        self.current()
            .is_some_and(|order| matches!(order.phase, Phase::Background { .. }))
    }

    pub fn take_event(&mut self) -> Option<Event> {
        while let Some((owner, event)) = self.events.pop_front() {
            if owner.current() == Some(event.account) {
                return Some(event);
            }
        }
        None
    }

    fn emit(&mut self, status: Status) {
        let Some(order) = self.order.as_ref() else {
            return;
        };
        let event = Event {
            account: order.owner.id,
            purpose: order.purpose,
            trade_no: order.trade_no.clone(),
            after_close: matches!(order.phase, Phase::Background { .. })
                && !matches!(status, Status::Closed { .. }),
            status,
        };
        self.events.push_back((watch(&order.owner), event));
        if !matches!(
            status,
            Status::Closed {
                confirming: true,
                ..
            }
        ) {
            self.order = None;
        }
    }

    /// The main document is enough. A stuck image or a later ERR_ABORTED
    /// from the initial redirect must not delay verification or reset its clock.
    pub fn committed(&mut self, id: WindowId, now_ms: u64) {
        self.tick(now_ms);
        let Some(order) = self.order.as_mut() else {
            return;
        };
        let Phase::Window(window) = &mut order.phase else {
            return;
        };
        if window.id != id || window.committed.is_some() {
            return;
        }
        window.committed = Some(now_ms);
        order.deadline = now_ms
            .saturating_add(WINDOW_LIMIT)
            .min(window.expires.unwrap_or(u64::MAX));
        order.schedule(now_ms);
        self.tick(now_ms);
    }

    pub fn ready_to_show(&mut self, id: WindowId) {
        if let Some(order) = &mut self.order
            && let Phase::Window(window) = &mut order.phase
            && window.id == id
        {
            window.ready = true;
        }
    }

    pub fn should_show(&self, id: WindowId, now_ms: u64) -> bool {
        self.current().is_some_and(|order| {
            now_ms < order.deadline
                && order.window().is_some_and(|window| {
                    window.id == id
                        && window.committed.is_some_and(|start| {
                            window.ready || now_ms.saturating_sub(start) >= SHOW_DELAY
                        })
                })
        })
    }

    /// No input error text is accepted. Engine errors may contain a signed URL.
    pub fn load_failed(&mut self, id: WindowId, now_ms: u64) {
        self.tick(now_ms);
        if self
            .current()
            .and_then(Track::window)
            .is_some_and(|window| window.id == id && window.committed.is_none())
        {
            self.emit(Status::OpenFailed(Failure::Network));
        }
    }

    pub fn observe(&mut self, id: WindowId, snapshot: &str, now_ms: u64) {
        self.tick(now_ms);
        let Some(order) = self.order.as_mut() else {
            return;
        };
        let Phase::Window(window) = &mut order.phase else {
            return;
        };
        if window.id == id
            && window.committed.is_some()
            && !matches!(window.target, Target::Qr { .. })
            && let Some(reason) = policy::page_hint(snapshot, &mut window.armed)
        {
            self.close_at(reason, now_ms);
        }
    }

    fn close_at(&mut self, reason: CloseReason, since: u64) {
        let Some(order) = self.order.as_mut() else {
            return;
        };
        let confirming = order.query().is_some();
        if confirming {
            order.background(since, since);
        }
        self.emit(Status::Closed { reason, confirming });
    }

    pub fn close(&mut self, id: WindowId, now_ms: u64) {
        self.tick(now_ms);
        if self.window_id() == Some(id) {
            self.close_at(CloseReason::User, now_ms);
        }
    }

    pub fn destroy(&mut self) {
        self.order = None;
        self.events.clear();
    }

    /// Account changes stop all reads before attempting to sign in. Preserve
    /// the original close time even when resuming much later, including after
    /// a second interrupted account switch.
    pub fn suspend(&mut self, now_ms: u64) {
        self.tick(now_ms);
        self.events.clear();
        let Some(order) = self.order.as_mut() else {
            return;
        };
        let (since, was_open) = match order.phase {
            Phase::Window(_) => (now_ms, true),
            Phase::Background { since } => (since, false),
            Phase::Suspended { .. } => return,
        };
        order.phase = Phase::Suspended { since, was_open };
        order.epoch = Arc::new(());
    }

    pub fn resume(&mut self, profile: Option<&ProfileWatch>, now_ms: u64) {
        let Some(order) = self.order.as_mut() else {
            return;
        };
        let Phase::Suspended { since, was_open } = order.phase else {
            return;
        };
        let Some(profile) = profile.filter(|p| p.current() == Some(order.owner.id)) else {
            self.destroy();
            return;
        };
        order.owner = watch(profile);
        order.background(since, now_ms);
        if was_open {
            let confirming = order.query().is_some();
            self.emit(Status::Closed {
                reason: CloseReason::AccountSwitch,
                confirming,
            });
        }
        self.tick(now_ms);
    }

    /// Drive deadlines even while a network request or snapshot is pending.
    pub fn tick(&mut self, now_ms: u64) {
        let Some(order) = self.order.as_ref() else {
            return;
        };
        if matches!(order.phase, Phase::Suspended { .. }) {
            return;
        }
        if order.owner.current().is_none() {
            self.destroy();
            return;
        }
        if now_ms < order.deadline {
            return;
        }
        if let Some(window) = order.window() {
            if window.committed.is_none() {
                self.emit(Status::OpenFailed(Failure::Timeout));
                return;
            }
            // A slow host tick must not grant a fresh fifteen minutes.
            self.close_at(CloseReason::TimeLimit, order.deadline);
        }
        if self
            .order
            .as_ref()
            .is_some_and(|order| now_ms >= order.deadline)
        {
            self.emit(Status::Unconfirmed);
        }
    }

    pub fn begin_poll(&mut self, now_ms: u64) -> Option<Poll> {
        self.tick(now_ms);
        if !self.confirming() {
            return None;
        }
        let order = self.order.as_mut()?;
        if order.in_flight.strong_count() != 0 || now_ms < order.next {
            return None;
        }
        let lease = Arc::new(());
        let poll = Poll {
            owner: watch(&order.owner),
            trade_no: order.query()?.to_owned(),
            epoch: Arc::downgrade(&order.epoch),
            lease,
        };
        order.in_flight = Arc::downgrade(&poll.lease);
        order.schedule(now_ms);
        Some(poll)
    }

    pub fn finish_poll(&mut self, receipt: Receipt, now_ms: u64) {
        self.tick(now_ms);
        let Some(order) = self.order.as_mut() else {
            return;
        };
        let Receipt { poll, result } = receipt;
        if !poll.epoch.ptr_eq(&Arc::downgrade(&order.epoch))
            || !order.in_flight.ptr_eq(&Arc::downgrade(&poll.lease))
            || poll.owner.id != order.owner.id
            || !poll.owner.active.ptr_eq(&order.owner.active)
            || Some(poll.trade_no.as_str()) != order.query()
        {
            return;
        }
        match result {
            Ok(OrderStatus::Success) => self.emit(Status::Success),
            Ok(OrderStatus::Expired) => self.emit(Status::Expired),
            Ok(OrderStatus::Failed) => self.emit(Status::Failed),
            Err(Failure::Stale | Failure::SessionLost | Failure::WrongRealm) => self.destroy(),
            Ok(OrderStatus::Unknown | OrderStatus::Pending) | Err(_) => order.schedule(now_ms),
        }
    }
}

#[cfg(test)]
mod tests;
