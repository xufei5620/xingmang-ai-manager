//! Login-local sample history. A checkout adds a pending row only. Reading,
//! closing, refreshing or verifying it never simulates settlement.
use super::{AccountId, Failure, Installation, Operation, Realm};
use crate::{Bearer, checkout};
use serde_json::{Value, json};
use std::sync::{Mutex, MutexGuard};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[derive(Default)]
pub(crate) struct State(Mutex<History>);

#[derive(Default)]
struct History {
    owner: Option<AccountId>,
    next: u64,
    pending: Vec<Value>,
}

impl State {
    fn history(&self, account: AccountId) -> Result<MutexGuard<'_, History>, Failure> {
        let mut history = self.0.lock().map_err(|_| Failure::Offline)?;
        if *history.owner.get_or_insert(account) != account {
            return Err(Failure::Stale);
        }
        Ok(history)
    }
}

fn iso(seconds: i64) -> Option<String> {
    OffsetDateTime::from_unix_timestamp(seconds)
        .ok()?
        .format(&Rfc3339)
        .ok()
}

fn fields(site: Realm) -> &'static str {
    if site == Realm::Legacy {
        "out_trade_no"
    } else {
        "trade_no"
    }
}

fn record(
    permit: &Installation,
    trade_no: &str,
    amount: f64,
    payable: f64,
    method: &str,
    plan: Option<(u64, &str)>,
) {
    let site = permit.account().realm();
    if !permit.current()
        || permit.owner.wire.online()
        || !permit.owner.wire.practice_keys()
        || !checkout::valid_trade_no(trade_no)
        || (site == Realm::Legacy && !checkout::valid_legacy_trade_no(trade_no))
        || !payable.is_finite()
        || payable < 0.0
    {
        return;
    }
    let Ok(mut history) = permit.provisioning.orders().history(permit.account()) else {
        return;
    };
    if history
        .pending
        .iter()
        .any(|row| row[fields(site)] == trade_no)
    {
        return;
    }
    history.next += 1;
    let mut row = json!({
        "id": 10_000 + history.next, "user_id": permit.account().user_id(),
        "order_type": if plan.is_some() { "subscription" } else { "balance" },
        "amount":amount, "plan_id":plan.map(|p|p.0), "currency":plan.map_or("CNY", |p|p.1)
    });
    let created = (crate::now() / 1000) as i64;
    row[fields(site)] = json!(trade_no);
    if site == Realm::Legacy {
        row["created_at"] = json!(iso(created));
        row["status"] = json!("PENDING");
        row["payment_type"] = json!(method);
        row["pay_amount"] = json!(payable);
    } else {
        row["create_time"] = json!(created);
        row["status"] = json!("pending");
        row["payment_method"] = json!(method);
        row["money"] = json!(payable);
    }
    history.pending.insert(0, row);
    history.pending.truncate(100);
}

pub(crate) fn sample_topup(
    permit: &Installation,
    trade_no: &str,
    amount: u64,
    payable_cny: f64,
    method: &str,
) {
    record(permit, trade_no, amount as f64, payable_cny, method, None);
}

pub(crate) fn sample_subscription(
    permit: &Installation,
    trade_no: &str,
    plan_id: u64,
    method: &str,
    price_micros: i64,
    currency: &str,
) {
    let price = price_micros as f64 / 1_000_000.0;
    let amount = if permit.account().realm() == Realm::Legacy {
        price
    } else {
        0.0
    };
    record(
        permit,
        trade_no,
        amount,
        price,
        method,
        Some((plan_id, currency)),
    );
}

fn entry(account: AccountId, n: u64) -> Value {
    let site = account.realm();
    let uid = account.user_id();
    let alternate = uid == crate::sample::ALTERNATE_ID;
    let tag = if alternate { "ALT" } else { "DEMO" };
    let subscription = n == 2;
    let (xm, legacy) = match n {
        1 => ("pending", "PENDING"),
        4 => ("expired", "EXPIRED"),
        5 => ("failed", "CANCELLED"),
        6 => ("unknown", "REFUNDED"),
        _ => ("success", "COMPLETED"),
    };
    let created = 1_787_000_000 - n as i64 * 3600;
    let completed = (xm == "success").then_some(created + 90);
    let id = 100 * uid + n;
    let method = if n == 7 {
        "stripe"
    } else if subscription {
        "wxpay"
    } else {
        "alipay"
    };
    let money = if n == 1 {
        0.0
    } else if subscription {
        29.9
    } else {
        70.0
    };
    match site {
        Realm::Xingmang => {
            let prefix = if subscription { "SUBUSR" } else { "USR" };
            json!({
                "id":id, "user_id":uid, "trade_no":format!("{prefix}-{tag}-{n:03}"),
                "status":xm, "amount": if subscription { 0 } else { 10 }, "money":money,
                "payment_method":method, "payment_provider":if n == 7 { "stripe" } else { "epay" },
                "create_time":created, "complete_time":completed
            })
        }
        Realm::Legacy => {
            let prefix = if alternate { "sub2_alt" } else { "sub2_trade" };
            json!({
                "id":id,"user_id":uid,"out_trade_no":format!("{prefix}-{n:03}"),
                "order_type": if subscription { "subscription" } else { "balance" },
                "status":legacy,"amount":if subscription { 29.9 } else { 70.0 },"pay_amount":money,
                "payment_type":method, "created_at":iso(created),"completed_at":completed.and_then(iso)
            })
        }
    }
}

pub(crate) fn sample(auth: &Bearer, op: Operation<'_>) -> Result<String, Failure> {
    let account = auth.account;
    let site = account.realm();
    op.path(site, account)?;
    let (Operation::List { practice, .. } | Operation::Verify { practice, .. }) = &op;
    let pending = practice
        .ok_or(Failure::Stale)?
        .history(account)?
        .pending
        .clone();
    let rows = pending
        .into_iter()
        .chain((1..=25).map(|n| entry(account, n)));
    let key = fields(site);
    let data = match op {
        Operation::List {
            keyword,
            page,
            page_size,
            ..
        } => {
            let matches: Vec<_> = rows
                .filter(|row| {
                    row[key]
                        .as_str()
                        .is_some_and(|trade| trade.contains(keyword))
                })
                .collect();
            let total = matches.len();
            let items = matches
                .into_iter()
                .skip(((page - 1) * page_size) as usize)
                .take(page_size as usize)
                .collect::<Vec<_>>();
            json!({"page":page,"page_size":page_size,"total":total,"items":items})
        }
        Operation::Verify { trade_no, .. } => rows
            .into_iter()
            .find(|row| row[key] == trade_no)
            .ok_or(Failure::Unknown)?,
    };
    Ok(match site {
        Realm::Xingmang => json!({"success":true,"data":data}),
        Realm::Legacy => json!({"code":0,"data":data}),
    }
    .to_string())
}
