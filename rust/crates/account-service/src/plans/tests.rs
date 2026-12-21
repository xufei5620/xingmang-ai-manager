use super::*;
use crate::{Client, Login, checkout};

pub(super) fn login(realm: Realm) -> Session {
    let login = if realm == Realm::Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(realm)
        .login(login, "sample-only", true)
        .unwrap()
    else {
        panic!("expected an offline account")
    };
    session
}

#[test]
fn only_the_same_login_and_latest_review_can_write_once() {
    let a = login(Realm::Xingmang);
    let b = login(Realm::Xingmang);
    let service = a.plans().unwrap();
    let other = b.plans().unwrap();
    let page = service.load().unwrap();
    assert!(!other.owns(&page));
    assert!(other.review(&page, 7, true, Method::Balance).is_err());
    let old = service.review(&page, 7, true, Method::Balance).unwrap();
    let current = a
        .plans()
        .unwrap()
        .review(&page, 7, true, Method::Balance)
        .unwrap();
    assert!(service.confirm(old).is_err());
    assert!(other.confirm(current).is_err());
    let review = service.review(&page, 7, true, Method::Balance).unwrap();
    drop(a);
    assert!(!service.current());
    assert!(service.confirm(review).is_err());
    assert_eq!(other.load().unwrap().balance_micro_usd, Some(2_560_000));
}

#[test]
fn balance_purchase_refreshes_the_same_subscription_and_balance_without_replaying() {
    let session = login(Realm::Xingmang);
    let service = session.plans().unwrap();
    let page = service.load().unwrap();
    let previous = page.renewal(7).unwrap();
    assert!(previous.reset_at_ms.is_some());
    assert_eq!(
        page.balance_line(7).as_deref(),
        Some("余额 $2.56，扣除后剩余 $0.56")
    );
    assert_eq!(
        page.balance_line(8).as_deref(),
        Some("余额 $2.56，尚差 $27.34")
    );
    assert_eq!(page.shortfall(8, 1), Some(28));
    assert_eq!(page.shortfall(8, 50), Some(50));
    assert_eq!(page.shortfall(9, 1), None);
    assert!(service.review(&page, 8, true, Method::Balance).is_err());
    assert!(matches!(
        service.review(&page, 8, false, Method::Balance),
        Err(Problem::Insufficient)
    ));
    let review = service.review(&page, 7, true, Method::Balance).unwrap();
    assert!(review.renewing());
    assert_eq!(review.plan().price_text(), "$2");
    let Outcome::Purchased(Some(updated)) = service.confirm(review).unwrap() else {
        panic!("expected refreshed balance and subscription")
    };
    assert_eq!(updated.balance_micro_usd, Some(560_000));
    let renewed = updated.renewal(7).unwrap();
    assert_eq!(renewed.id, previous.id);
    assert!(renewed.ends_at_ms > previous.ends_at_ms);
    assert!(service.review(&page, 7, true, Method::Balance).is_err());
    assert_eq!(service.load().unwrap().balance_micro_usd, Some(560_000));
}

#[test]
fn each_preference_requires_confirmation_and_is_read_back() {
    let session = login(Realm::Xingmang);
    let service = session.plans().unwrap();
    let mut page = service.load().unwrap();
    for next in [
        Preference::WalletFirst,
        Preference::SubscriptionOnly,
        Preference::WalletOnly,
        Preference::SubscriptionFirst,
    ] {
        assert!(service.set_preference(&page, next, false).is_err());
        let refreshed = service.set_preference(&page, next, true).unwrap();
        assert_eq!(refreshed.preference, Some(next));
        assert!(service.set_preference(&page, next, true).is_err());
        page = service.load().unwrap();
        assert_eq!(page.preference, Some(next));
        assert!(page.show_preference());
        assert!(!preference_note(next).is_empty());
    }
}

