use super::{
    Action, Failure, Info, MAX_SAFE, Problem, Quote, RELOAD, Realm, Topup, decode, dispatch,
    protocol::valid_code,
};
use crate::{
    checkout::{self, Ticket},
    reports,
};
use std::{
    sync::{Arc, Weak},
    time::Instant,
};

/// Created synchronously when the user presses Recharge. A later selection
/// or cancellation invalidates it even while the worker is still reading.
pub struct Choice {
    marker: Arc<()>,
    info: Info,
    amount: u64,
    method: String,
}

/// Not cloneable. Only this module may construct or submit a reviewed amount.
pub struct Review {
    marker: Arc<()>,
    info: Info,
    quote: Quote,
    reason: Option<&'static str>,
    checked: Instant,
}

impl Review {
    pub fn quote(&self) -> &Quote {
        &self.quote
    }
    pub fn info(&self) -> &Info {
        &self.info
    }
    pub fn reason(&self) -> Option<&'static str> {
        self.reason
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Redemption {
    Balance(f64),
    Subscription,
    Concurrency,
}

impl Redemption {
    pub fn is_subscription(self) -> bool {
        matches!(self, Self::Subscription)
    }

    pub fn message(self, quota_per_unit: Option<f64>) -> String {
        match self {
            Self::Subscription => "订阅兑换成功".to_owned(),
            Self::Concurrency => "并发额度兑换成功".to_owned(),
            Self::Balance(value) => {
                if let Some(unit) = quota_per_unit.filter(|v| v.is_finite() && *v > 0.0)
                    && (0.005..=MAX_SAFE as f64).contains(&(value / unit))
                {
                    return format!("兑换成功，${:.2} 已到账", value / unit);
                }
                "兑换成功，余额已更新".to_owned()
            }
        }
    }
}

fn decision(
    shown: Option<&Quote>,
    fresh: &Quote,
    old: &Info,
    available: bool,
) -> Option<&'static str> {
    let prior = old.offer(fresh.offer.amount);
    if !available && (prior.gift.is_some() || old.multiplier().is_some()) {
        return Some("未能确认最新活动优惠，请核对最新报价后再支付。");
    }
    let Some(shown) = shown else {
        return Some("此前未能显示实付金额，请核对最新报价后再支付。");
    };
    if (shown.payable - fresh.payable).abs() >= 0.005 {
        return Some("实付金额已更新，请核对最新报价后再支付。");
    }
    if (prior.credited_usd - fresh.offer.credited_usd).abs() >= 0.005
        || prior.gift != fresh.offer.gift
    {
        return Some("活动赠送或到账额度已更新，请核对最新报价后再支付。");
    }
    None
}

impl Topup {
    pub fn cancel(&self) {
        if let Ok(mut cache) = self.state().cache()
            && self.current()
        {
            cache.intent = Weak::new();
        }
    }

    pub fn choose(&self, info: &Info, method: &str, amount: u64) -> Result<Choice, Problem> {
        self.check(info)?;
        let state = self.state();
        let _idle = state.write.try_lock().map_err(|_| Failure::Busy)?;
        let mut cache = state.cache()?;
        cache.intent = Weak::new();
        cache.validate(&info.settings, method)?;
        info.amount(method, Some(amount), "")?;
        let marker = Arc::new(());
        cache.intent = Arc::downgrade(&marker);
        Ok(Choice {
            marker,
            info: info.clone(),
            amount,
            method: method.to_owned(),
        })
    }

    fn selected(&self, marker: &Arc<()>, info: &Info, method: &str) -> Result<Arc<()>, Problem> {
        self.check(info)?;
        let cache = self.state().cache()?;
        if !std::ptr::eq(cache.intent.as_ptr(), Arc::as_ptr(marker)) {
            return Err(Failure::Stale.into());
        }
        cache.validate(&info.settings, method)?;
        Ok(cache.quote_generation.clone())
    }

    // A new-api amount can still be quoted without the promotions endpoint.
    // Remove all old discounts from the form as well as the review so that
    // dismissing the dialog cannot promise the unverified gift again.
    fn without_promotions(
        &self,
        marker: &Arc<()>,
        old: &Info,
        method: &str,
    ) -> Result<Info, Problem> {
        self.check(old)?;
        let mut cache = self.state().cache()?;
        if !std::ptr::eq(cache.intent.as_ptr(), Arc::as_ptr(marker)) {
            return Err(Failure::Stale.into());
        }
        cache.validate(&old.settings, method)?;
        let mut info = old.clone();
        if !info.settings.discounts.is_empty() {
            Arc::make_mut(&mut info.settings).discounts.clear();
            let (settings, _) = cache.settings.as_mut().ok_or(Failure::Stale)?;
            *settings = info.settings.clone();
            cache.reset_quotes();
        }
        Ok(info)
    }

