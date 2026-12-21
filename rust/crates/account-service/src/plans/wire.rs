use super::{AccountId, Action, Failure, Method, Plans, Realm, preference_key};
use crate::{reports::ReportKind, transport::Body};
use serde_json::json;
use std::borrow::Cow;

/// The body and path are derived from the same closed operation. A historic
/// subscription order must never carry the top-up amount or a wallet route.
pub(crate) struct Operation<'a> {
    pub(super) service: &'a Plans,
    pub(super) action: Action,
    body: Option<Body>,
}

impl<'a> Operation<'a> {
    pub(super) fn new(service: &'a Plans, action: Action) -> Result<Self, Failure> {
        let account = service.account();
        let mut op = Self {
            service,
            action,
            body: None,
        };
        op.path(account.realm(), account)?;
        let payload = match &op.action {
            Action::List | Action::Subscriptions => None,
            Action::Preference(pref) => Some(json!({"billing_preference": preference_key(*pref)})),
            Action::Order(id, Method::Epay(channel)) if account.realm() == Realm::Legacy => Some(
                json!({"plan_id": id, "payment_type": channel, "order_type": "subscription", "is_mobile":false}),
            ),
            Action::Order(id, Method::Epay(channel)) => {
                Some(json!({"plan_id":id, "payment_method":channel}))
            }
            Action::Order(id, _) => Some(json!({"plan_id":id})),
        };
        op.body = payload.as_ref().map(crate::encode).transpose()?;
        Ok(op)
    }

    pub(crate) fn path(&self, realm: Realm, auth: AccountId) -> Result<Cow<'static, str>, Failure> {
        if self.service.account() != auth || auth.realm() != realm {
            return Err(Failure::WrongRealm);
        }
        self.service.permit.authorized()?;
        use Action::*;
        let path = match (realm, &self.action) {
            (_, List) => ReportKind::Plans.path(realm)?,
            (_, Subscriptions) => ReportKind::Subscriptions.path(realm)?,
            (_, Order(id, method))
                if !(1..=(1u64 << 53) - 1).contains(id) || !method.valid(realm) =>
            {
                return Err(Failure::InvalidIdentifier);
            }
            (Realm::Legacy, Order(_, Method::Epay(_))) => "/api/v1/payment/orders",
            (Realm::Legacy, _) => return Err(Failure::WrongRealm),
            (_, Preference(_)) => "/api/subscription/self/preference",
            (_, Order(_, Method::Balance)) => "/api/subscription/balance/pay",
            (_, Order(_, Method::Epay(_))) => "/api/subscription/epay/pay",
            (_, Order(_, Method::Stripe)) => "/api/subscription/stripe/pay",
            (_, Order(_, Method::Creem)) => "/api/subscription/creem/pay",
            (_, Order(_, Method::WaffoPancake)) => "/api/subscription/waffo-pancake/pay",
        };
        Ok(path.into())
    }

    #[cfg(any(test, feature = "https"))]
    pub(crate) fn query(&self) -> Vec<(&'static str, String)> {
        Vec::new()
    }

    #[cfg(feature = "https")]
    pub(crate) fn method(&self) -> reqwest::Method {
        match self.action {
            Action::List | Action::Subscriptions => reqwest::Method::GET,
            Action::Preference(_) => reqwest::Method::PUT,
            Action::Order(..) => reqwest::Method::POST,
        }
    }

    #[cfg(feature = "https")]
    pub(crate) fn body(self) -> Option<Body> {
        self.body
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plans::{Preference, tests::login};

    #[test]
    fn orders_are_routed_by_realm_and_do_not_accept_arbitrary_request_fields() {
        for realm in [Realm::Xingmang, Realm::Legacy] {
            let session = login(realm);
            let service = session.plans().unwrap();
            let account = service.account();
            let op =
                Operation::new(&service, Action::Order(7, Method::Epay("wxpay".into()))).unwrap();
            assert!(op.query().is_empty());
            assert!(op.path(realm, AccountId::new(realm, 72).unwrap()).is_err());
            let path = op.path(realm, account).unwrap();
            let body: serde_json::Value =
                serde_json::from_slice(op.body.as_ref().unwrap()).unwrap();
            if realm == Realm::Legacy {
                assert_eq!(path, "/api/v1/payment/orders");
                assert_eq!(
                    body,
                    json!({"plan_id":7,"payment_type":"wxpay","order_type":"subscription","is_mobile":false})
                );
                assert!(
                    Operation::new(&service, Action::Preference(Preference::WalletFirst)).is_err()
                );
                for method in [
                    Method::Balance,
                    Method::Stripe,
                    Method::Creem,
                    Method::WaffoPancake,
                ] {
                    assert!(Operation::new(&service, Action::Order(7, method)).is_err());
                }
            } else {
                assert_eq!(path, "/api/subscription/epay/pay");
                assert_eq!(body, json!({"plan_id":7,"payment_method":"wxpay"}));
                for (method, expected) in [
                    (Method::Balance, "balance"),
                    (Method::Stripe, "stripe"),
                    (Method::Creem, "creem"),
                    (Method::WaffoPancake, "waffo-pancake"),
                ] {
                    let op = Operation::new(&service, Action::Order(7, method)).unwrap();
                    assert_eq!(
                        op.path(realm, account).unwrap(),
                        format!("/api/subscription/{expected}/pay")
                    );
                    assert_eq!(
                        serde_json::from_slice::<serde_json::Value>(op.body.as_ref().unwrap())
                            .unwrap(),
                        json!({"plan_id":7})
                    );
                }
                let pref =
                    Operation::new(&service, Action::Preference(Preference::WalletOnly)).unwrap();
                assert_eq!(
                    pref.path(realm, account).unwrap(),
                    "/api/subscription/self/preference"
                );
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(pref.body.as_ref().unwrap())
                        .unwrap(),
                    json!({"billing_preference":"wallet_only"})
                );
            }
            for bad in ["", " wxpay", "bad?foo=1", "a/../b"] {
                assert!(
                    Operation::new(&service, Action::Order(1, Method::Epay(bad.into()))).is_err()
                );
            }
            for id in [0, 1u64 << 53, u64::MAX] {
                assert!(
                    Operation::new(&service, Action::Order(id, Method::Epay("alipay".into())))
                        .is_err()
                );
            }
        }
    }
}
