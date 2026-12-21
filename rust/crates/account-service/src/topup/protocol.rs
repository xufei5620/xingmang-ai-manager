//! Closed routes and typed payloads. Redemption values are borrowed for the
//! duration of a single call and serialized into the transport's zeroizing body.
use super::{MAX_SAFE, State};
use crate::{AccountId, Failure, Realm, encode, transport::Body};
use serde::Serialize;
use std::borrow::Cow;

#[derive(Clone, Copy)]
pub(super) enum Action<'a> {
    Info,
    Quote(u64),
    Order {
        amount: u64,
        method: &'a str,
        payable: f64,
    },
    Redeem(&'a str),
}

pub(crate) struct Operation<'a> {
    account: AccountId,
    pub(super) action: Action<'a>,
    body: Option<Body>,
    #[cfg(any(test, feature = "sample"))]
    pub(super) example: std::sync::Arc<super::practice::Demo>,
}

pub(super) fn valid_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|n| n.is_ascii_alphanumeric() || matches!(n, b'_' | b'-' | b'.'))
}

pub(super) fn valid_code(code: &str) -> bool {
    !code.is_empty()
        && code == code.trim()
        && !code.chars().any(char::is_control)
        && code.encode_utf16().take(257).count() <= 256
}

impl<'a> Operation<'a> {
    pub(super) fn new(
        account: AccountId,
        action: Action<'a>,
        _state: &State,
    ) -> Result<Self, Failure> {
        use Action::*;
        use Realm::*;
        #[derive(Serialize)]
        struct Amount {
            amount: u64,
        }
        #[derive(Serialize)]
        struct Pay<'a> {
            amount: u64,
            payment_method: &'a str,
        }
        #[derive(Serialize)]
        struct OrderInput<'a> {
            amount: u64,
            payment_type: &'a str,
            order_type: &'static str,
            is_mobile: bool,
        }
        #[derive(Serialize)]
        struct Key<'a> {
            key: &'a str,
        }
        #[derive(Serialize)]
        struct Code<'a> {
            code: &'a str,
        }
        match action {
            Quote(amount) | Order { amount, .. } if !(1..=MAX_SAFE).contains(&amount) => {
                return Err(Failure::InvalidIdentifier);
            }
            Order {
                method, payable, ..
            } if !valid_id(method) || !(0.01..=MAX_SAFE as f64).contains(&payable) => {
                return Err(Failure::InvalidIdentifier);
            }
            Redeem(code) if !valid_code(code) => return Err(Failure::InvalidIdentifier),
            _ => {}
        }
        let body = match (account.realm(), action) {
            (_, Info) | (Legacy, Quote(_)) => None,
            (Xingmang, Quote(amount)) => Some(encode(&Amount { amount })?),
            (Xingmang, Order { amount, method, .. }) => Some(encode(&Pay {
                amount,
                payment_method: method,
            })?),
            (Legacy, Order { amount, method, .. }) => Some(encode(&OrderInput {
                amount,
                payment_type: method,
                order_type: "balance",
                is_mobile: false,
            })?),
            (Xingmang, Redeem(key)) => Some(encode(&Key { key })?),
            (Legacy, Redeem(code)) => Some(encode(&Code { code })?),
        };
        Ok(Self {
            account,
            action,
            body,
            #[cfg(any(test, feature = "sample"))]
            example: _state.example.clone(),
        })
    }

    pub(crate) fn path(&self, realm: Realm, auth: AccountId) -> Result<Cow<'static, str>, Failure> {
        use Action::*;
        use Realm::*;
        if self.account != auth || auth.realm() != realm {
            return Err(Failure::WrongRealm);
        }
        if self
            .body
            .as_ref()
            .is_some_and(|b| b.is_empty() || b.len() > 4096)
        {
            return Err(Failure::InvalidIdentifier);
        }
        Ok(Cow::Borrowed(match (realm, self.action) {
            (Xingmang, Info) => "/api/user/topup/info",
            (Xingmang, Quote(_)) => "/api/user/amount",
            (Xingmang, Order { .. }) => "/api/user/pay",
            (Xingmang, Redeem(_)) => "/api/user/topup",
            (Legacy, Info | Quote(_)) => "/api/v1/payment/checkout-info",
            (Legacy, Order { .. }) => "/api/v1/payment/orders",
            (Legacy, Redeem(_)) => "/api/v1/redeem",
        }))
    }

    #[cfg(any(feature = "https", test))]
    pub(crate) fn query(&self) -> Vec<(&'static str, String)> {
        Vec::new()
    }

    #[cfg(feature = "https")]
    pub(crate) fn method(&self) -> reqwest::Method {
        if self.body.is_some() {
            reqwest::Method::POST
        } else {
            reqwest::Method::GET
        }
    }

    #[cfg(any(feature = "https", test))]
    pub(crate) fn body(self) -> Option<Body> {
        self.body
    }
}

#[cfg(test)]
pub(crate) fn test_redeem(account: AccountId) -> Operation<'static> {
    Operation::new(account, Action::Redeem("SAMPLE-BALANCE"), &State::default()).unwrap()
}