#[test]
fn changed_prices_terms_or_channels_must_be_shown_again_before_renewal() {
    for change in [
        SampleChange::Price,
        SampleChange::Terms,
        SampleChange::BalanceOff,
        SampleChange::Withdraw,
    ] {
        let session = login(Realm::Xingmang);
        let service = session.plans().unwrap();
        let page = service.load().unwrap();
        let review = service.review(&page, 7, true, Method::Balance).unwrap();
        service.simulate(7, change).unwrap();
        let updated = match (change, service.confirm(review).unwrap()) {
            (SampleChange::Withdraw, Outcome::Gone(page)) => {
                assert!(page.plans.iter().all(|p| p.id != 7));
                page
            }
            (_, Outcome::Changed(fresh)) => {
                assert!(fresh.renewal(7).is_some());
                if change == SampleChange::BalanceOff {
                    assert!(service.review(&fresh, 7, true, Method::Balance).is_err());
                    assert!(fresh.balance_line(7).is_none());
                }
                fresh
            }
            _ => panic!("review should stop before making a payment"),
        };
        assert_eq!(updated.balance_micro_usd, page.balance_micro_usd);
        assert_eq!(
            updated.renewal(7).unwrap().ends_at_ms,
            page.renewal(7).unwrap().ends_at_ms
        );
    }
}

#[test]
fn historical_groups_never_become_plan_ids_or_wallet_purchases() {
    let session = login(Realm::Legacy);
    let service = session.plans().unwrap();
    let page = service.load().unwrap();
    assert!(!page.show_preference());
    assert_eq!(page.subscriptions[0].group_id, Some(7));
    assert_eq!(page.subscriptions[0].plan_id, None);
    assert_eq!(page.subscriptions[0].periods.len(), 3);
    assert!(page.renewal(7).is_none());
    assert!(page.shortfall(7, 1).is_none());
    assert!(service.review(&page, 7, false, Method::Balance).is_err());
    assert!(service.review(&page, 7, false, Method::Stripe).is_err());
    assert!(
        service
            .set_preference(&page, Preference::WalletOnly, true)
            .is_err()
    );
    let method = Method::Epay("alipay".into());
    assert!(service.review(&page, 7, true, method.clone()).is_err());
    let review = service.review(&page, 7, false, method).unwrap();
    let Outcome::Checkout(ticket) = service.confirm(review).unwrap() else {
        panic!("expected a ticket awaiting payment")
    };
    assert_eq!(ticket.account(), service.account());
    assert_eq!(ticket.kind(), checkout::Kind::QrCode);
    assert_eq!(ticket.purpose(), checkout::Purpose::Subscription);
}

#[test]
fn catalogue_formats_precise_currency_terms_and_only_bound_checkout_products() {
    use crate::topup::Channel;
    let session = login(Realm::Xingmang);
    let auth = session.auth.as_deref().unwrap();
    let channels = [
        Channel::Stripe,
        Channel::Creem,
        Channel::WaffoPancake,
        Channel::Epay("alipay".into()),
    ];
    let data = r#"{"success":true,"data":[
        {"plan":{"id":"1","title":" Standard ","price_amount":"9.9","currency":"usd","duration_unit":"day","duration_value":30,
            "quota_reset_period":"daily","total_amount":"1000","stripe_price_id":"price_1"}},
        {"plan":{"id":2,"title":"Weekly","price_amount":68,"currency":"CNY","duration_unit":"custom","custom_seconds":604800,"total_amount":0,"quota_reset_period":"daily"}},
        {"plan":{"id":3,"title":"Hourly","price_amount":5,"currency":"EUR","duration_unit":"custom","custom_seconds":7200,"quota_reset_period":"weekly","total_amount":1000}},
        {"plan":{"id":4,"title":"Tiny","price_amount":1.005,"currency":"","duration_unit":"custom","custom_seconds":90}},
        {"plan":{"id":5,"title":"Invalid","price_amount":1e100,"duration_unit":"day"}},
        {"plan":{"id":6,"title":"Invalid","price_amount":"-2","duration_unit":"day"}},
        {"plan":{"id":7,"title":"Invalid","price_amount":1,"price_amount":2,"duration_unit":"day"}},
        {"plan":{"id":8,"title":"local-example","price_amount":1,"duration_unit":"day"}}
    ]}"#;
    let plans = decode::plans(auth, data, &channels, Some(100)).unwrap();
    assert_eq!(plans.len(), 4);
    assert_eq!(plans[0].price_text(), "$9.90");
    assert_eq!(plans[0].title, "Standard");
    assert_eq!(
        plans[0].term_text(),
        "/ 30 天，含 $10.00 额度，每天重置额度"
    );
    assert_eq!(
        plans[0].methods,
        [Method::Stripe, Method::Epay("alipay".into())]
    );
    assert_eq!(plans[1].term_text(), "/ 7 天");
    assert_eq!(plans[1].price_text(), "¥68");
    assert_eq!(plans[2].term_text(), "/ 2 小时，含 $10.00 额度");
    assert_eq!(plans[2].price_text(), "EUR 5");
    assert_eq!(plans[3].price_text(), "$1.00");
    assert!(plans[3].term_text().is_empty());
    let missing_unit = decode::plans(auth, data, &channels, None).unwrap();
    assert_eq!(missing_unit[0].term_text(), "/ 30 天，每天重置额度");
    let mut changed = plans[0].clone();
    changed.subtitle = "新说明".into();
    changed.products[0] = Some("price_2".into());
    assert!(plans[0].unchanged(&changed, &Method::Balance));
    assert!(!plans[0].unchanged(&changed, &Method::Stripe));
    changed.currency = "CNY".into();
    assert!(!plans[0].unchanged(&changed, &Method::Balance));
}

