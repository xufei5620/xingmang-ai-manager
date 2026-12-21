//! Both sites publish different wire units and envelopes. Only the fields
//! needed to render an offer, not payment links or provider metadata, survive.
use super::{
    Channel, MAX_SAFE, Method, Problem, Redemption, catalog::Settings, protocol::valid_id,
};
use crate::{
    Bearer, Failure, Realm,
    provision::decode::{label, present},
};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use std::{borrow::Cow, collections::HashSet};

#[derive(Deserialize)]
struct Envelope<'a> {
    success: Option<bool>,
    code: Option<i64>,
    message: Option<String>,
    #[serde(default, deserialize_with = "present")]
    user_id: Option<u64>,
    #[serde(borrow)]
    data: Option<&'a RawValue>,
}

fn data(auth: &Bearer, raw: &str, business: bool) -> Result<Value, Failure> {
    if !raw.trim_start().starts_with('{') {
        return Err(Failure::Network);
    }
    let env: Envelope<'_> = serde_json::from_str(raw).map_err(|_| Failure::Network)?;
    if env.user_id.is_some_and(|id| id != auth.account.user_id()) {
        return Err(Failure::Stale);
    }
    let ok = match auth.account.realm() {
        Realm::Xingmang if env.code.is_none() => {
            env.success == Some(true)
                || (business
                    && env.success.is_none()
                    && env
                        .message
                        .is_some_and(|m| m.eq_ignore_ascii_case("success")))
        }
        Realm::Legacy if env.success.is_none() => env.code == Some(0),
        _ => return Err(Failure::Network),
    };
    if !ok {
        return Err(Failure::Restricted);
    }
    let value: Value = serde_json::from_str(env.data.ok_or(Failure::Network)?.get())
        .map_err(|_| Failure::Network)?;
    if let Some(owner) = value.get("user_id")
        && owner.as_u64() != Some(auth.account.user_id())
    {
        return Err(Failure::Stale);
    }
    Ok(value)
}

fn embedded(value: &Value) -> Cow<'_, Value> {
    match value.as_str() {
        Some(json) => Cow::Owned(serde_json::from_str(json).unwrap_or(Value::Null)),
        None => Cow::Borrowed(value),
    }
}

fn number(value: &Value) -> Option<f64> {
    let n = value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())?;
    n.is_finite().then_some(n)
}

fn integer(value: &Value) -> Option<u64> {
    let n = number(value)?;
    (n.fract() == 0.0 && (0.0..=MAX_SAFE as f64).contains(&n)).then_some(n as u64)
}

fn field_text<'a>(auth: &Bearer, text: &'a str, limit: usize) -> Option<&'a str> {
    let text = text.trim();
    (label(text, limit) && !text.contains(auth.token.as_str())).then_some(text)
}

fn add_method(
    settings: &mut Settings,
    auth: &Bearer,
    id: &str,
    name: &str,
    minimum: u64,
    enabled: &Value,
    seen: &mut HashSet<String>,
) {
    let (Some(id), Some(name)) = (field_text(auth, id, 64), field_text(auth, name, 80)) else {
        return;
    };
    let key = id.to_ascii_lowercase();
    if !valid_id(id) || !seen.insert(key.clone()) {
        return;
    }
    let channel = match key.as_str() {
        "stripe" if enabled["enable_stripe_topup"] == true => Channel::Stripe,
        "creem" if enabled["enable_creem_topup"] == true => Channel::Creem,
        "waffo_pancake" if enabled["enable_waffo_pancake_topup"] == true => Channel::WaffoPancake,
        "stripe" | "creem" | "waffo" | "waffo_pancake" | "waffo-pancake" => return,
        _ if enabled["enable_online_topup"] == true => {
            settings.methods.push(Method {
                id: id.into(),
                name: name.into(),
                minimum,
            });
            Channel::Epay(id.to_owned())
        }
        _ => return,
    };
    settings.channels.push(channel);
}

fn xingmang(auth: &Bearer, value: &Value) -> Settings {
    let mut result = Settings {
        redeem: value["enable_redemption"] == true,
        ..Default::default()
    };
    let minimum = integer(&value["min_topup"]).unwrap_or_default();
    let mut seen = HashSet::new();
    if let Some(array) = embedded(&value["pay_methods"]).as_array() {
        for item in array.iter().take(32) {
            let (Some(id), Some(name)) = (item["type"].as_str(), item["name"].as_str()) else {
                continue;
            };
            let limit = minimum.max(integer(&item["min_topup"]).unwrap_or_default());
            add_method(&mut result, auth, id, name, limit, value, &mut seen);
        }
    }
    if let Some(options) = embedded(&value["amount_options"]).as_array() {
        result.presets = options
            .iter()
            .take(64)
            .filter_map(integer)
            .filter(|n| *n > 0)
            .collect();
    }
    if let Some(discounts) = embedded(&value["discount"]).as_object() {
        for (name, raw) in discounts.iter().take(128) {
            let (Some(amount), Some(ratio)) = (integer(&Value::String(name.clone())), number(raw))
            else {
                continue;
            };
            if amount > 0 && ratio > 0.0 && ratio <= 10.0 {
                result.discounts.insert(amount, ratio);
            }
        }
    }
    result
}

