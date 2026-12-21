//! In-memory examples only. Synthetic online orders stay pending. The only
//! simulated debit comes from an explicit balance purchase on this login.
use super::*;
use crate::Bearer;
use serde_json::{Value, json};
use std::collections::HashMap;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const DAY: u64 = 86_400;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SampleChange {
    Price,
    Terms,
    Withdraw,
    BalanceOff,
    Restore,
}

pub(super) struct Demo {
    start: u64,
    changes: HashMap<u64, SampleChange>,
    preference: Preference,
    renewals: HashMap<u64, u64>,
    sequence: u64,
    spent: i64,
}

impl Default for Demo {
    fn default() -> Self {
        Self {
            start: now() / 1000,
            changes: HashMap::new(),
            preference: Preference::default(),
            renewals: HashMap::new(),
            sequence: 0,
            spent: 0,
        }
    }
}

/// Read both values under the same login's ledger lock. A report holds no
/// installation permit and cannot mutate, refresh or prolong that login.
pub(crate) struct SampleOverview {
    account: AccountId,
    state: Weak<State>,
    work: Weak<crate::provision::AccountWork>,
}

impl Session {
    pub(crate) fn sample_overview(&self) -> Option<SampleOverview> {
        if self.owner.wire.online()
            || !self.owner.wire.chat_example()
            || !self.owner.wire.practice_keys()
        {
            return None;
        }
        Some(SampleOverview {
            account: self.profile.account,
            state: Arc::downgrade(&self.plans),
            work: Arc::downgrade(&self.provisioning),
        })
    }
}

impl SampleOverview {
    pub(crate) fn read(
        &self,
        account: AccountId,
        base: Option<i64>,
        unit: Option<u64>,
    ) -> std::result::Result<(Option<i64>, crate::subscriptions::Subscriptions), Failure> {
        if self.account != account {
            return Err(Failure::Stale);
        }
        let state = self.state.upgrade().ok_or(Failure::Stale)?;
        let work = self.work.upgrade().ok_or(Failure::Stale)?;
        let demo = state.demo.lock().map_err(|_| Failure::Busy)?;
        let topup = work.topup();
        let wallet = demo.wallet(base, topup);
        let data = demo
            .subscriptions(account, topup.activated_plan())?
            .to_string();
        let catalog = demo.catalogue(account.realm()).to_string();
        drop(demo);
        let subscriptions = crate::subscriptions::subscriptions(
            account.realm(),
            data.as_bytes(),
            Some(catalog.as_bytes()),
            unit,
        )?;
        Ok((wallet, subscriptions))
    }
}

impl Plans {
    pub(super) fn practice_wallet(&self, base: Option<i64>) -> Result<Option<i64>> {
        let demo = self.state.demo.lock().map_err(|_| Failure::Busy)?;
        Ok(demo.wallet(base, self.permit.provisioning.topup()))
    }

    pub fn simulate(&self, id: u64, change: SampleChange) -> Result<()> {
        let _guard = self.lock()?;
        if !self.practice()
            || !matches!(id, 7..=9)
            || (self.account().realm() == Realm::Legacy && id != 7)
        {
            return Err(Problem::Unavailable);
        }
        let mut demo = self.state.demo.lock().map_err(|_| Failure::Busy)?;
        if change == SampleChange::Restore {
            demo.changes.remove(&id);
        } else {
            demo.changes.insert(id, change);
        }
        Ok(())
    }
}

fn stamp(seconds: u64) -> std::result::Result<String, Failure> {
    OffsetDateTime::from_unix_timestamp(seconds as i64)
        .map_err(|_| Failure::Network)?
        .format(&Rfc3339)
        .map_err(|_| Failure::Network)
}

impl Demo {
    fn wallet(&self, base: Option<i64>, topup: &crate::topup::State) -> Option<i64> {
        base?
            .checked_add(topup.credited_micro_usd())?
            .checked_sub(self.spent)
    }

    fn price(&self, realm: Realm, id: u64) -> i64 {
        let base = match (realm, id) {
            (Realm::Legacy, _) => 88_000_000,
            (_, 7) => 2_000_000,
            (_, 8) => 29_900_000,
            _ => 68_000_000,
        };
        base + if self.changes.get(&id) == Some(&SampleChange::Price) {
            500_000
        } else {
            0
        }
    }

    fn catalogue(&self, realm: Realm) -> Value {
        let plans = (7..=9).filter(|&id| (realm == Realm::Xingmang || id==7)
            && self.changes.get(&id) != Some(&SampleChange::Withdraw))
            .map(|id| {
                let changed = self.changes.get(&id);
                let longer = changed == Some(&SampleChange::Terms);
                let price = self.price(realm,id) as f64 / 1_000_000.0;
                if realm == Realm::Legacy {
                    return json!({"id":7,"name":"归航月度方案","group_name":"归航创作组","description":"按日、周、月核算用量",
                        "price":price,"currency":"CNY","validity_unit":"days","validity_days":if longer {60} else {30}});
                }
                let (title,unit,currency,reset) = match id {
                    7 => ("创作月度方案","month","USD","daily"),
                    8 => ("远航年度方案","year","USD","monthly"),
                    _ => ("星图体验方案","day","CNY","never"),
                };
                json!({"plan":{"id":id,"title":title,"duration_unit":unit,"price_amount":price,
                    "currency":currency,"duration_value":if longer {2} else {1},
                    "total_amount":if id==8 {50_000_000} else {10_000_000},
                    "allow_balance_pay":id!=9 && changed!=Some(&SampleChange::BalanceOff),
                    "quota_reset_period":reset, "stripe_price_id":"price_preview",
                    "creem_product_id":"preview_creem","waffo_pancake_product_id":"preview_pancake"}})
            }).collect::<Vec<_>>();
        match realm {
            Realm::Xingmang => json!({"success":true,"data":plans}),
            Realm::Legacy => json!({"code":0,"data":plans}),
        }
    }