#[test]
fn active_and_expired_rows_keep_quota_and_exact_reset_boundaries() {
    let session = login(Realm::Xingmang);
    let auth = session.auth.as_deref().unwrap();
    let data = r#"{"success":true,"data":{"billing_preference":"subscription_only",
        "subscriptions":[],"all_subscriptions":[
        {"subscription":{"id":1,"plan_id":8,"status":"active","amount_total":"1000","amount_used":"320",
            "start_time":1,"end_time":"100","next_reset_time":99}},
        {"subscription":{"id":2,"plan_id":9,"status":"active","start_time":1,"end_time":50,"next_reset_time":48}},
        {"subscription":{"id":3,"plan_id":10,"status":"active","start_time":1,"end_time":100,"next_reset_time":100}},
        {"subscription":{"id":4,"plan_id":11,"status":"expired","end_time":101,"next_reset_time":99}}
    ]}}"#;
    let (pref, subs) = decode::subscriptions(auth, data, &[], Some(100), 50_000).unwrap();
    assert_eq!(pref, Some(Preference::SubscriptionOnly));
    assert_eq!(subs[0].total_micro_usd, Some(10_000_000));
    assert_eq!(subs[0].used_micro_usd, Some(3_200_000));
    assert_eq!(subs[0].reset_at_ms, Some(99_000));
    assert!(subs[0].active);
    assert!(!subs[1].active);
    assert!(!subs[3].active);
    assert!(subs[1..].iter().all(|s| s.reset_at_ms.is_none()));
    let page = Page {
        account: auth.account,
        active: Arc::downgrade(session.active.as_ref().unwrap()),
        catalog: Arc::new(Catalog {
            plans: vec![],
            subscriptions: vec![],
            preference: pref,
            balance_micro_usd: None,
        }),
    };
    assert!(page.show_preference());
}

#[test]
fn stale_or_ambiguous_input_cannot_relabel_an_order_or_insert_a_foreign_subscription() {
    let session = login(Realm::Xingmang);
    let auth = session.auth.as_deref().unwrap();
    for raw in [
        r#"{"success":true,"data":{"user_id":72}}"#,
        r#"{"success":true,"data":{"subscriptions":[{"subscription":{"user_id":"72","plan_id":7,"id":2}}]}}"#,
        r#"{"code":0,"data":[]}"#,
        r#"{"success":true,"code":0,"data":{}}"#,
    ] {
        assert!(decode::subscriptions(auth, raw, &[], Some(1), 1).is_err());
    }
    for raw in [
        r#"{"success":true,"data":{"plan_id":8}}"#,
        r#"{"success":true,"data":{"plan_id":7,"plan_id":7}}"#,
        r#"{"success":true,"data":{"purchased":false}}"#,
        r#"{"success":true,"user_id":72}"#,
    ] {
        assert!(decode::check_order(auth, raw, 7).is_err());
    }
    assert!(
        decode::plans(
            auth,
            r#"{"success":true,"data":[{"plan":{"id":7}},{"plan":{"id":"7"}}]}"#,
            &[],
            None
        )
        .is_err()
    );
}