fn legacy(auth: &Bearer, value: &Value) -> Settings {
    // The legacy site defines absent or invalid multipliers as 1 (no gift).
    let multiplier = value["balance_recharge_multiplier"]
        .as_f64()
        .filter(|n| *n > 0.0 && *n <= 100.0)
        .unwrap_or(1.0);
    let mut result = Settings {
        multiplier: Some(multiplier),
        redeem: true,
        fee: fee_rate(value).ok(),
        ..Default::default()
    };
    let global = value
        .get("global_min")
        .filter(|raw| !raw.is_null())
        .unwrap_or(&value["min_amount"]);
    let minimum = integer(global).unwrap_or_default();
    if let Some(methods) = value["methods"].as_object()
        && value
            .get("payment_enabled")
            .is_none_or(|v| v.is_null() || v == true)
    {
        let mut seen = HashSet::new();
        for (id, method) in methods.iter().take(32) {
            if !method.is_object() || method["available"] == false {
                continue;
            }
            let name = method["display_name"].as_str().unwrap_or(id);
            let (Some(id), Some(name)) = (field_text(auth, id, 64), field_text(auth, name, 80))
            else {
                continue;
            };
            if !valid_id(id) || !seen.insert(id.to_ascii_lowercase()) {
                continue;
            }
            let minimum = minimum.max(integer(&method["single_min"]).unwrap_or_default());
            result.methods.push(Method {
                id: id.into(),
                name: name.into(),
                minimum,
            });
            result.channels.push(Channel::Epay(id.to_owned()));
        }
    }
    if let Some(options) = value["amount_options"].as_array() {
        result.presets = options
            .iter()
            .filter(|n| n.is_number())
            .filter_map(integer)
            .filter(|n| *n > 0)
            .take(12)
            .collect();
    }
    if result.presets.is_empty() {
        result.presets = vec![10, 20, 50, 100, 200, 500, 1000, 2000, 5000];
    }
    result
}

pub(super) fn settings(auth: &Bearer, raw: &str) -> Result<Settings, Failure> {
    let value = data(auth, raw, false)?;
    if !value.is_object() {
        return Err(Failure::Network);
    }
    Ok(match auth.account.realm() {
        Realm::Xingmang => xingmang(auth, &value),
        Realm::Legacy => legacy(auth, &value),
    })
}

fn fee_rate(value: &Value) -> Result<f64, Failure> {
    if !value.is_object() {
        return Err(Failure::Network);
    }
    match value.get("recharge_fee_rate") {
        None | Some(Value::Null) => Ok(0.0),
        Some(rate) => rate.as_f64().map(|v| v.max(0.0)).ok_or(Failure::Network),
    }
}

pub(super) fn legacy_payable(amount: u64, fee: f64) -> Result<f64, Failure> {
    let price = (amount as f64 * (1.0 + fee / 100.0) * 100.0).ceil() / 100.0;
    (0.01..=MAX_SAFE as f64)
        .contains(&price)
        .then_some(price)
        .ok_or(Failure::Network)
}

pub(super) fn payable(auth: &Bearer, raw: &str, amount: u64) -> Result<f64, Failure> {
    let value = data(auth, raw, true)?;
    let price = match auth.account.realm() {
        Realm::Xingmang => number(&value).ok_or(Failure::Network)?,
        Realm::Legacy => return legacy_payable(amount, fee_rate(&value)?),
    };
    (0.01..=MAX_SAFE as f64)
        .contains(&price)
        .then_some(price)
        .ok_or(Failure::Network)
}

pub(super) fn redeemed(auth: &Bearer, raw: &str) -> Result<Redemption, Problem> {
    let value = data(auth, raw, false).map_err(|error| match error {
        Failure::Restricted => Problem::InvalidCode,
        Failure::Network => Problem::UnknownRedemption,
        _ => Problem::Service(error),
    })?;
    if auth.account.realm() == Realm::Xingmang {
        return integer(&value)
            .map(|quota| Redemption::Balance(quota as f64))
            .ok_or(Problem::UnknownRedemption);
    }
    let added = value["value"]
        .as_f64()
        .filter(|v| v.is_finite())
        .ok_or(Problem::UnknownRedemption)?;
    match value["type"].as_str() {
        Some("balance") => Ok(Redemption::Balance(added)),
        Some("subscription") => Ok(Redemption::Subscription),
        Some("concurrency") => Ok(Redemption::Concurrency),
        _ => Err(Problem::UnknownRedemption),
    }
}
