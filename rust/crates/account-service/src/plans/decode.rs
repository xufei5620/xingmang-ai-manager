//! Preserve decimal literals and keep the two account envelopes disjoint.
//! The server may include messages, account data or keys. Only display fields
//! and validated checkout metadata survive this decoder.
use super::{Failure, Method, Plan, Preference, Realm, Subscription, Window, preference_key};
use crate::{
    Bearer,
    provision::decode::{label, micros, payload, present},
    subscriptions::{Decimal, Round},
    topup::Channel,
};
use serde::{
    Deserialize, Deserializer,
    de::{self, MapAccess, Visitor},
};
use serde_json::value::RawValue;
use std::{
    collections::{HashMap, HashSet},
    fmt,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use xingmang_billing_core::projection::{
    self, Period, QuotaPeriod, SubscriptionQuota, subscription_reset_at,
};

type Result<T> = std::result::Result<T, Failure>;

#[derive(Default)]
struct Row<'a>(HashMap<String, &'a RawValue>);

impl<'de> Deserialize<'de> for Row<'de> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Fields;
        impl<'de> Visitor<'de> for Fields {
            type Value = Row<'de>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("subscription fields")
            }
            fn visit_map<M: MapAccess<'de>>(
                self,
                mut map: M,
            ) -> std::result::Result<Row<'de>, M::Error> {
                let mut row = Row::default();
                while let Some((key, val)) = map.next_entry::<String, &RawValue>()? {
                    if row.0.len() >= 128 || row.0.insert(key, val).is_some() {
                        return Err(de::Error::custom("ambiguous subscription fields"));
                    }
                }
                Ok(row)
            }
        }
        deserializer.deserialize_map(Fields)
    }
}

fn read<'a, T: Deserialize<'a>>(raw: &'a RawValue) -> Result<T> {
    serde_json::from_str(raw.get()).map_err(|_| Failure::Network)
}

impl<'a> Row<'a> {
    fn field(&self, key: &str) -> Option<&'a RawValue> {
        self.0.get(key).copied()
    }

    fn check(&self, auth: &Bearer) -> Result<()> {
        if self.field("user_id").is_some()
            && self.id("user_id", auth.account.realm()) != Some(auth.account.user_id())
        {
            return Err(Failure::Stale);
        }
        Ok(())
    }

    fn number(&self, key: &str, strings: bool) -> Option<Decimal> {
        Decimal::parse(self.field(key)?, strings)
    }

    fn count(&self, key: &str, strings: bool) -> Option<u64> {
        let value = self.number(key, strings)?.scaled(0, 1, Round::Exact)?;
        (0..1i64 << 53).contains(&value).then_some(value as u64)
    }

    fn id(&self, key: &str, realm: Realm) -> Option<u64> {
        self.count(key, realm == Realm::Xingmang).filter(|n| *n > 0)
    }

    fn text(&self, key: &str) -> Option<String> {
        read(self.field(key)?).ok()
    }

    fn display(&self, auth: &Bearer, key: &str, max: usize) -> Option<String> {
        let name = self.text(key)?;
        let value = name.trim();
        (label(value, max) && !value.contains(auth.token.as_str())).then(|| value.to_owned())
    }

    fn seconds(&self, key: &str) -> Option<i64> {
        let value = self.number(key, true)?.scaled(3, 1, Round::Down)?;
        (1..=253_402_300_799_999).contains(&value).then_some(value)
    }

    fn timestamp(&self, key: &str) -> Option<i64> {
        let value = self.text(key)?;
        if value.len() > 64 {
            return None;
        }
        let dt = OffsetDateTime::parse(&value, &Rfc3339).ok()?;
        dt.unix_timestamp_nanos()
            .div_euclid(1_000_000)
            .try_into()
            .ok()
    }

    fn preference(&self) -> Option<Preference> {
        match self.text("billing_preference")?.as_str() {
            "subscription_first" => Some(Preference::SubscriptionFirst),
            "wallet_first" => Some(Preference::WalletFirst),
            "subscription_only" => Some(Preference::SubscriptionOnly),
            "wallet_only" => Some(Preference::WalletOnly),
            _ => None,
        }
    }
}

