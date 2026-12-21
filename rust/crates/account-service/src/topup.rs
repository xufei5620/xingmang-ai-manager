//! Recharge is independent of subscriptions. A preview quote never creates
//! an order. Each explicit attempt has one account, choice and one-shot review.
use crate::{Bearer, Call, Failure, Realm, Session, commerce, installation::Installation};
use catalog::Settings;
use protocol::Action;
use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Mutex, MutexGuard, Weak},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

mod catalog;
mod decode;
mod payment;
#[cfg(any(test, feature = "sample"))]
mod practice;
mod protocol;
#[cfg(test)]
mod tests;

pub(crate) use catalog::Channel;
pub use catalog::{Gift, Incentive, Info, Method, Offer, Quote};
pub use payment::{Choice, Redemption, Review};
#[cfg(any(test, feature = "sample"))]
pub(crate) use practice::sample;
pub(crate) use protocol::Operation;
#[cfg(test)]
pub(crate) use protocol::test_redeem;

const MAX_SAFE: u64 = 9_007_199_254_740_991;
const RELOAD: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    Service(Failure),
    Method,
    Hidden,
    MissingAmount,
    Amount(u64),
    Confirmation,
    RedeemDisabled,
    InvalidCode,
    UnknownOrder,
    UnknownRedemption,
}

impl From<Failure> for Problem {
    fn from(error: Failure) -> Self {
        Self::Service(error)
    }
}

impl Problem {
    pub fn failure(self) -> Option<Failure> {
        match self {
            Self::Service(failure) => Some(failure),
            _ => None,
        }
    }
    pub fn message(self) -> String {
        match self {
            Self::Service(Failure::Busy) => "正在处理上一次操作，请稍候。",
            Self::Service(Failure::Stale) => "当前账号或充值选项已改变，请重新选择。",
            Self::Service(failure) => failure.message(),
            Self::Method => "当前支付方式暂不可用，请重新选择。",
            Self::Hidden => "该付款方式已暂停使用，请更换其他付款方式。",
            Self::MissingAmount => "请选择充值档位或输入充值金额。",
            Self::Amount(minimum) => return format!("充值金额不能低于 {minimum}，请输入整数"),
            Self::Confirmation => "请核对最新报价后再支付。",
            Self::RedeemDisabled => "当前账号暂不支持兑换充值码。",
            Self::InvalidCode => "兑换码无效或已使用，请核对后再试。",
            Self::UnknownOrder => {
                "暂时无法确认订单是否创建，请先在“我的订单”中核对，避免重复下单。"
            }
            Self::UnknownRedemption => {
                "暂时无法确认兑换结果，请先刷新余额及订阅信息，避免重复兑换。"
            }
        }
        .to_owned()
    }
}

#[derive(Default)]
struct Cache {
    auth: Weak<Bearer>,
    settings: Option<(Arc<Settings>, Instant)>,
    hidden: HashSet<String>,
    quotes: VecDeque<(u64, f64)>,
    quote_generation: Arc<()>,
    intent: Weak<()>,
}

impl Cache {
    fn visible(&self, id: &str) -> bool {
        !self.hidden.contains(&id.trim().to_ascii_lowercase())
    }

    fn validate(&self, settings: &Arc<Settings>, method: &str) -> Result<(), Problem> {
        if !self.visible(method) {
            return Err(Problem::Hidden);
        }
        if !self
            .settings
            .as_ref()
            .is_some_and(|(latest, _)| Arc::ptr_eq(latest, settings))
        {
            return Err(Failure::Stale.into());
        }
        Ok(())
    }

    fn reset_quotes(&mut self) {
        self.quotes.clear();
        self.quote_generation = Arc::new(());
    }

    fn check_quote(&self, generation: &Arc<()>) -> Result<(), Problem> {
        if !Arc::ptr_eq(&self.quote_generation, generation) {
            return Err(Failure::Stale.into());
        }
        Ok(())
    }

    fn remember(&mut self, amount: u64, price: f64) {
        self.quotes.retain(|&(n, _)| n != amount);
        if self.quotes.len() >= 64 {
            self.quotes.pop_front();
        }
        self.quotes.push_back((amount, price));
    }
}

#[derive(Default)]
pub(crate) struct State {
    pub(crate) invite: Arc<crate::invite::State>,
    // Never keep the cache lock across HTTP. Selection changes and cancellation
    // must remain available even while the worker is waiting for a quote.
    cache: Mutex<Cache>,
    read: Mutex<()>,
    quote: Mutex<()>,
    write: Mutex<()>,
    #[cfg(any(test, feature = "sample"))]
    example: Arc<practice::Demo>,
}

impl State {
    fn cache(&self) -> Result<MutexGuard<'_, Cache>, Failure> {
        self.cache.lock().map_err(|_| Failure::Busy)
    }
}

#[derive(Clone)]
pub struct Topup {
    permit: Arc<Installation>,
    active: Weak<()>,
}

impl Session {
    pub fn topup(&self) -> Result<Topup, Failure> {
        Ok(Topup {
            permit: Arc::new(self.installation()?),
            active: Arc::downgrade(self.active.as_ref().ok_or(Failure::SessionLost)?),
        })
    }
}

fn dispatch(
    permit: &Installation,
    auth: &Bearer,
    action: Action<'_>,
) -> Result<Zeroizing<String>, Failure> {
    let op = Operation::new(permit.account(), action, permit.provisioning.topup())?;
    commerce::request(permit, Call::Topup(auth, op)).map(Zeroizing::new)
}

