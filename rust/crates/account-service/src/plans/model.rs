use super::{AccountId, Preference, Realm};
use std::{
    ops::Deref,
    sync::{Arc, Weak},
};
use xingmang_billing_core::{projection::MICRO_USD_PER_DOLLAR, usage::UsageCost};

pub fn preference_label(preference: Preference) -> &'static str {
    match preference {
        Preference::SubscriptionFirst => "优先用订阅",
        Preference::WalletFirst => "优先用余额",
        Preference::SubscriptionOnly => "只用订阅",
        Preference::WalletOnly => "只用余额",
    }
}

pub fn preference_note(preference: Preference) -> &'static str {
    match preference {
        Preference::SubscriptionFirst => "订阅额度用尽后自动改扣余额，使用不中断。",
        Preference::WalletFirst => "余额用尽后扣除订阅额度。",
        Preference::SubscriptionOnly => "订阅额度用尽后停止使用，需续购订阅或更改扣费顺序。",
        Preference::WalletOnly => "不使用订阅额度，全部用量从余额扣除。",
    }
}

pub(super) fn preference_key(preference: Preference) -> &'static str {
    match preference {
        Preference::SubscriptionFirst => "subscription_first",
        Preference::WalletFirst => "wallet_first",
        Preference::SubscriptionOnly => "subscription_only",
        Preference::WalletOnly => "wallet_only",
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Method {
    Balance,
    Epay(String),
    Stripe,
    Creem,
    WaffoPancake,
}

impl Method {
    pub fn label(&self) -> &str {
        match self {
            Self::Balance => "账号余额",
            Self::Epay(name) => match name.as_str() {
                "alipay" => "支付宝",
                "wxpay" | "wechatpay" | "wechat" => "微信支付",
                "qqpay" => "QQ 钱包",
                _ => name,
            },
            Self::Stripe => "Stripe",
            Self::Creem => "Creem",
            Self::WaffoPancake => "Waffo Pancake",
        }
    }

    pub(super) fn provider(&self) -> &'static str {
        match self {
            Self::Balance => "balance",
            Self::Epay(_) => "epay",
            Self::Stripe => "stripe",
            Self::Creem => "creem",
            Self::WaffoPancake => "waffo-pancake",
        }
    }

    pub(super) fn channel(&self) -> &str {
        match self {
            Self::Epay(id) => id,
            Self::WaffoPancake => "waffo_pancake",
            _ => self.provider(),
        }
    }

    pub(super) fn valid(&self, realm: Realm) -> bool {
        match self {
            Self::Epay(id) => {
                !id.is_empty()
                    && id.len() <= 64
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            }
            _ => realm == Realm::Xingmang,
        }
    }
}

/// The posted amount is selected by the server. Never convert this price
/// using the display currency, a historical exchange rate or an offer.
#[derive(Clone, PartialEq, Eq)]
pub struct Plan {
    pub id: u64,
    pub title: String,
    pub subtitle: String,
    pub currency: String,
    /// Millionths of the listed currency. This is not always USD.
    pub price_micros: i64,
    pub allow_balance_pay: bool,
    pub methods: Vec<Method>,
    pub total_micro_usd: Option<i64>,
    pub(super) duration: &'static str,
    pub(super) count: u64,
    pub(super) quota: Option<u64>,
    pub(super) reset: &'static str,
    pub(super) reset_seconds: u64,
    pub(super) products: [Option<String>; 3],
    pub(super) group: Option<String>,
}

fn dollars(micros: i64) -> String {
    let amount = UsageCost::from_quota(micros.unsigned_abs(), Some(MICRO_USD_PER_DOLLAR as u64))
        .expect("the display unit is positive");
    if micros < 0 {
        format!("-{amount}")
    } else {
        amount.to_string()
    }
}

impl Plan {
    pub fn price_text(&self) -> String {
        let symbol = match self.currency.as_str() {
            "USD" => "$".to_owned(),
            "CNY" => "¥".to_owned(),
            unit => format!("{unit} "),
        };
        let amount = self.price_micros;
        if amount % MICRO_USD_PER_DOLLAR == 0 {
            return format!("{symbol}{}", amount / MICRO_USD_PER_DOLLAR);
        }
        // The old card uses Number.toFixed(2). A binary-exact half-cent
        // (e.g. 0.125) rounds up there, whereas Rust formatting ties to even.
        if amount % 125_000 == 0 {
            let cents = (i128::from(amount) + 5_000) / 10_000;
            return format!("{symbol}{}.{:02}", cents / 100, cents % 100);
        }
        format!("{symbol}{:.2}", amount as f64 / MICRO_USD_PER_DOLLAR as f64)
    }

