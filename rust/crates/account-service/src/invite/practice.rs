//! The sample wallet and invite page read one per-login counter. It stores
//! tenths of a microdollar so the historical balance never rounds on transfer.
use super::{Bearer, Failure, Operation, Realm, State, Transfer};
use crate::{Balance, Session, sample::ALTERNATE_ID};
use serde_json::json;
use std::sync::atomic::Ordering;

const PER_QUOTA: u64 = 20;
const PRIMARY_QUOTA: u64 = 4_375_000;
const LEGACY_BALANCE: u64 = 31_256_789;

impl State {
    pub(crate) fn credited_micro_usd(&self) -> i64 {
        // The existing billing overview is expressed in whole microdollars.
        // Round only this projection; never feed it back into the transfer.
        ((self.credited.load(Ordering::Acquire) + 5) / 10) as i64
    }
}

impl Session {
    /// Called only after replacing the profile with the unadjusted example.
    pub(crate) fn apply_invite_example(&mut self) {
        let wire = &self.owner.wire;
        if wire.online() || !wire.chat_example() || !wire.practice_keys() {
            return;
        }
        let credit = self
            .provisioning
            .topup()
            .invite
            .credited
            .load(Ordering::Acquire);
        match &mut self.profile.balance {
            Balance::Xingmang { remaining, .. } => {
                *remaining = remaining.and_then(|n| n.checked_add((credit / PER_QUOTA) as i64));
            }
            Balance::Legacy { amount } => *amount += credit as f64 / 10_000_000.0,
        }
    }
}

pub(crate) fn sample(auth: &Bearer, op: Operation<'_>) -> Result<String, Failure> {
    let realm = auth.account.realm();
    op.path(realm, auth.account)?;
    let id = auth.account.user_id();
    if !matches!(id, 71 | ALTERNATE_ID) || !op.service.practice() {
        return Err(Failure::Restricted);
    }
    let ledger = &op.service.state().credited;
    let credited = ledger.load(Ordering::Acquire);
    if let Some(transfer) = op.transfer {
        let total = match transfer {
            Transfer::Quota(n) => credited
                .checked_add(n * PER_QUOTA)
                .filter(|total| *total <= PRIMARY_QUOTA * PER_QUOTA),
            Transfer::Legacy => (credited == 0).then_some(LEGACY_BALANCE),
        };
        if id == ALTERNATE_ID {
            return Err(Failure::Restricted);
        }
        ledger
            .compare_exchange(
                credited,
                total.ok_or(Failure::Restricted)?,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .map_err(|_| Failure::Stale)?;
        return Ok(match realm {
            Realm::Xingmang => r#"{"success":true}"#,
            Realm::Legacy => r#"{"code":0,"data":null}"#,
        }
        .into());
    }
    let data = match (realm, id) {
        (_, ALTERNATE_ID) => json!({
            "id":id, "aff_code":null, "aff_count":0, "aff_quota":0, "aff_history_quota":0
        }),
        (Realm::Xingmang, _) => json!({
            "id":id, "aff_code":"XM+71", "aff_count":4,
            "aff_quota":PRIMARY_QUOTA - credited / PER_QUOTA,
            "aff_history_quota":6_250_000
        }),
        (Realm::Legacy, _) => json!({
            "user_id":id, "aff_code":"OLD+71", "aff_count":2,
            "aff_quota":if credited == 0 { 3.1256789 } else { 0.0 },
            "aff_history_quota":5.1256789,
            "effective_rebate_rate_percent":7.5,
            "invitees":[
                {"user_id":81, "email":"orion@example.test", "username":"云帆",
                 "created_at":"2026-07-10T03:15:00Z","total_rebate":3.1256789},
                {"user_id":82, "username":"海岛", "created_at":"2026-09-18T07:00:00Z",
                 "total_rebate":2}
            ]
        }),
    };
    Ok(match realm {
        Realm::Xingmang => json!({"success":true,"data":data}),
        Realm::Legacy => json!({"code":0,"data":data}),
    }
    .to_string())
}
