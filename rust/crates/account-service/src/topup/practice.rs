//! In-process preview with synthetic methods, one-use codes and pending
//! orders. No real endpoint, link or key can be supplied by a form.
use super::{Action, Failure, Operation, Realm, catalog::cents};
use crate::{Bearer, sample::ALTERNATE_ID};
use serde_json::json;
use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};

#[derive(Default)]
pub(super) struct Demo {
    redeemed: Mutex<u8>,
    next: AtomicU64,
}

const BALANCE: u8 = 1;
const PLAN: u8 = 2;
const CONCURRENCY: u8 = 4;

impl super::State {
    // Checkout tickets are pending orders, never evidence of a payment.
    pub(crate) fn credited_micro_usd(&self) -> i64 {
        let redeemed: i64 = if self
            .example
            .redeemed
            .lock()
            .is_ok_and(|used| *used & BALANCE != 0)
        {
            5_000_000
        } else {
            0
        };
        redeemed.saturating_add(self.invite.credited_micro_usd())
    }

    pub(crate) fn activated_plan(&self) -> bool {
        self.example
            .redeemed
            .lock()
            .is_ok_and(|used| *used & PLAN != 0)
    }
}

fn legacy_info(id: u64) -> serde_json::Value {
    json!({
        "payment_enabled": true, "global_min":5,
        "methods":{"alipay":{"display_name":"支付宝","single_min":5},
                   "wxpay":{"display_name":"微信支付","single_min":20},
                   "closed":{"available":false}},
        "amount_options":[10,20,50,100,200,500],
        "balance_recharge_multiplier":if id == ALTERNATE_ID { 1.0 } else { 1.5 },
        "recharge_fee_rate":2
    })
}

pub(crate) fn sample(auth: &Bearer, op: Operation<'_>) -> Result<String, Failure> {
    use Action::*;
    use Realm::*;
    let realm = auth.account.realm();
    op.path(realm, auth.account)?;
    let id = auth.account.user_id();
    if !matches!(id, 71 | ALTERNATE_ID) {
        return Err(Failure::WrongRealm);
    }
    let reply = match (realm, op.action) {
        (Xingmang, Info) => json!({"success":true,"user_id":id,"data":{
            "enable_online_topup":true, "enable_redemption":true,
            "enable_stripe_topup":true, "enable_creem_topup":true,
            "enable_waffo_pancake_topup":true,"payment_compliance_confirmed":true,
            "min_topup":5,"amount_options":[10,20,50,100,200,500],
            "discount":{"50":0.9,"100":0.8,"200":0.8,"500":0.75},
            "pay_methods":[
                {"type":"alipay","name":"支付宝","min_topup":5},
                {"type":"wxpay","name":"微信支付","min_topup":"20"},
                {"type":"stripe","name":"Stripe"},
                {"type":"creem","name":"Creem"},
                {"type":"waffo_pancake","name":"Waffo Pancake"}
            ]
        }}),
        (Legacy, Info | Quote(_)) => json!({"code":0,"user_id":id,"data":legacy_info(id)}),
        (Xingmang, Quote(amount)) => {
            let ratio = match amount {
                50 => 0.9,
                100 | 200 => 0.8,
                500 => 0.75,
                _ => 1.0,
            };
            let payable = cents(amount as f64 * ratio);
            json!({"message":"success","data":format!("{payable:.2}")})
        }
        (
            _,
            Order {
                amount,
                method,
                payable,
            },
        ) => {
            if !matches!(method, "alipay" | "wxpay")
                || amount < if method == "wxpay" { 20 } else { 5 }
            {
                return Err(Failure::Restricted);
            }
            let n = op.example.next.fetch_add(1, Ordering::Relaxed) + 1;
            match realm {
                Xingmang => json!({"message":"success","url":"https://pay.example.invalid/submit",
                    "data":{"out_trade_no":format!("USR_SAMPLE_{id}_{n}"),"money":format!("{payable:.2}")}}),
                Legacy if method == "wxpay" => {
                    json!({"code":0,"data":{"out_trade_no":format!("T_SAMPLE_{id}_{n}"),
                    "qr_code":"weixin://wxpay/bizpayurl?pr=sample","pay_amount":payable,"currency":"CNY"}})
                }
                Legacy => json!({"code":0,"data":{"out_trade_no":format!("T_SAMPLE_{id}_{n}"),
                    "pay_url":"https://pay.example.invalid/pay"}}),
            }
        }
        (_, Redeem(code)) => {
            let (bit, kind) = match (realm, code) {
                (_, "SAMPLE-BALANCE") => (BALANCE, "balance"),
                (Legacy, "SAMPLE-PLAN") => (PLAN, "subscription"),
                (Legacy, "SAMPLE-CONCURRENCY") => (CONCURRENCY, "concurrency"),
                _ => (0, ""),
            };
            let mut used = op.example.redeemed.lock().map_err(|_| Failure::Busy)?;
            if bit == 0 || *used & bit != 0 {
                if realm == Xingmang {
                    json!({"success":false})
                } else {
                    json!({"code":1})
                }
            } else {
                *used |= bit;
                if realm == Xingmang {
                    json!({"success":true,"data":2_500_000})
                } else {
                    json!({"code":0,"data":{"type":kind,"value":5}})
                }
            }
        }
    };
    Ok(reply.to_string())
}