fn plan(auth: &Bearer, row: &Row<'_>, channels: &[Channel], unit: Option<u64>) -> Option<Plan> {
    let realm = auth.account.realm();
    let xm = realm == Realm::Xingmang;
    let id = row.id("id", realm)?;
    let title = if xm {
        row.display(auth, "title", 128)?
    } else {
        row.display(auth, "name", 256)?
    };
    let subtitle = row
        .display(auth, if xm { "subtitle" } else { "description" }, 255)
        .unwrap_or_default();
    let price = row
        .number(if xm { "price_amount" } else { "price" }, xm)?
        .scaled(6, 1, Round::Exact)?;
    let currency = match row.field("currency") {
        None => "USD".to_owned(),
        Some(raw) => {
            let value = read::<String>(raw).ok()?.trim().to_ascii_uppercase();
            if value.is_empty() {
                "USD".to_owned()
            } else if value.len() <= 8
                && value.bytes().all(|b| b.is_ascii_alphabetic())
                && !value.eq_ignore_ascii_case(&auth.token)
            {
                value
            } else {
                return None;
            }
        }
    };
    let duration = if xm {
        match row.text("duration_unit")?.as_str() {
            "year" => "year",
            "month" => "month",
            "day" => "day",
            "hour" => "hour",
            "custom" => "custom",
            _ => return None,
        }
    } else {
        let value = row
            .text("validity_unit")
            .unwrap_or_default()
            .to_ascii_lowercase();
        if value.starts_with("year") {
            "year"
        } else if value.starts_with("month") {
            "month"
        } else if value.starts_with("hour") {
            "hour"
        } else {
            "day"
        }
    };
    let count_key = if !xm {
        "validity_days"
    } else if duration == "custom" {
        "custom_seconds"
    } else {
        "duration_value"
    };
    let count = row.count(count_key, xm).unwrap_or_default();
    let reset = if xm {
        match row.text("quota_reset_period").as_deref() {
            None | Some("never") => "never",
            Some("daily") => "daily",
            Some("weekly") => "weekly",
            Some("monthly") => "monthly",
            Some("custom") => "custom",
            _ => return None,
        }
    } else {
        "never"
    };
    let reset_seconds = if reset == "custom" {
        row.count("quota_reset_custom_seconds", true)?
    } else {
        0
    };
    let quota = if xm {
        match row.field("total_amount") {
            None => Some(0),
            Some(raw) if raw.get() == "null" => None,
            Some(_) => Some(row.count("total_amount", true)?),
        }
    } else {
        None
    };
    let total_micro_usd = quota.and_then(|q| {
        let n = u128::from(q) * 1_000_000 / u128::from(unit.filter(|n| *n > 0)?);
        i64::try_from(n).ok().filter(|value| *value > 0 || q == 0)
    });
    let allow_balance_pay = xm
        && row
            .field("allow_balance_pay")
            .is_none_or(|v| v.get() == "true");
    let products = [
        "stripe_price_id",
        "creem_product_id",
        "waffo_pancake_product_id",
    ]
    .map(|field| {
        if xm {
            row.display(auth, field, 128)
        } else {
            None
        }
    });
    let methods = channels
        .iter()
        .filter_map(|channel| match channel {
            Channel::Epay(id) => Some(Method::Epay(id.clone())),
            Channel::Stripe if products[0].is_some() => Some(Method::Stripe),
            Channel::Creem if products[1].is_some() => Some(Method::Creem),
            Channel::WaffoPancake if products[2].is_some() => Some(Method::WaffoPancake),
            _ => None,
        })
        .filter(|method| method.valid(realm))
        .collect();
    Some(Plan {
        id,
        title,
        subtitle,
        currency,
        price_micros: price,
        duration,
        count,
        quota,
        reset,
        reset_seconds,
        total_micro_usd,
        allow_balance_pay,
        products,
        methods,
        group: row.display(auth, if xm { "upgrade_group" } else { "group_name" }, 256),
    })
}

pub(super) fn plans(
    auth: &Bearer,
    raw: &str,
    channels: &[Channel],
    unit: Option<u64>,
) -> Result<Vec<Plan>> {
    let data = payload(auth.account, raw.as_bytes())?;
    let mut plans = Vec::new();
    let mut ids = HashSet::new();
    for item in read::<Vec<&RawValue>>(data)?.into_iter().take(100) {
        let Ok(wrapper) = read::<Row>(item) else {
            continue;
        };
        wrapper.check(auth)?;
        let row = match auth.account.realm() {
            Realm::Xingmang => {
                let Some(row) = wrapper.field("plan").and_then(|v| read::<Row>(v).ok()) else {
                    continue;
                };
                row.check(auth)?;
                row
            }
            Realm::Legacy => wrapper,
        };
        if let Some(id) = row.id("id", auth.account.realm())
            && !ids.insert(id)
        {
            return Err(Failure::Network);
        }
        if let Some(plan) = plan(auth, &row, channels, unit) {
            plans.push(plan);
        }
    }
    Ok(plans)
}

