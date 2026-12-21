//! Referral data belongs to one authenticated login. Reading, typing and
//! reviewing never move money. Only a still-current one-shot Review may POST.
use crate::{
    AccountId, Bearer, Call, Failure, Realm, Session, commerce, installation::Installation, reports,
};
use amount::Available;
use std::{
    ops::Deref,
    sync::{Arc, Mutex, MutexGuard, Weak},
};
use zeroize::Zeroizing;

mod amount;
mod decode;
#[cfg(any(test, feature = "sample"))]
mod practice;
#[cfg(test)]
mod tests;
mod wire;

#[cfg(any(test, feature = "sample"))]
pub(crate) use practice::sample;
pub(crate) use wire::Operation;

#[derive(Default)]
pub(crate) struct State {
    latest: Mutex<Latest>,
    #[cfg(any(test, feature = "sample"))]
    credited: std::sync::atomic::AtomicU64,
}

#[derive(Default)]
struct Latest {
    page: Weak<Details>,
    review: Weak<()>,
}

#[derive(Clone)]
pub struct Invites {
    permit: Arc<Installation>,
    active: Weak<()>,
}

#[derive(Clone)]
pub struct Page {
    details: Arc<Details>,
    active: Weak<()>,
    auth: Weak<Bearer>,
}

impl Deref for Page {
    type Target = Details;
    fn deref(&self) -> &Self::Target {
        &self.details
    }
}

/// Display-only values. Dollar strings contain no currency symbol and
/// never serve as the source for the server's whole-balance transfer.
pub struct Details {
    pub account: AccountId,
    pub code: Option<String>,
    pub link: Option<String>,
    pub count: u64,
    pub available: String,
    pub history: String,
    pub rate_percent: Option<String>,
    pub invitees: Vec<Invitee>,
    amount: Available,
}

pub struct Invitee {
    pub user_id: u64,
    pub email: Option<String>,
    pub username: Option<String>,
    pub created_at: Option<String>,
    pub total_rebate: String,
}

impl Page {
    pub fn whole_only(&self) -> bool {
        self.account.realm() == Realm::Legacy
    }

    pub fn can_transfer(&self) -> bool {
        self.available != "0"
    }

    pub fn transfer_label(&self) -> &'static str {
        if self.can_transfer() {
            "转入余额"
        } else if self.history != "0" {
            "已全部转入"
        } else {
            "暂无返利"
        }
    }

    pub fn title_amount(&self, input: &str) -> String {
        self.amount
            .select(input)
            .map_or_else(|_| self.available.clone(), |selection| selection.dollars)
    }

    fn select(&self, input: &str) -> Result<amount::Selection> {
        let selection = self.amount.select(input)?;
        if selection.exceeds {
            return Err(Problem::Over);
        }
        Ok(selection)
    }

    pub fn preview(&self, input: &str) -> Result<String> {
        Ok(self.select(input)?.dollars)
    }
}

#[derive(Clone, Copy)]
enum Transfer {
    Quota(u64),
    Legacy,
}

pub struct Review {
    page: Page,
    stamp: Arc<()>,
    selection: amount::Selection,
}

impl Review {
    pub fn amount(&self) -> &str {
        &self.selection.dollars
    }
}

pub enum Outcome {
    /// The conversion factor or amount changed before the POST. No write.
    Changed(Page),
    /// Acknowledged. None means the remaining amount could not be verified.
    Transferred(Option<Page>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    Service(Failure),
    Amount,
    Empty,
    Over,
    Refused,
    Unconfirmed,
}

impl From<Failure> for Problem {
    fn from(error: Failure) -> Self {
        Self::Service(error)
    }
}

impl Problem {
    pub fn message(self) -> &'static str {
        match self {
            Self::Service(Failure::Stale) => "账号或返利信息已变化，请刷新后重新确认。",
            Self::Service(Failure::Busy) => "正在处理返利请求，请稍候。",
            Self::Service(Failure::Restricted) | Self::Refused => {
                "当前账号暂时无法完成此操作，请刷新返利信息。"
            }
            Self::Service(error) => error.message(),
            Self::Amount => "请输入大于 0 且至少能转入一个额度单位的金额。",
            Self::Empty => "当前没有可转入的返利。",
            Self::Over => "转入金额不能超过可用返利。",
            Self::Unconfirmed => "未能确认转入结果，请先刷新返利和余额核对，避免重复提交。",
        }
    }

    fn after_write(error: Failure) -> Self {
        match error {
            Failure::Network
            | Failure::Timeout
            | Failure::Offline
            | Failure::Dns
            | Failure::Unknown => Self::Unconfirmed,
            _ => Self::Service(error),
        }
    }
}

type Result<T> = std::result::Result<T, Problem>;

