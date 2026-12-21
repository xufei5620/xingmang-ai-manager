//! One-use checkout tickets, navigation policy and settlement tracking.
//!
//! Only the account service can mint a ticket. No payment address, QR payload
//! or signed form is serializable or visible to the account UI. The future
//! isolated payment host must live behind this boundary. This module neither
//! opens a browser nor treats displaying or closing one as proof of payment.

use std::{fmt, sync::Weak};
use xingmang_account_core::{AccountId, Failure, Realm};
use xingmang_billing_core::calendar::Calendar;
use zeroize::Zeroizing;

mod decode;
mod monitor;
mod policy;
#[cfg(test)]
mod tests;

pub use monitor::{CloseReason, Event, Monitor, Poll, Receipt, Status, WindowId};
pub use policy::{Request, WindowPolicy};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Topup,
    Subscription,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Form,
    Url,
    QrCode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderStatus {
    Pending,
    Success,
    Expired,
    Failed,
    Unknown,
}

pub(crate) fn valid_trade_no(value: &str) -> bool {
    (1..=255).contains(&value.len())
        && crate::provision::decode::label(value, 255)
        && value.bytes().any(|b| b.is_ascii_alphanumeric())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub(crate) fn valid_legacy_trade_no(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && crate::provision::decode::label(value, 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) fn parse_topup(
    account: AccountId,
    active: &Weak<()>,
    raw: &str,
    requested_amount: f64,
) -> Result<Ticket, Failure> {
    decode::parse(
        account,
        active,
        raw,
        Purpose::Topup,
        "epay",
        Some(requested_amount),
    )
}

pub(crate) fn parse_subscription(
    account: AccountId,
    active: &Weak<()>,
    raw: &str,
    provider: &str,
) -> Result<Ticket, Failure> {
    decode::parse(account, active, raw, Purpose::Subscription, provider, None)
}

enum Target {
    Form {
        action: Zeroizing<String>,
        body: Zeroizing<String>,
    },
    Url(Zeroizing<String>),
    Qr {
        code: Zeroizing<String>,
        amount: f64,
        currency: String,
    },
}

pub struct Ticket {
    account: AccountId,
    active: Weak<()>,
    purpose: Purpose,
    trade_no: Option<String>,
    expires_at: Option<String>,
    deadline_ms: Option<u64>,
    target: Target,
}

impl fmt::Debug for Ticket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ticket")
            .field("purpose", &self.purpose)
            .field("kind", &self.kind())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct QrSummary {
    pub amount: String,
    pub deadline: Option<String>,
}

impl Ticket {
    /// A compromised response must not forward this session's bearer to the
    /// cashier, even as a percent-encoded form field, or echo it into a UI label.
    pub(crate) fn reject_echo(self, token: &str) -> Result<Self, Failure> {
        let echoes = |raw: &str| {
            raw.contains(token)
                || url::form_urlencoded::parse(raw.as_bytes())
                    .any(|(name, value)| name.contains(token) || value.contains(token))
        };
        let exposed = match &self.target {
            Target::Form { action, body } => echoes(action) || echoes(body),
            Target::Url(url) => echoes(url),
            Target::Qr { code, currency, .. } => {
                echoes(code) || currency.eq_ignore_ascii_case(token)
            }
        };
        if token.is_empty() || exposed || self.trade_no().is_some_and(echoes) {
            return Err(Failure::Network);
        }
        Ok(self)
    }

    pub fn account(&self) -> AccountId {
        self.account
    }

    pub fn purpose(&self) -> Purpose {
        self.purpose
    }

    pub fn trade_no(&self) -> Option<&str> {
        self.trade_no.as_deref()
    }

    pub fn expires_at(&self) -> Option<&str> {
        self.expires_at.as_deref()
    }

    pub fn deadline_ms(&self) -> Option<u64> {
        self.deadline_ms
    }

    pub fn kind(&self) -> Kind {
        match self.target {
            Target::Form { .. } => Kind::Form,
            Target::Url(_) => Kind::Url,
            Target::Qr { .. } => Kind::QrCode,
        }
    }

    pub fn qr_summary(&self, calendar: &Calendar) -> Option<QrSummary> {
        let Target::Qr {
            amount, currency, ..
        } = &self.target
        else {
            return None;
        };
        let unit = if currency == "CNY" { "元" } else { currency };
        Some(QrSummary {
            amount: format!("{amount:.2} {unit}"),
            deadline: self.deadline_ms.and_then(|ms| local_deadline(calendar, ms)),
        })
    }
}

fn local_deadline(calendar: &Calendar, ms: u64) -> Option<String> {
    let local = calendar.local_time((ms / 1000).try_into().ok()?)?;
    let (date, clock) = local.split_once(' ')?;
    let today = calendar.date(calendar.now())?;
    if date == today {
        return Some(format!("今天 {clock}"));
    }
    let (year, rest) = date.split_once('-')?;
    let (month, day) = rest.split_once('-')?;
    let prefix = if today.split_once('-')?.0 == year {
        String::new()
    } else {
        format!("{year}年")
    };
    Some(format!(
        "{prefix}{}月{}日 {clock}",
        month.trim_start_matches('0'),
        day.trim_start_matches('0')
    ))
}