    fn subscriptions(
        &self,
        account: AccountId,
        activated: bool,
    ) -> std::result::Result<Value, Failure> {
        let user = account.user_id();
        let started = self.start.saturating_sub(7 * DAY);
        if account.realm() == Realm::Legacy {
            let original = user == 71;
            let data = if original || activated {
                let ends = self.start
                    + if original { 23 * DAY } else { 0 }
                    + if activated { 30 * DAY } else { 0 };
                json!([{"id":42,"user_id":user,"group_id":7,"status":"active",
                "group":{"id":7,"name":"归航创作组","daily_limit_usd":6,"weekly_limit_usd":30,"monthly_limit_usd":null},
                "daily_usage_usd":if original {1.25} else {0.0},"weekly_usage_usd":if original {8.5} else {0.0},
                "monthly_usage_usd":if original {14} else {0},
                "daily_window_start":stamp(if original {self.start.saturating_sub(3600)} else {self.start})?,
                "weekly_window_start":stamp(if original {self.start.saturating_sub(2*DAY)} else {self.start})?,
                "starts_at":stamp(if original {started} else {self.start})?,"expires_at":stamp(ends)?}])
            } else {
                json!([])
            };
            return Ok(json!({"code":0,"data":data}));
        }
        let mut rows = Vec::new();
        for id in [7, 8] {
            let extra = self.renewals.get(&id).copied().unwrap_or_default();
            let original = id == 7 && user == 71;
            if !original && extra == 0 {
                continue;
            }
            let end = self.start + if original { 23 * DAY } else { 0 } + extra;
            rows.push(json!({"subscription":{"id":id+30,"user_id":user,"plan_id":id,"status":"active",
                "start_time":if original {started} else {self.start}, "end_time":end,
                "amount_total":if id==8 {50_000_000} else {10_000_000},
                "amount_used":if original {2_150_000} else {0},"next_reset_time":self.start+12*3600}}));
        }
        Ok(
            json!({"success":true,"data":{"billing_preference":preference_key(self.preference),
            "subscriptions":rows,"all_subscriptions":rows}}),
        )
    }

    fn order(
        &mut self,
        account: AccountId,
        id: u64,
        method: &Method,
    ) -> std::result::Result<Value, Failure> {
        let realm = account.realm();
        if !matches!(id, 7..=9)
            || (realm == Realm::Legacy && id != 7)
            || self.changes.get(&id) == Some(&SampleChange::Withdraw)
        {
            return Err(Failure::Restricted);
        }
        let price = self.price(realm, id);
        if *method == Method::Balance {
            // The single-use review already checked the fresh profile and its
            // redemption delta. Never duplicate profile constants here.
            if realm != Realm::Xingmang
                || id == 9
                || self.changes.get(&id) == Some(&SampleChange::BalanceOff)
            {
                return Err(Failure::Restricted);
            }
            let monthly = if id == 8 { 365 } else { 30 };
            let factor = if self.changes.get(&id) == Some(&SampleChange::Terms) {
                2
            } else {
                1
            };
            *self.renewals.entry(id).or_default() += monthly * factor * DAY;
            self.spent += price;
            return Ok(json!({"success":true,"data":{"purchased":true}}));
        }
        self.sequence += 1;
        let suffix = format!("SAMPLE_{}_{}", account.user_id(), self.sequence);
        let amount = price as f64 / 1_000_000.0;
        if realm == Realm::Legacy {
            return Ok(
                json!({"code":0,"data":{"out_trade_no":format!("sub2_trade-{suffix}"),
                "order_type":"subscription","qr_code":"https://pay.example.invalid/scan",
                "pay_amount":amount,"currency":"CNY"}}),
            );
        }
        Ok(match method {
            Method::Epay(_) => {
                json!({"message":"success","url":"https://pay.example.invalid/submit",
                "data":{"out_trade_no":format!("SUBUSR_{suffix}"),"money":format!("{amount:.2}")}})
            }
            Method::Stripe => {
                json!({"message":"success","data":{"pay_link":"https://pay.example.invalid/link"}})
            }
            Method::Creem | Method::WaffoPancake => {
                let prefix = if *method == Method::Creem {
                    "sub_ref_"
                } else {
                    "WAFFO_PANCAKE_SUB-"
                };
                json!({"message":"success","data":{"order_id":format!("{prefix}{suffix}"),
                    "checkout_url":"https://pay.example.invalid/checkout"}})
            }
            Method::Balance => return Err(Failure::Restricted),
        })
    }
}

pub(crate) fn sample(auth: &Bearer, op: Operation<'_>) -> std::result::Result<String, Failure> {
    op.path(auth.account.realm(), auth.account)?;
    if !op.service.practice() || !matches!(auth.account.user_id(), 71 | 72) {
        return Err(Failure::WrongRealm);
    }
    let mut demo = op.service.state.demo.lock().map_err(|_| Failure::Busy)?;
    let data = match op.action {
        Action::List => demo.catalogue(auth.account.realm()),
        Action::Subscriptions => demo.subscriptions(
            auth.account,
            op.service.permit.provisioning.topup().activated_plan(),
        )?,
        Action::Preference(choice) => {
            demo.preference = choice;
            json!({"success":true,"data":{"billing_preference":preference_key(choice)}})
        }
        Action::Order(id, method) => demo.order(auth.account, id, &method)?,
    };
    Ok(data.to_string())
}
