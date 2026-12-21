//! Account-bound subscription purchases. A read is never an order. Only
//! confirm consumes the user's displayed review and can produce a checkout
//! ticket or debit the wallet. A ticket alone says nothing about payment.
use crate::{
    AccountId, Balance, Call, Failure, Realm, Session, checkout, commerce,
    installation::Installation, now, reports, topup,
};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use zeroize::Zeroizing;

mod decode;
mod model;
#[cfg(any(test, feature = "sample"))]
mod practice;
#[cfg(test)]
mod tests;
mod wire;

use model::preference_key;
pub use model::{
    Catalog, Method, Page, Plan, Subscription, Window, preference_label, preference_note,
};
#[cfg(any(test, feature = "sample"))]
pub use practice::SampleChange;
#[cfg(any(test, feature = "sample"))]
pub(crate) use practice::{SampleOverview, sample};
pub(crate) use wire::Operation;
pub use xingmang_billing_core::projection::BillingPreference as Preference;

enum Action {
    List,
    Subscriptions,
    Preference(Preference),
    Order(u64, Method),
}

#[derive(Default)]
pub(crate) struct State {
    latest: Mutex<Latest>,
    #[cfg(any(test, feature = "sample"))]
    demo: Mutex<practice::Demo>,
}

#[derive(Default)]
struct Latest {
    page: Weak<Catalog>,
    review: Weak<()>,
}

#[derive(Clone)]
pub struct Plans {
    permit: Arc<Installation>,
    active: Weak<()>,
    state: Arc<State>,
}

pub struct Review {
    page: Page,
    index: usize,
    renewing: bool,
    method: Method,
    stamp: Arc<()>,
}

impl Review {
    pub fn plan(&self) -> &Plan {
        &self.page.plans[self.index]
    }
    pub fn renewing(&self) -> bool {
        self.renewing
    }
    pub fn method(&self) -> &Method {
        &self.method
    }
}

pub enum Outcome {
    /// The price, terms, selected channel or renewal changed. The host keeps
    /// its renewal title, displays this new page and requests another review.
    Changed(Page),
    Gone(Page),
    /// None means the debit succeeded but refreshing the page failed.
    Purchased(Option<Page>),
    Checkout(checkout::Ticket),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    Service(Failure),
    ConfirmationRequired,
    Unavailable,
    Insufficient,
    UnknownBalance,
    RenewalChanged,
    Unconfirmed,
}

impl From<Failure> for Problem {
    fn from(error: Failure) -> Self {
        Self::Service(error)
    }
}

impl Problem {
    fn write(error: Failure) -> Self {
        match error {
            Failure::Network
            | Failure::Timeout
            | Failure::Dns
            | Failure::Offline
            | Failure::Unknown => Self::Unconfirmed,
            _ => Self::Service(error),
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::Service(Failure::Stale) => "账号或套餐信息已变化，请刷新后重新确认。",
            Self::Service(Failure::Restricted) => "当前账号或支付渠道暂不支持此操作。",
            Self::Service(Failure::Busy) => "正在处理套餐请求，请稍候。",
            Self::Service(error) => error.message(),
            Self::ConfirmationRequired => "请先确认这次修改。",
            Self::Unavailable => "套餐或支付方式不可用，请重新选择。",
            Self::Insufficient => "余额不足，请先充值差额或选择其他支付方式。",
            Self::UnknownBalance => "暂时无法核对余额，请刷新后再试。",
            Self::RenewalChanged => "当前订阅已变化，请刷新并重新选择套餐。",
            Self::Unconfirmed => "未能确认操作结果，请先刷新订阅和订单核对，避免重复提交。",
        }
    }
}

type Result<T> = std::result::Result<T, Problem>;

impl Session {
    pub fn plans(&self) -> std::result::Result<Plans, Failure> {
        Ok(Plans {
            permit: Arc::new(self.installation()?),
            active: Arc::downgrade(self.active.as_ref().ok_or(Failure::SessionLost)?),
            state: self.plans.clone(),
        })
    }
}

impl Plans {
    pub fn account(&self) -> AccountId {
        self.permit.account()
    }

    pub fn current(&self) -> bool {
        self.permit.current()
    }

    pub fn owns(&self, page: &Page) -> bool {
        self.current() && page.account == self.account() && Weak::ptr_eq(&self.active, &page.active)
    }

    pub fn practice(&self) -> bool {
        #[cfg(any(test, feature = "sample"))]
        {
            self.current()
                && !self.permit.owner.wire.online()
                && self.permit.owner.wire.chat_example()
        }
        #[cfg(not(any(test, feature = "sample")))]
        {
            false
        }
    }