#[test]
fn a_channel_hidden_after_review_pauses_before_the_post_instead_of_switching() {
    let session = login(Realm::Xingmang);
    let service = session.plans().unwrap();
    let page = service.load().unwrap();
    let review = service.review(&page, 8, false, Method::Stripe).unwrap();
    session
        .topup()
        .unwrap()
        .set_hidden_methods(&["StRiPe".to_owned()])
        .unwrap();
    let Outcome::Changed(updated) = service.confirm(review).unwrap() else {
        panic!("must stop before payment")
    };
    assert!(
        updated
            .plans
            .iter()
            .all(|p| !p.methods.contains(&Method::Stripe))
    );
    assert_eq!(page.balance_micro_usd, updated.balance_micro_usd);
}

#[test]
fn payment_tickets_are_not_debits_or_proof_of_activation() {
    let session = login(Realm::Xingmang);
    let service = session.plans().unwrap();
    for method in [
        Method::Stripe,
        Method::Creem,
        Method::WaffoPancake,
        Method::Epay("alipay".into()),
    ] {
        let page = service.load().unwrap();
        let review = service.review(&page, 8, false, method.clone()).unwrap();
        let Outcome::Checkout(ticket) = service.confirm(review).unwrap() else {
            panic!("expected pending checkout")
        };
        assert_eq!(ticket.purpose(), checkout::Purpose::Subscription);
        assert_eq!(ticket.trade_no().is_none(), method == Method::Stripe);
        assert_eq!(
            ticket.kind(),
            if matches!(method, Method::Epay(_)) {
                checkout::Kind::Form
            } else {
                checkout::Kind::Url
            }
        );
        let updated = service.load().unwrap();
        assert!(updated.renewal(8).is_none());
        assert_eq!(updated.balance_micro_usd, page.balance_micro_usd);
    }
}

#[test]
fn losing_the_reply_after_debit_never_retries_or_reuses_the_old_page() {
    use crate::transport::{Exchange, Response, Route};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct LoseReply(AtomicUsize);
    impl Exchange for LoseReply {
        fn chat_example(&self) -> bool {
            true
        }
        fn send(&self, route: Route, call: Call<'_>) -> std::result::Result<Response, Failure> {
            let debit = matches!(&call,Call::Plans(_,op) if matches!(op.action,Action::Order(_,Method::Balance)));
            let response = crate::sample::Offline.send(route, call)?;
            if debit {
                self.0.fetch_add(1, Ordering::Relaxed);
                return Err(Failure::Timeout);
            }
            Ok(response)
        }
    }
    let exchange = Arc::new(LoseReply(AtomicUsize::new(0)));
    let mut client = Client::sample(Realm::Xingmang);
    client.wire = exchange.clone();
    let Login::Verified(session) = client.login("preview", "sample-only", true).unwrap() else {
        panic!("offline login")
    };
    let service = session.plans().unwrap();
    let page = service.load().unwrap();
    let review = service.review(&page, 7, true, Method::Balance).unwrap();
    assert!(matches!(service.confirm(review), Err(Problem::Unconfirmed)));
    assert!(service.review(&page, 7, true, Method::Balance).is_err());
    assert_eq!(service.load().unwrap().balance_micro_usd, Some(560_000));
    assert_eq!(exchange.0.load(Ordering::Relaxed), 1);
}

fn overview(session: &Session) -> crate::reports::Overview {
    let (_handle, reader) = session.reports().unwrap();
    reader
        .overview(xingmang_billing_core::usage::UsageRange::Days7)
        .unwrap()
}