fn historical_usage(raw: Option<&RawValue>, used: bool) -> Option<(i64, bool)> {
    let (value, unlimited) = micros(raw?, used).ok()?;
    Some((i64::try_from(value).ok()?, unlimited))
}

fn periods(row: &Row<'_>, group: &Row<'_>, sub: &Subscription, now: i64) -> Vec<Window> {
    [
        (Period::Daily, "daily", "每日"),
        (Period::Weekly, "weekly", "每周"),
        (Period::Monthly, "monthly", "每月"),
    ]
    .map(|(period, prefix, label)| {
        let raw = group.field(&format!("{prefix}_limit_usd"));
        let limit = historical_usage(raw, false);
        let unlimited =
            raw.is_some_and(|v| v.get() == "null") || limit.is_some_and(|(_, zero)| zero);
        let total_micro_usd = limit.filter(|(_, zero)| !zero).map(|(v, _)| v);
        let used_micro_usd =
            historical_usage(row.field(&format!("{prefix}_usage_usd")), true).map(|(v, _)| v);
        let quota = [QuotaPeriod {
            period,
            limit_micro_usd: total_micro_usd,
            used_micro_usd,
            window_started_at_ms: row.timestamp(&format!("{prefix}_window_start")),
        }];
        let projection = projection::Subscription {
            active: sub.active,
            group_name: None,
            plan_name: None,
            started_at_ms: sub.starts_at_ms,
            ends_at_ms: sub.ends_at_ms,
            quota: SubscriptionQuota::Historical(&quota),
        };
        Window {
            label,
            unlimited,
            total_micro_usd,
            used_micro_usd,
            reset_at_ms: subscription_reset_at(&projection, now),
        }
    })
    .into()
}

fn subscription(
    auth: &Bearer,
    row: &Row<'_>,
    plans: &[Plan],
    unit: Option<u64>,
    now: i64,
) -> Result<Option<Subscription>> {
    let realm = auth.account.realm();
    let xm = realm == Realm::Xingmang;
    let Some(id) = row.id("id", realm) else {
        return Ok(None);
    };
    let Some(key) = row.id(if xm { "plan_id" } else { "group_id" }, realm) else {
        return Ok(None);
    };
    if xm && row.text("source").as_deref() == Some("sub2api") {
        return Ok(None);
    }
    let group = if xm {
        Row::default()
    } else {
        row.field("group")
            .and_then(|v| read(v).ok())
            .unwrap_or_default()
    };
    group.check(auth)?;
    if !xm && group.field("id").is_some() && group.id("id", realm) != Some(key) {
        return Err(Failure::Network);
    }
    let title = if xm {
        plans
            .iter()
            .find(|p| p.id == key)
            .map(|p| p.title.clone())
            .unwrap_or_else(|| format!("订阅 {key}"))
    } else {
        group
            .display(auth, "name", 256)
            .unwrap_or_else(|| format!("订阅分组 {key}"))
    };
    let status = row.display(auth, "status", 32).unwrap_or_default();
    let starts_at_ms = if xm {
        row.seconds("start_time")
    } else {
        row.timestamp("starts_at")
    };
    let ends_at_ms = if xm {
        row.seconds("end_time")
    } else {
        row.timestamp("expires_at")
    };
    let active = status == "active"
        && starts_at_ms.is_none_or(|v| v <= now)
        && ends_at_ms.is_some_and(|v| v > now);
    let mut sub = Subscription {
        id,
        plan_id: xm.then_some(key),
        group_id: (!xm).then_some(key),
        title,
        status,
        active,
        starts_at_ms,
        ends_at_ms,
        reset_at_ms: None,
        total_micro_usd: None,
        used_micro_usd: None,
        periods: Vec::new(),
    };
    if xm {
        if let Some(unit) = unit.filter(|v| *v > 0) {
            sub.total_micro_usd = row
                .number("amount_total", true)
                .and_then(|v| v.scaled(6, unit, Round::Down));
            sub.used_micro_usd = match row.field("amount_used") {
                None => Some(0),
                Some(raw) if raw.get() == "null" => Some(0),
                Some(_) => row
                    .number("amount_used", true)
                    .and_then(|v| v.scaled(6, unit, Round::Up)),
            };
        }
        sub.reset_at_ms = row
            .seconds("next_reset_time")
            .filter(|at| active && *at > now && ends_at_ms.is_some_and(|end| *at < end));
    } else {
        sub.periods = periods(row, &group, &sub, now);
    }
    Ok(Some(sub))
}