    // Only one operation may use a displayed page at a time. Callers never
    // wait on this mutex: concurrent clicks fail before any second request.
    fn lock(&self) -> Result<MutexGuard<'_, Latest>> {
        self.permit.authorized()?;
        self.state
            .latest
            .try_lock()
            .map_err(|_| Failure::Busy.into())
    }

    fn check(&self, latest: &Latest, page: &Page) -> Result<()> {
        if !self.owns(page) || !std::ptr::eq(latest.page.as_ptr(), page.catalog.as_ref()) {
            return Err(Failure::Stale.into());
        }
        Ok(())
    }

    fn send(&self, action: Action) -> Result<Zeroizing<String>> {
        let auth = self.permit.authorized()?;
        let write = matches!(action, Action::Order(..) | Action::Preference(_));
        let op = Operation::new(self, action)?;
        commerce::request(&self.permit, Call::Plans(&auth, op))
            .map(Zeroizing::new)
            .map_err(|error| {
                if write {
                    Problem::write(error)
                } else {
                    error.into()
                }
            })
    }

    fn wallet(&self) -> Result<(Option<u64>, Option<i64>)> {
        if self.account().realm() == Realm::Legacy {
            #[cfg(any(test, feature = "sample"))]
            if self.practice() {
                let auth = self.permit.authorized()?;
                let Balance::Legacy { amount } = self.permit.owner.get_profile(&auth)?.balance
                else {
                    return Err(Failure::WrongRealm.into());
                };
                self.permit.authorized()?;
                let balance = self.practice_wallet(reports::legacy_micro(amount))?;
                return Ok((None, balance));
            }
            return Ok((None, None));
        }
        let auth = self.permit.authorized()?;
        let unit = self
            .permit
            .owner
            .request(Call::Status)
            .ok()
            .filter(|res| res.status == 200)
            .and_then(|res| reports::unit(&res.body));
        self.permit.authorized()?;
        let remaining = match self.permit.owner.get_profile(&auth) {
            Ok(profile) => match profile.balance {
                Balance::Xingmang { remaining, .. } => remaining,
                _ => return Err(Failure::WrongRealm.into()),
            },
            Err(Failure::Network | Failure::Timeout | Failure::Offline | Failure::Dns) => None,
            Err(error) => return Err(error.into()),
        };
        self.permit.authorized()?;
        let balance = remaining.and_then(|value| {
            let micros = i128::from(value) * 1_000_000;
            i64::try_from(micros.div_euclid(i128::from(unit.filter(|n| *n > 0)?))).ok()
        });
        #[cfg(any(test, feature = "sample"))]
        let balance = if self.practice() {
            self.practice_wallet(balance)?
        } else {
            balance
        };
        Ok((unit, balance))
    }

    fn fetch(&self, fresh: bool) -> Result<Page> {
        let auth = self.permit.authorized()?;
        let (unit, balance_micro_usd) = self.wallet()?;
        let channels = match topup::subscription_methods(&self.permit, fresh) {
            Ok(methods) => methods,
            Err(
                Failure::Network
                | Failure::Offline
                | Failure::Timeout
                | Failure::Dns
                | Failure::Restricted,
            ) => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        let own = self.send(Action::Subscriptions)?;
        // The server accepts only the plan ID. Fetch the catalogue last so no
        // other network read can separate the final price check and the POST.
        let list = self.send(Action::List)?;
        let plans = decode::plans(&auth, &list, &channels, unit)?;
        let (preference, subscriptions) =
            decode::subscriptions(&auth, &own, &plans, unit, now() as i64)?;
        self.permit.authorized()?;
        Ok(Page {
            account: auth.account,
            active: self.active.clone(),
            catalog: Arc::new(Catalog {
                plans,
                subscriptions,
                preference,
                balance_micro_usd,
            }),
        })
    }

    fn refresh(&self, latest: &mut Latest, fresh: bool) -> Result<Page> {
        let page = self.fetch(fresh)?;
        latest.page = Arc::downgrade(&page.catalog);
        latest.review = Weak::new();
        Ok(page)
    }

    pub fn load(&self) -> Result<Page> {
        let mut latest = self.lock()?;
        self.refresh(&mut latest, false)
    }

    pub fn set_preference(&self, page: &Page, choice: Preference, confirmed: bool) -> Result<Page> {
        if !confirmed {
            return Err(Problem::ConfirmationRequired);
        }
        let mut latest = self.lock()?;
        self.check(&latest, page)?;
        if !page.show_preference() {
            return Err(Problem::Unavailable);
        }
        let auth = self.permit.authorized()?;
        let current = self.send(Action::Subscriptions)?;
        let (saved, _) = decode::subscriptions(&auth, &current, &page.plans, None, now() as i64)?;
        if saved != page.preference {
            return Err(Failure::Stale.into());
        }
        if saved != Some(choice) {
            *latest = Latest::default();
            let raw = self.send(Action::Preference(choice))?;
            decode::receipt(&auth, &raw, Some(choice)).map_err(Problem::write)?;
        }
        let updated = self.refresh(&mut latest, false).map_err(|e| match e {
            Problem::Service(failure) => Problem::write(failure),
            _ => e,
        })?;
        if updated.preference != Some(choice) {
            return Err(Problem::Unconfirmed);
        }
        Ok(updated)
    }

    /// No I/O or charging. A newer choice supersedes a previously open
    /// confirmation even when both screens belong to the same login.
    pub fn review(&self, page: &Page, id: u64, renewing: bool, method: Method) -> Result<Review> {
        let mut latest = self.lock()?;
        self.check(&latest, page)?;
        latest.review = Weak::new();
        let index = page
            .plans
            .iter()
            .position(|p| p.id == id)
            .ok_or(Problem::Unavailable)?;
        let plan = &page.plans[index];
        if !method.valid(self.account().realm()) || !plan.supports(&method) {
            return Err(Problem::Unavailable);
        }
        if renewing != page.renewal(id).is_some() {
            return Err(Problem::RenewalChanged);
        }
        if method == Method::Balance
            && plan.currency == "USD"
            && page.balance_micro_usd.ok_or(Problem::UnknownBalance)? < plan.price_micros
        {
            return Err(Problem::Insufficient);
        }
        let stamp = Arc::new(());
        latest.review = Arc::downgrade(&stamp);
        Ok(Review {
            page: page.clone(),
            index,
            renewing,
            method,
            stamp,
        })
    }

    /// Consume exactly one reviewed choice. Never fall back to a different
    /// channel, auto-retry, poll an order here or treat a ticket as paid.
    pub fn confirm(&self, review: Review) -> Result<Outcome> {
        let mut latest = self.lock()?;
        self.check(&latest, &review.page)?;
        if !std::ptr::eq(latest.review.as_ptr(), review.stamp.as_ref()) {
            return Err(Failure::Stale.into());
        }
        latest.review = Weak::new();
        let fresh = self.refresh(&mut latest, true)?;
        let plan = review.plan();
        let Some(next) = fresh.plans.iter().find(|p| p.id == plan.id) else {
            return Ok(Outcome::Gone(fresh));
        };
        let renewal = |page: &Page| page.renewal(plan.id).map(|sub| (sub.id, sub.ends_at_ms));
        let method = review.method();
        if !plan.unchanged(next, method)
            || renewal(&fresh) != renewal(&review.page)
            || (*method == Method::Balance
                && fresh.balance_micro_usd != review.page.balance_micro_usd)
        {
            return Ok(Outcome::Changed(fresh));
        }
        if *method != Method::Balance {
            topup::method_shown(&self.permit, method.channel())?;
        }
        let auth = self.permit.authorized()?;
        *latest = Latest::default();
        let raw = self.send(Action::Order(plan.id, method.clone()))?;
        decode::check_order(&auth, &raw, plan.id).map_err(Problem::write)?;
        if *method == Method::Balance {
            decode::receipt(&auth, &raw, None).map_err(Problem::write)?;
            return match self.refresh(&mut latest, false) {
                Ok(page) => Ok(Outcome::Purchased(Some(page))),
                Err(Problem::Service(e @ (Failure::Stale | Failure::SessionLost))) => Err(e.into()),
                Err(_) => Ok(Outcome::Purchased(None)),
            };
        }
        let ticket =
            checkout::parse_subscription(auth.account, &self.active, &raw, method.provider())
                .and_then(|ticket| ticket.reject_echo(&auth.token))
                .map_err(Problem::write)?;
        self.permit.authorized()?;
        #[cfg(any(test, feature = "sample"))]
        if self.practice()
            && let Some(trade) = ticket.trade_no()
        {
            crate::orders::sample_subscription(
                &self.permit,
                trade,
                plan.id,
                method.channel(),
                plan.price_micros,
                &plan.currency,
            );
        }
        Ok(Outcome::Checkout(ticket))
    }
}