fn settings(permit: &Installation, fresh: bool) -> Result<Arc<Settings>, Failure> {
    let state = permit.provisioning.topup();
    let start = Instant::now();
    let _worker = state.read.lock().map_err(|_| Failure::Busy)?;
    let auth = permit.authorized()?;
    {
        let mut cache = state.cache()?;
        if !std::ptr::eq(cache.auth.as_ptr(), &*auth) {
            cache.auth = Arc::downgrade(&auth);
            cache.settings = None;
            cache.reset_quotes();
            cache.intent = Weak::new();
        }
        if let Some((data, loaded)) = &cache.settings
            && loaded.elapsed() < RELOAD
            && (!fresh || *loaded > start)
        {
            return Ok(data.clone());
        }
    }
    let body = dispatch(permit, &auth, Action::Info)?;
    let next = decode::settings(&auth, &body)?;
    let mut cache = state.cache()?;
    permit.authorized()?;
    // The server may change CNY per dollar independently of the preset and
    // discount tables. Even an identical refreshed table needs new quotes.
    cache.reset_quotes();
    if let Some((data, loaded)) = &mut cache.settings
        && **data == next
    {
        *loaded = Instant::now();
        return Ok(data.clone());
    }
    let next = Arc::new(next);
    cache.settings = Some((next.clone(), Instant::now()));
    Ok(next)
}

pub(crate) fn subscription_methods(
    permit: &Installation,
    fresh: bool,
) -> Result<Vec<Channel>, Failure> {
    let data = settings(permit, fresh)?;
    let cache = permit.provisioning.topup().cache()?;
    permit.authorized()?;
    Ok(data
        .channels
        .iter()
        .filter(|m| cache.visible(m.id()))
        .cloned()
        .collect())
}

pub(crate) fn method_shown(permit: &Installation, id: &str) -> Result<(), Failure> {
    let cache = permit.provisioning.topup().cache()?;
    permit.authorized()?;
    if !cache.visible(id) {
        return Err(Failure::Restricted);
    }
    if !cache
        .settings
        .as_ref()
        .is_some_and(|(settings, _)| settings.channels.iter().any(|channel| channel.id() == id))
    {
        return Err(Failure::Stale);
    }
    Ok(())
}

impl Topup {
    fn state(&self) -> &State {
        self.permit.provisioning.topup()
    }

    pub fn current(&self) -> bool {
        self.permit.current() && self.active.strong_count() != 0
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

    /// Apply only a successfully read list already scoped to this version and
    /// platform. On a status read failure the caller leaves this list intact.
    pub fn set_hidden_methods(&self, hidden: &[String]) -> Result<(), Problem> {
        let next = hidden
            .iter()
            .take(16)
            .map(|id| id.trim().to_ascii_lowercase())
            .filter(|id| protocol::valid_id(id))
            .collect();
        let mut cache = self.state().cache()?;
        self.permit.authorized()?;
        cache.hidden = next;
        Ok(())
    }

    /// Reads here do not ask the site about plans, subscriptions or history.
    pub fn info(&self) -> Result<Info, Problem> {
        self.load(false)
    }

    pub fn refresh(&self) -> Result<Info, Problem> {
        self.load(true)
    }

    fn load(&self, fresh: bool) -> Result<Info, Problem> {
        let data = settings(&self.permit, fresh)?;
        let cache = self.state().cache()?;
        self.permit.authorized()?;
        let methods = data
            .methods
            .iter()
            .filter(|m| cache.visible(&m.id))
            .cloned()
            .collect();
        Ok(Info {
            active: self.active.clone(),
            settings: data,
            methods,
        })
    }

    fn check(&self, info: &Info) -> Result<(), Problem> {
        self.permit.authorized()?;
        if !Weak::ptr_eq(&self.active, &info.active) {
            return Err(Failure::Stale.into());
        }
        Ok(())
    }

    /// A worker can request up to the first 16 quick choices one by one.
    /// Results for the same amount are shared because both APIs quote by
    /// amount, while the displayed quote remains bound to its chosen method.
    pub fn quote(&self, info: &Info, method: &str, amount: u64) -> Result<Quote, Problem> {
        self.check(info)?;
        info.amount(method, Some(amount), "")?;
        let state = self.state();
        let _worker = state.quote.lock().map_err(|_| Failure::Busy)?;
        let auth = self.permit.authorized()?;
        let (generation, cached) = {
            let cache = state.cache()?;
            cache.validate(&info.settings, method)?;
            let cached = cache
                .quotes
                .iter()
                .find(|(n, _)| *n == amount)
                .map(|(_, price)| *price);
            (cache.quote_generation.clone(), cached)
        };
        let payable = if let Some(price) = cached {
            price
        } else {
            let raw = dispatch(&self.permit, &auth, Action::Quote(amount))?;
            let price = decode::payable(&auth, &raw, amount)?;
            let mut cache = state.cache()?;
            self.check(info)?;
            cache.validate(&info.settings, method)?;
            cache.check_quote(&generation)?;
            cache.remember(amount, price);
            price
        };
        self.check(info)?;
        self.state().cache()?.check_quote(&generation)?;
        Ok(Quote {
            active: self.active.clone(),
            generation,
            settings: info.settings.clone(),
            method: method.to_owned(),
            offer: info.offer(amount),
            payable,
        })
    }
}