pub(super) fn subscriptions(
    auth: &Bearer,
    raw: &str,
    plans: &[Plan],
    unit: Option<u64>,
    now: i64,
) -> Result<(Option<Preference>, Vec<Subscription>)> {
    let data = payload(auth.account, raw.as_bytes())?;
    let (preference, rows) = match auth.account.realm() {
        Realm::Xingmang => {
            let info = read::<Row>(data)?;
            info.check(auth)?;
            let rows = info
                .field("all_subscriptions")
                .filter(|v| v.get() != "null")
                .or_else(|| info.field("subscriptions"));
            let rows = match rows {
                Some(raw) if raw.get() != "null" => read::<Vec<&RawValue>>(raw)?,
                _ => Vec::new(),
            };
            (Some(info.preference().unwrap_or_default()), rows)
        }
        Realm::Legacy => (None, read(data)?),
    };
    let mut ids = HashSet::new();
    let mut subs = Vec::new();
    for raw in rows.into_iter().take(200) {
        let Ok(wrapper) = read::<Row>(raw) else {
            continue;
        };
        wrapper.check(auth)?;
        let row = match auth.account.realm() {
            Realm::Xingmang => {
                let Some(row) = wrapper
                    .field("subscription")
                    .and_then(|v| read::<Row>(v).ok())
                else {
                    continue;
                };
                row.check(auth)?;
                row
            }
            Realm::Legacy => wrapper,
        };
        if let Some(sub) = subscription(auth, &row, plans, unit, now)? {
            if !ids.insert(sub.id) {
                return Err(Failure::Network);
            }
            subs.push(sub);
        }
    }
    Ok((preference, subs))
}

/// An absent plan ID is normal on both backends. An explicit, different
/// plan ID must never be paired with the reviewed title or a payment window.
pub(super) fn check_order(auth: &Bearer, raw: &str, id: u64) -> Result<()> {
    let envelope: Row<'_> = serde_json::from_str(raw).map_err(|_| Failure::Network)?;
    let check = |row: &Row<'_>| {
        row.check(auth)?;
        if row.field("plan_id").is_some() && row.id("plan_id", auth.account.realm()) != Some(id) {
            return Err(Failure::Network);
        }
        if row
            .field("purchased")
            .is_some_and(|field| field.get() != "true")
        {
            return Err(Failure::Network);
        }
        Ok(())
    };
    check(&envelope)?;
    if let Some(data) = envelope.field("data").filter(|v| v.get().starts_with('{')) {
        check(&read::<Row>(data)?)?;
    }
    Ok(())
}

pub(super) fn receipt(auth: &Bearer, raw: &str, preference: Option<Preference>) -> Result<()> {
    #[derive(Deserialize)]
    struct Receipt<'a> {
        success: bool,
        code: Option<i64>,
        #[serde(default, deserialize_with = "present")]
        user_id: Option<u64>,
        #[serde(borrow)]
        data: Option<&'a RawValue>,
    }
    let answer: Receipt<'_> = serde_json::from_str(raw).map_err(|_| Failure::Network)?;
    if auth.account.realm() != Realm::Xingmang
        || answer.code.is_some()
        || !raw.trim_start().starts_with('{')
    {
        return Err(Failure::Network);
    }
    if answer.user_id.is_some_and(|v| v != auth.account.user_id()) {
        return Err(Failure::Stale);
    }
    if !answer.success {
        return Err(Failure::Restricted);
    }
    let fields = match answer.data {
        Some(v) if v.get().starts_with('{') => read::<Row>(v)?,
        _ => Row::default(),
    };
    fields.check(auth)?;
    if let Some(pref) = preference
        && fields.text("billing_preference").as_deref() != Some(preference_key(pref))
    {
        return Err(Failure::Network);
    }
    Ok(())
}