#[test]
fn practice_and_overview_share_one_login_without_replaying_credits_or_charges() {
    let mut session = login(Realm::Xingmang);
    let another = login(Realm::Xingmang);
    let service = session.plans().unwrap();
    let page = service.load().unwrap();
    let original = overview(&session);
    assert_eq!(original.wallet_micro_usd, page.balance_micro_usd);
    let page = service
        .set_preference(&page, Preference::WalletFirst, true)
        .unwrap();
    let summary = overview(&session);
    assert_eq!(summary.preference, Some(Preference::WalletFirst));
    let review = service.review(&page, 7, true, Method::Balance).unwrap();
    let Outcome::Purchased(Some(after)) = service.confirm(review).unwrap() else {
        panic!("balance renewal")
    };
    let summary = overview(&session);
    assert_eq!(summary.wallet_micro_usd, Some(560_000));
    assert_eq!(summary.wallet_micro_usd, after.balance_micro_usd);
    let plan = summary.plan.unwrap();
    assert_ne!(plan.ends_at, original.plan.unwrap().ends_at);
    assert_eq!(
        plan.used_micro_usd,
        after.renewal(7).unwrap().used_micro_usd
    );
    assert_eq!(
        plan.total_micro_usd,
        after.renewal(7).unwrap().total_micro_usd
    );
    let recharge = session.topup().unwrap();
    let info = recharge.info().unwrap();
    recharge.redeem(&info, "SAMPLE-BALANCE").unwrap();
    assert!(recharge.redeem(&info, "SAMPLE-BALANCE").is_err());
    assert_eq!(overview(&session).wallet_micro_usd, Some(5_560_000));
    let next = service.load().unwrap();
    assert_eq!(next.balance_micro_usd, Some(5_560_000));
    let review = service.review(&next, 7, true, Method::Balance).unwrap();
    assert!(matches!(
        service.confirm(review),
        Ok(Outcome::Purchased(Some(_)))
    ));
    session.refresh_profile().unwrap();
    assert_eq!(overview(&session).wallet_micro_usd, Some(3_560_000));
    assert_eq!(overview(&another).wallet_micro_usd, Some(2_560_000));
    assert_eq!(
        overview(&another).preference,
        Some(Preference::SubscriptionFirst)
    );
    let (_handle, before_switch) = session.reports().unwrap();
    session.renew_sample_watch().unwrap();
    assert!(!service.current());
    assert!(matches!(
        before_switch.overview(xingmang_billing_core::usage::UsageRange::Days7),
        Err(Failure::Stale)
    ));
    assert_eq!(overview(&session).wallet_micro_usd, Some(3_560_000));
}

#[test]
fn only_a_redeemed_historical_plan_activates_the_second_account_group() {
    let Login::Verified(session) = Client::sample_alternate(Realm::Legacy)
        .login("preview2@example.test", "sample-only", true)
        .unwrap()
    else {
        panic!("second account")
    };
    let service = session.plans().unwrap();
    let page = service.load().unwrap();
    assert_eq!(page.balance_micro_usd, Some(18_750_000));
    assert!(page.subscriptions.is_empty());
    let review = service
        .review(&page, 7, false, Method::Epay("alipay".into()))
        .unwrap();
    assert!(matches!(service.confirm(review), Ok(Outcome::Checkout(_))));
    assert!(overview(&session).plan.is_none());
    let recharge = session.topup().unwrap();
    let info = recharge.info().unwrap();
    recharge.redeem(&info, "SAMPLE-BALANCE").unwrap();
    recharge.redeem(&info, "SAMPLE-PLAN").unwrap();
    let next = service.load().unwrap();
    let summary = overview(&session);
    assert_eq!(next.balance_micro_usd, Some(23_750_000));
    assert_eq!(summary.wallet_micro_usd, next.balance_micro_usd);
    assert_eq!(next.subscriptions[0].group_id, Some(7));
    assert_eq!(next.subscriptions[0].periods[0].used_micro_usd, Some(0));
    assert_eq!(summary.plan.unwrap().name.as_deref(), Some("归航创作组"));
    assert!(next.renewal(7).is_none());
    assert!(next.shortfall(7, 1).is_none());
    assert!(!next.show_preference());
    assert!(service.review(&next, 7, false, Method::Balance).is_err());
}
