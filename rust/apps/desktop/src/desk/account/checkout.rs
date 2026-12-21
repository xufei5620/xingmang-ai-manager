//! The practice cashier is a native panel. Never load, draw or copy a payment
//! target. The service owns the ticket and is the sole source of settlement.
use super::*;
use std::sync::Weak;
use xingmang_account_core::AccountId;
use xingmang_account_service::{
    ProfileWatch,
    checkout::{
        CloseReason, Event, Kind, Monitor, Purpose, Receipt, Status, Ticket as CheckoutTicket,
        WindowId,
    },
};
use xingmang_billing_core::calendar::Calendar;

mod controller;
#[cfg(feature = "ui-tests")]
pub(super) mod probe;
#[cfg(test)]
mod tests;
mod view;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desk) struct Action {
    id: WindowId,
    command: Command,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Command {
    Close,
    Orders,
    Hide { following: bool },
}

// WindowId is unique across monitors. The desk's generation also changes
// during unrelated reads, so bind late notifications to the login marker.
struct Slip {
    id: WindowId,
    owner: AccountId,
    login: Weak<()>,
    purpose: Purpose,
    kind: Kind,
    trade_no: Option<String>,
    amount: Option<String>,
    detail: Option<String>,
    method: Option<String>,
    deadline: Option<String>,
}

impl Slip {
    fn current(&self, panel: &Panel) -> bool {
        !panel.online
            && !panel.closing
            && panel.identity.as_ref().is_some_and(|(watch, login)| {
                self.login.ptr_eq(&Arc::downgrade(login)) && watch.current() == Some(self.owner)
            })
    }

    fn accepts(&self, event: &Event) -> bool {
        self.owner == event.account
            && self.purpose == event.purpose
            && self.trade_no == event.trade_no
    }

    fn action(&self, command: Command) -> Do {
        Do::Checkout(Action {
            id: self.id,
            command,
        })
    }
}

#[derive(Default)]
pub(super) struct State {
    monitor: Monitor,
    slip: Option<Slip>,
    notice: Option<Status>,
    timer: Option<Task<()>>,
    pending: Option<Task<()>>,
}

impl State {
    fn start(
        &mut self,
        ticket: CheckoutTicket,
        watch: &ProfileWatch,
        login: &Arc<()>,
        summary: Option<(String, String, String)>,
        now: u64,
    ) -> Result<WindowId, Failure> {
        if self.active() {
            return Err(Failure::Busy);
        }
        let owner = ticket.account();
        let purpose = ticket.purpose();
        let kind = ticket.kind();
        let trade_no = ticket.trade_no().map(str::to_owned);
        let expires = ticket.deadline_ms();
        let calendar = if expires.is_some() || kind == Kind::QrCode {
            Calendar::local((now / 1000) as i64).ok()
        } else {
            None
        };
        let qr = calendar.as_ref().and_then(|c| ticket.qr_summary(c));
        let deadline = qr
            .as_ref()
            .and_then(|q| q.deadline.clone())
            .or_else(|| calendar.as_ref()?.local_time((expires? / 1000) as i64));
        let (amount, detail, method) = match summary {
            Some((amount, detail, method)) => (Some(amount), Some(detail), Some(method)),
            None => (None, None, None),
        };
        let id = self.monitor.start(ticket, watch, now)?;
        self.timer = None;
        self.pending = None;
        self.slip = Some(Slip {
            id,
            owner,
            login: Arc::downgrade(login),
            purpose,
            kind,
            trade_no,
            amount: qr.map(|q| q.amount).or(amount),
            detail,
            method,
            deadline,
        });
        self.notice = None;
        self.monitor.committed(id, now);
        self.monitor.ready_to_show(id);
        Ok(id)
    }

    pub(super) fn active(&self) -> bool {
        self.monitor.window_id().is_some()
    }

    pub(super) fn close_action(&self) -> Option<Action> {
        let id = self.slip.as_ref()?.id;
        (self.monitor.window_id() == Some(id)).then_some(Action {
            id,
            command: Command::Close,
        })
    }

    #[cfg(any(test, feature = "ui-tests"))]
    pub(super) fn kind(&self) -> Option<Kind> {
        self.active().then_some(self.slip.as_ref()?.kind)
    }

    pub(super) fn trade_no(&self) -> Option<&str> {
        self.active()
            .then_some(self.slip.as_ref()?.trade_no.as_deref()?)
    }

    fn permits(&self, action: Action) -> bool {
        if self.slip.as_ref().is_none_or(|order| order.id != action.id) {
            return false;
        }
        match action.command {
            Command::Close => self.close_action() == Some(action),
            Command::Orders => !self.active() && self.notice.is_some(),
            Command::Hide { following } => {
                !self.active() && self.notice.is_some() && following == self.monitor.after_close()
            }
        }
    }

    fn running(&self) -> bool {
        self.active() || self.monitor.after_close()
    }
}

fn now_ms() -> u64 {
    jiff::Timestamp::now()
        .as_millisecond()
        .try_into()
        .unwrap_or_default()
}