impl Session {
    pub fn invites(&self) -> std::result::Result<Invites, Failure> {
        Ok(Invites {
            permit: Arc::new(self.installation()?),
            active: Arc::downgrade(self.active.as_ref().ok_or(Failure::SessionLost)?),
        })
    }
}

impl Invites {
    fn state(&self) -> &State {
        &self.permit.provisioning.topup().invite
    }

    pub fn account(&self) -> AccountId {
        self.permit.account()
    }

    pub fn current(&self) -> bool {
        self.permit.current()
    }

    pub fn practice(&self) -> bool {
        #[cfg(any(test, feature = "sample"))]
        {
            let wire = &self.permit.owner.wire;
            self.current() && !wire.online() && wire.chat_example() && wire.practice_keys()
        }
        #[cfg(not(any(test, feature = "sample")))]
        {
            false
        }
    }

    pub fn owns(&self, page: &Page) -> bool {
        self.account() == page.account
            && Weak::ptr_eq(&self.active, &page.active)
            && self
                .permit
                .authorized()
                .is_ok_and(|auth| std::ptr::eq(auth.as_ref(), page.auth.as_ptr()))
    }

    // Shared across all handles for this login. A second click fails fast
    // while the first request is in flight, never waiting to submit later.
    fn lock(&self) -> Result<MutexGuard<'_, Latest>> {
        self.permit.authorized()?;
        self.state()
            .latest
            .try_lock()
            .map_err(|_| Failure::Busy.into())
    }

    fn check(&self, latest: &Latest, page: &Page) -> Result<()> {
        if !self.owns(page) || !std::ptr::eq(latest.page.as_ptr(), page.details.as_ref()) {
            return Err(Failure::Stale.into());
        }
        Ok(())
    }

    fn fetch(&self) -> Result<Page> {
        let auth = self.permit.authorized()?;
        let unit = match self.account().realm() {
            Realm::Xingmang => {
                let status = self.permit.owner.request(Call::Status)?;
                self.permit.authorized()?;
                if status.status != 200 {
                    return Err(Failure::Network.into());
                }
                reports::unit(&status.body).ok_or(Failure::Network)?
            }
            Realm::Legacy => 1,
        };
        let op = Operation::new(self, None)?;
        let raw = Zeroizing::new(commerce::request(&self.permit, Call::Invite(&auth, op))?);
        let details = decode::details(&auth, &raw, unit)?;
        self.permit.authorized()?;
        Ok(Page {
            details: Arc::new(details),
            active: self.active.clone(),
            auth: Arc::downgrade(&auth),
        })
    }

    fn refresh(&self, latest: &mut Latest) -> Result<Page> {
        *latest = Latest::default();
        let page = self.fetch()?;
        latest.page = Arc::downgrade(&page.details);
        Ok(page)
    }

    pub fn load(&self) -> Result<Page> {
        let mut latest = self.lock()?;
        self.refresh(&mut latest)
    }

    /// Local only. Drop the returned review to cancel. A later review or
    /// refresh invalidates it even when the new amount is identical.
    pub fn review(&self, page: &Page, amount: &str) -> Result<Review> {
        let mut latest = self.lock()?;
        self.check(&latest, page)?;
        if self.permit.owner.wire.online() {
            return Err(Failure::Restricted.into());
        }
        latest.review = Weak::new();
        let selection = page.select(amount)?;
        let stamp = Arc::new(());
        latest.review = Arc::downgrade(&stamp);
        Ok(Review {
            page: page.clone(),
            stamp,
            selection,
        })
    }

    pub fn confirm(&self, review: Review) -> Result<Outcome> {
        let mut latest = self.lock()?;
        self.check(&latest, &review.page)?;
        if !std::ptr::eq(latest.review.as_ptr(), review.stamp.as_ref()) {
            return Err(Failure::Stale.into());
        }
        latest.review = Weak::new();
        let fresh = self.fetch()?;
        if fresh.amount != review.page.amount {
            latest.page = Arc::downgrade(&fresh.details);
            return Ok(Outcome::Changed(fresh));
        }

        // Retire the page before dispatch. A lost or malformed reply must
        // never allow another submission against this old balance.
        latest.page = Weak::new();
        let auth = self.permit.authorized()?;
        let op = Operation::new(self, Some(review.selection.transfer))?;
        let reply = commerce::request(&self.permit, Call::Invite(&auth, op))
            .map(Zeroizing::new)
            .map_err(Problem::after_write)?;
        decode::receipt(&auth, &reply)?;
        let updated = self.refresh(&mut latest).ok().filter(|page| {
            fresh
                .amount
                .matches_remainder(review.selection.transfer, &page.amount)
        });
        self.permit.authorized()?;
        Ok(Outcome::Transferred(updated))
    }
}