    /// Read again just before checkout. This step cannot submit an order.
    /// A quote from a different input or group never counts as already shown.
    pub fn review(&self, choice: Choice, shown: Option<&Quote>) -> Result<Review, Problem> {
        let Choice {
            marker,
            info: old,
            amount,
            method,
        } = choice;
        // Complete any earlier background preview before starting the
        // authoritative quote. A late preview must not replace the new price.
        let _quote = self.state().quote.lock().map_err(|_| Failure::Busy)?;
        let prior_generation = self.selected(&marker, &old, &method)?;
        let shown = shown.filter(|quote| {
            Weak::ptr_eq(&self.active, &quote.active)
                && Arc::ptr_eq(&prior_generation, &quote.generation)
                && quote.method == method
                && quote.offer.amount == amount
                && Arc::ptr_eq(&old.settings, &quote.settings)
        });
        let (info, available) = match self.refresh() {
            Ok(info) => (info, true),
            Err(Problem::Service(
                Failure::Timeout | Failure::Network | Failure::Dns | Failure::Offline,
            )) if self.permit.account().realm() == Realm::Xingmang => {
                (self.without_promotions(&marker, &old, &method)?, false)
            }
            Err(error) => return Err(error),
        };
        let generation = self.selected(&marker, &info, &method)?;
        info.amount(&method, Some(amount), "")?;
        let auth = self.permit.authorized()?;
        let payable = match auth.account.realm() {
            Realm::Xingmang => {
                let raw = dispatch(&self.permit, &auth, Action::Quote(amount))?;
                decode::payable(&auth, &raw, amount)?
            }
            // The historical quote *is* GET checkout-info. Use the just-read
            // fee and multiplier together, from the same server response.
            Realm::Legacy => {
                decode::legacy_payable(amount, info.settings.fee.ok_or(Failure::Network)?)?
            }
        };
        self.selected(&marker, &info, &method)?;
        let offer = info.offer(amount);
        let quote = Quote {
            active: self.active.clone(),
            generation,
            settings: info.settings.clone(),
            method,
            offer,
            payable,
        };
        let reason = decision(shown, &quote, &old, available);
        let mut cache = self.state().cache()?;
        cache.validate(&info.settings, &quote.method)?;
        cache.check_quote(&quote.generation)?;
        if !std::ptr::eq(cache.intent.as_ptr(), Arc::as_ptr(&marker)) {
            return Err(Failure::Stale.into());
        }
        cache.remember(amount, payable);
        Ok(Review {
            marker,
            info,
            quote,
            reason,
            checked: Instant::now(),
        })
    }

    /// Submit a single, consumed review. A lost reply is never retried.
    /// A returned ticket is not proof of payment.
    pub fn order(&self, review: Review, confirmed: bool) -> Result<Ticket, Problem> {
        let state = self.state();
        let _writer = state.write.try_lock().map_err(|_| Failure::Busy)?;
        let quote = &review.quote;
        self.selected(&review.marker, &review.info, &quote.method)?;
        if review.reason.is_some() && !confirmed {
            return Err(Problem::Confirmation);
        }
        if review.checked.elapsed() >= RELOAD {
            return Err(Failure::Stale.into());
        }
        let auth = self.permit.authorized()?;
        let amount = review
            .info
            .amount(&quote.method, Some(quote.offer.amount), "")?;
        {
            let mut cache = state.cache()?;
            cache.validate(&review.info.settings, &quote.method)?;
            cache.check_quote(&quote.generation)?;
            if !std::ptr::eq(cache.intent.as_ptr(), Arc::as_ptr(&review.marker)) {
                return Err(Failure::Stale.into());
            }
            cache.intent = Weak::new();
        }
        let raw = dispatch(
            &self.permit,
            &auth,
            Action::Order {
                amount,
                method: &quote.method,
                payable: quote.payable,
            },
        )
        .map_err(|error| match error {
            Failure::Network | Failure::Timeout | Failure::Dns => Problem::UnknownOrder,
            _ => error.into(),
        })?;
        let ticket = checkout::parse_topup(auth.account, &self.active, &raw, amount as f64)
            .and_then(|ticket| ticket.reject_echo(&auth.token))
            .map_err(|error| match error {
                Failure::Network => Problem::UnknownOrder,
                _ => error.into(),
            })?;
        self.permit.authorized()?;
        #[cfg(any(test, feature = "sample"))]
        if self.practice()
            && let Some(number) = ticket.trade_no()
        {
            crate::orders::sample_topup(&self.permit, number, amount, quote.payable, &quote.method);
        }
        Ok(ticket)
    }

    /// The site supplies the unit. Missing metadata never turns a redemption
    /// response into an invented dollar balance. This is an optional read.
    pub fn quota_per_unit(&self) -> Option<f64> {
        self.permit.authorized().ok()?;
        if self.permit.account().realm() == Realm::Legacy {
            return Some(1.0);
        }
        let answer = self.permit.owner.request(crate::Call::Status).ok()?;
        self.permit.authorized().ok()?;
        if !(200..300).contains(&answer.status) {
            return None;
        }
        reports::unit(&answer.body).map(|unit| unit as f64)
    }

    pub fn redeem(&self, info: &Info, code: &str) -> Result<Redemption, Problem> {
        self.check(info)?;
        let state = self.state();
        let _writer = state.write.try_lock().map_err(|_| Failure::Busy)?;
        let code = code.trim();
        if !valid_code(code) {
            return Err(Problem::InvalidCode);
        }
        if !info.redeem_enabled() {
            return Err(Problem::RedeemDisabled);
        }
        let current = self.info()?;
        if !current.redeem_enabled() {
            return Err(Problem::RedeemDisabled);
        }
        let auth = self.permit.authorized()?;
        let raw =
            dispatch(&self.permit, &auth, Action::Redeem(code)).map_err(|error| match error {
                Failure::Network | Failure::Timeout | Failure::Dns => Problem::UnknownRedemption,
                _ => error.into(),
            })?;
        let result = decode::redeemed(&auth, &raw)?;
        self.permit.authorized()?;
        Ok(result)
    }
}