    pub fn duration_unit(&self) -> &'static str {
        self.duration
    }

    pub fn duration_text(&self) -> Option<String> {
        let n = self.count;
        if n == 0 {
            return None;
        }
        let (value, unit) = match self.duration {
            "year" => (n, "年"),
            "month" => (n, "个月"),
            "day" => (n, "天"),
            "hour" => (n, "小时"),
            "custom" if n.is_multiple_of(86_400) => (n / 86_400, "天"),
            "custom" if n.is_multiple_of(3_600) => (n / 3_600, "小时"),
            _ => return None,
        };
        Some(format!("{value} {unit}"))
    }

    pub fn term_text(&self) -> String {
        let mut parts = Vec::new();
        if let Some(duration) = self.duration_text() {
            parts.push(format!("/ {duration}"));
        }
        if let Some(total) = self.total_micro_usd.filter(|v| *v > 0) {
            parts.push(format!("含 {} 额度", dollars(total)));
        }
        if self.reset == "daily" && self.quota.is_some_and(|n| n > 0) {
            parts.push("每天重置额度".to_owned());
        }
        parts.join("，")
    }

    pub(super) fn supports(&self, method: &Method) -> bool {
        match method {
            Method::Balance => self.allow_balance_pay,
            _ => self.methods.contains(method),
        }
    }

    fn product(&self, method: &Method) -> Option<&str> {
        let index = match method {
            Method::Stripe => 0,
            Method::Creem => 1,
            Method::WaffoPancake => 2,
            _ => return None,
        };
        self.products[index].as_deref()
    }

    pub(super) fn unchanged(&self, fresh: &Self, method: &Method) -> bool {
        self.id == fresh.id
            && self.price_micros == fresh.price_micros
            && self.currency == fresh.currency
            && self.title == fresh.title
            && self.duration_text() == fresh.duration_text()
            && (self.duration != "custom"
                || fresh.duration != "custom"
                || self.count == fresh.count)
            && self.quota == fresh.quota
            && self.total_micro_usd == fresh.total_micro_usd
            && self.reset == fresh.reset
            && self.reset_seconds == fresh.reset_seconds
            && self.group == fresh.group
            && self.product(method) == fresh.product(method)
            && fresh.supports(method)
    }
}

#[derive(Clone)]
pub struct Window {
    pub label: &'static str,
    pub unlimited: bool,
    pub total_micro_usd: Option<i64>,
    pub used_micro_usd: Option<i64>,
    pub reset_at_ms: Option<i64>,
}

#[derive(Clone)]
pub struct Subscription {
    pub id: u64,
    pub plan_id: Option<u64>,
    pub group_id: Option<u64>,
    pub title: String,
    pub status: String,
    pub active: bool,
    pub starts_at_ms: Option<i64>,
    pub ends_at_ms: Option<i64>,
    pub reset_at_ms: Option<i64>,
    pub total_micro_usd: Option<i64>,
    pub used_micro_usd: Option<i64>,
    pub periods: Vec<Window>,
}

/// A page can be cloned for rendering, but its prices, methods and original
/// account binding cannot be altered before the second, explicit action.
#[derive(Clone)]
pub struct Page {
    pub(super) account: AccountId,
    pub(super) active: Weak<()>,
    pub(super) catalog: Arc<Catalog>,
}

pub struct Catalog {
    pub plans: Vec<Plan>,
    pub subscriptions: Vec<Subscription>,
    pub preference: Option<Preference>,
    pub balance_micro_usd: Option<i64>,
}

impl Deref for Page {
    type Target = Catalog;
    fn deref(&self) -> &Catalog {
        &self.catalog
    }
}

impl Page {
    pub fn account(&self) -> AccountId {
        self.account
    }

    pub fn renewal(&self, id: u64) -> Option<&Subscription> {
        if self.account.realm() != Realm::Xingmang {
            return None;
        }
        self.subscriptions
            .iter()
            .find(|sub| sub.active && sub.plan_id == Some(id))
    }

    pub fn show_preference(&self) -> bool {
        self.account.realm() == Realm::Xingmang
            && self.preference.is_some_and(|p| {
                p != Preference::SubscriptionFirst || !self.subscriptions.is_empty()
            })
    }

    fn balance_difference(&self, id: u64) -> Option<(i64, i64)> {
        let plan = self.plans.iter().find(|plan| plan.id == id)?;
        if self.account.realm() != Realm::Xingmang
            || !plan.allow_balance_pay
            || plan.currency != "USD"
        {
            return None;
        }
        let balance = self.balance_micro_usd?;
        Some((balance, balance.checked_sub(plan.price_micros)?))
    }

    pub fn balance_line(&self, id: u64) -> Option<String> {
        let (balance, left) = self.balance_difference(id)?;
        if left < 0 {
            Some(format!(
                "余额 {}，尚差 {}",
                dollars(balance),
                dollars(left.checked_neg()?)
            ))
        } else {
            Some(format!(
                "余额 {}，扣除后剩余 {}",
                dollars(balance),
                dollars(left)
            ))
        }
    }

    /// Only prefill the top-up form. No payment or purchase is submitted.
    pub fn shortfall(&self, id: u64, minimum: u64) -> Option<u64> {
        let (_, left) = self.balance_difference(id)?;
        (left < 0).then(|| {
            left.unsigned_abs()
                .div_ceil(MICRO_USD_PER_DOLLAR as u64)
                .max(minimum)
        })
    }
}
