//! Whitelist display fields. Signed URLs, provider responses, nested account
//! data and server messages must never leave the authenticated read.
use super::{AccountId, Failure, Kind, Order, Orders, Realm, Status, checkout};
use crate::provision::decode::{label, payload, present, timestamp};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};
use std::collections::HashSet;

const MAX_ID: u64 = (1 << 53) - 1;

fn number(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n| *n <= MAX_ID)
}

fn amount(value: &Value) -> f64 {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|n| (0.0..=MAX_ID as f64).contains(n))
        .unwrap_or_default()
}

fn seconds(value: &Value) -> Option<i64> {
    number(value)
        .or_else(|| timestamp(value.as_str()?).ok())
        .filter(|n| (1..=253_402_300_799).contains(n))
        .map(|n| n as i64)
}

fn channel(value: &Value, token: &str) -> String {
    let value = value.as_str().unwrap_or_default().trim();
    if label(value, 64)
        && !value.contains(token)
        && value
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | ' ' | '.'))
    {
        value.to_owned()
    } else {
        String::new()
    }
}

fn status(realm: Realm, value: &str) -> Status {
    match realm {
        Realm::Xingmang => match value {
            "pending" => Status::Pending,
            "success" => Status::Success,
            "failed" => Status::Failed,
            "expired" => Status::Expired,
            _ => Status::Unknown,
        },
        Realm::Legacy => match value.to_ascii_uppercase().as_str() {
            "PENDING" | "PAID" | "RECHARGING" => Status::Pending,
            "COMPLETED" => Status::Success,
            "FAILED" | "CANCELLED" => Status::Failed,
            "EXPIRED" => Status::Expired,
            _ => Status::Unknown,
        },
    }
}

pub(super) fn verified(body: &[u8], account: AccountId, expected: &str) -> Result<Status, Failure> {
    // A provider may accept payment before the account service credits it.
    // Only the site's own completed reconciliation can end the monitor.
    #[derive(Deserialize)]
    struct Verified {
        id: u64,
        user_id: u64,
        out_trade_no: String,
        status: String,
    }
    let raw = payload(account, body)?;
    if account.realm() != Realm::Legacy || !raw.get().starts_with('{') {
        return Err(Failure::Network);
    }
    let receipt: Verified = serde_json::from_str(raw.get()).map_err(|_| Failure::Network)?;
    if receipt.user_id != account.user_id() {
        return Err(Failure::Stale);
    }
    if !(1..=MAX_ID).contains(&receipt.id)
        || receipt.out_trade_no != expected
        || !(1..=64).contains(&receipt.status.encode_utf16().count())
    {
        return Err(Failure::Network);
    }
    Ok(status(Realm::Legacy, &receipt.status))
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Row {
    id: Value,
    #[serde(default, deserialize_with = "present")]
    user_id: Option<u64>,
    trade_no: Value,
    out_trade_no: Value,
    order_type: Value,
    status: Value,
    amount: Value,
    money: Value,
    currency: Value,
    pay_amount: Value,
    payment_method: Value,
    payment_provider: Value,
    payment_type: Value,
    create_time: Value,
    complete_time: Value,
    created_at: Value,
    completed_at: Value,
}

fn record(raw: &RawValue, owner: &Orders, token: &str) -> Result<Option<Order>, Failure> {
    if !raw.get().starts_with('{') {
        return Ok(None);
    }
    let row: Row = serde_json::from_str(raw.get()).map_err(|_| Failure::Network)?;
    let account = owner.account();
    if row.user_id.is_some_and(|id| id != account.user_id()) {
        return Err(Failure::Stale);
    }
    let legacy = account.realm() == Realm::Legacy;
    let Some(id) = number(&row.id).filter(|id| *id != 0) else {
        return Ok(None);
    };
    let trade_no = if legacy {
        &row.out_trade_no
    } else {
        &row.trade_no
    };
    let Some(trade_no) = trade_no.as_str() else {
        return Ok(None);
    };
    if !checkout::valid_trade_no(trade_no) || !label(trade_no, 255) || trade_no.contains(token) {
        return Ok(None);
    }
    let subscription = if legacy {
        row.order_type
            .as_str()
            .is_some_and(|kind| kind.eq_ignore_ascii_case("subscription"))
    } else {
        super::display::subscription_number(trade_no)
    };
    let (method, provider, paid, created, completed) = if legacy {
        let paid = if row.pay_amount.is_null() {
            &row.amount
        } else {
            &row.pay_amount
        };
        (
            &row.payment_type,
            &row.payment_type,
            paid,
            &row.created_at,
            &row.completed_at,
        )
    } else {
        (
            &row.payment_method,
            &row.payment_provider,
            &row.money,
            &row.create_time,
            &row.complete_time,
        )
    };
    Ok(Some(Order {
        owner: account,
        active: owner.active.clone(),
        id,
        trade_no: trade_no.to_owned(),
        kind: if subscription {
            Kind::Subscription
        } else {
            Kind::Topup
        },
        status: status(account.realm(), row.status.as_str().unwrap_or_default()),
        amount: amount(&row.amount),
        money: amount(paid),
        currency: row
            .currency
            .as_str()
            .map(str::trim)
            .filter(|code| code.len() == 3 && code.bytes().all(|b| b.is_ascii_alphabetic()))
            .map(str::to_ascii_uppercase),
        payment_method: channel(method, token),
        payment_provider: channel(provider, token),
        created_at: seconds(created),
        completed_at: seconds(completed),
    }))
}

pub(super) fn page(
    body: &[u8],
    token: &str,
    owner: &Orders,
    page: u64,
    page_size: u64,
) -> Result<(u64, Vec<Order>), Failure> {
    #[derive(Deserialize)]
    struct Data<'a> {
        #[serde(default, deserialize_with = "present")]
        user_id: Option<u64>,
        #[serde(default, deserialize_with = "present")]
        page: Option<Value>,
        #[serde(default, deserialize_with = "present")]
        page_size: Option<Value>,
        #[serde(default, deserialize_with = "present")]
        total: Option<Value>,
        #[serde(borrow)]
        items: Vec<&'a RawValue>,
    }
    let raw = payload(owner.account(), body)?;
    if !raw.get().starts_with('{') {
        return Err(Failure::Network);
    }
    let data: Data<'_> = serde_json::from_str(raw.get()).map_err(|_| Failure::Network)?;
    if data
        .user_id
        .is_some_and(|id| id != owner.account().user_id())
        || data
            .page
            .as_ref()
            .is_some_and(|value| number(value) != Some(page))
        || data
            .page_size
            .as_ref()
            .is_some_and(|value| number(value) != Some(page_size))
    {
        return Err(Failure::Stale);
    }
    if data.items.len() as u64 > page_size {
        return Err(Failure::Network);
    }
    let mut ids = HashSet::new();
    let mut trades = HashSet::new();
    let mut orders = Vec::new();
    for item in data.items {
        if let Some(row) = record(item, owner, token)? {
            if !ids.insert(row.id) || !trades.insert(row.trade_no.clone()) {
                return Err(Failure::Network);
            }
            orders.push(row);
        }
    }
    let total = match data.total {
        Some(value) => number(&value).ok_or(Failure::Network)?,
        None => orders.len() as u64,
    };
    Ok((total, orders))
}
