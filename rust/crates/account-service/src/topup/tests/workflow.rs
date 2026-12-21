use super::*;
use crate::{
    sample::Offline,
    transport::{Body, Exchange, Response, Route},
};
use serde_json::{Value, json};
use std::sync::{
    Barrier,
    atomic::{AtomicUsize, Ordering},
};

type Reply = Result<Response, Failure>;
struct Script<F>(F);
impl<F: Fn(Route, Call<'_>) -> Reply + Send + Sync> Exchange for Script<F> {
    fn send(&self, route: Route, call: Call<'_>) -> Reply {
        (self.0)(route, call)
    }
}

fn scripted(realm: Realm, f: impl Fn(Route, Call<'_>) -> Reply + Send + Sync + 'static) -> Session {
    let mut session = login(realm);
    session.owner.wire = Arc::new(Script(f));
    session
}

fn ok(json: Value) -> Reply {
    Ok(Response {
        status: 200,
        body: Body::new(json.to_string().into_bytes()),
    })
}

#[test]
fn profiles_and_methods_are_not_interchangeable_across_two_live_logins() {
    let mut session = login(Xingmang);
    let other = login(Xingmang);
    let service = session.topup().unwrap();
    let second = other.topup().unwrap();
    let info = service.info().unwrap();
    let shown = service.quote(&info, "alipay", 50).unwrap();
    assert!(matches!(
        second.choose(&info, "alipay", 50),
        Err(Problem::Service(Failure::Stale))
    ));
    let fresh = second.info().unwrap();
    let choice = second.choose(&fresh, "alipay", 50).unwrap();
    assert!(
        second
            .review(choice, Some(&shown))
            .unwrap()
            .reason()
            .is_some()
    );
    let choice = service.choose(&info, "wxpay", 50).unwrap();
    let review = service.review(choice, Some(&shown)).unwrap();
    assert!(review.reason().is_some());
    assert_eq!(
        service.order(review, false).err(),
        Some(Problem::Confirmation)
    );
    let choice = service.choose(&info, "alipay", 50).unwrap();
    let review = service.review(choice, Some(&shown)).unwrap();
    session.renew_sample_watch().unwrap();
    assert!(matches!(
        service.order(review, true),
        Err(Problem::Service(Failure::Stale))
    ));
    assert!(matches!(
        session.topup().unwrap().redeem(&info, "SAMPLE-BALANCE"),
        Err(Problem::Service(Failure::Stale))
    ));
    assert!(session.sign_out());
    assert!(other.sign_out());
}

#[test]
fn method_off_is_case_insensitive_and_becomes_effective_even_after_review() {
    for realm in [Xingmang, Legacy] {
        let session = login(realm);
        let service = session.topup().unwrap();
        let original = service.info().unwrap();
        let choice = service.choose(&original, "alipay", 50).unwrap();
        let review = service.review(choice, None).unwrap();
        let permit = session.installation().unwrap();
        let channels = subscription_methods(&permit, false).unwrap();
        assert_eq!(channels.len(), if realm == Legacy { 2 } else { 5 });
        service
            .set_hidden_methods(&[" AliPAY ".into(), "STRIPE".into()])
            .unwrap();
        let filtered = service.info().unwrap();
        assert_eq!(filtered.methods().len(), 1);
        assert_eq!(filtered.methods()[0].id, "wxpay");
        assert!(
            subscription_methods(&permit, true)
                .unwrap()
                .iter()
                .all(|channel| !matches!(channel.id(), "alipay" | "stripe"))
        );
        assert_eq!(method_shown(&permit, "alipay"), Err(Failure::Restricted));
        assert_eq!(service.order(review, true).err(), Some(Problem::Hidden));
        assert!(matches!(
            service.choose(&original, "alipay", 50),
            Err(Problem::Hidden)
        ));
        service.set_hidden_methods(&[]).unwrap();
        assert_eq!(method_shown(&permit, "alipay"), Ok(()));
        assert_eq!(service.info().unwrap().methods().len(), 2);
        assert!(session.sign_out());
    }
}

#[test]
fn repeated_foreground_and_tier_reads_are_coalesced_and_checkout_always_reads_again() {
    let polls = Arc::new(AtomicUsize::new(0));
    let quotes = Arc::new(AtomicUsize::new(0));
    let n = polls.clone();
    let q = quotes.clone();
    let session = scripted(Xingmang, move |route, call| {
        match &call {
            Call::Topup(_, op) => match op.action {
                Action::Info => {
                    n.fetch_add(1, Ordering::SeqCst);
                }
                Action::Quote(_) => {
                    q.fetch_add(1, Ordering::SeqCst);
                }
                _ => panic!("no mutation"),
            },
            Call::Logout(_) => {}
            _ => panic!("no plans or other dashboard request"),
        }
        Offline.send(route, call)
    });
    let service = session.topup().unwrap();
    assert_eq!(polls.load(Ordering::SeqCst), 0);
    let info = service.info().unwrap();
    let alternate = session.topup().unwrap();
    let other_info = alternate.info().unwrap();
    let first = service.quote(&info, "alipay", 50).unwrap();
    alternate.quote(&other_info, "wxpay", 50).unwrap();
    assert_eq!(polls.load(Ordering::SeqCst), 1);
    assert_eq!(quotes.load(Ordering::SeqCst), 1);
    let choice = service.choose(&info, "alipay", 50).unwrap();
    let review = service.review(choice, Some(&first)).unwrap();
    assert_eq!(review.reason(), None);
    assert_eq!(polls.load(Ordering::SeqCst), 2);
    assert_eq!(quotes.load(Ordering::SeqCst), 2);
    service
        .state()
        .cache()
        .unwrap()
        .settings
        .as_mut()
        .unwrap()
        .1 = Instant::now() - RELOAD;
    let from_focus = service.info().unwrap();
    assert_eq!(polls.load(Ordering::SeqCst), 3);
    service.quote(&from_focus, "alipay", 50).unwrap();
    assert_eq!(quotes.load(Ordering::SeqCst), 3);
    let from_button = service.refresh().unwrap();
    service.quote(&from_button, "alipay", 50).unwrap();
    assert_eq!(quotes.load(Ordering::SeqCst), 4);
    service.cancel();
    assert!(matches!(
        service.order(review, true),
        Err(Problem::Service(Failure::Stale))
    ));
    assert!(session.sign_out());
}

#[test]
fn changed_price_without_changed_tiers_rejects_an_inflight_preview_and_old_review() {
    let arrived = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let a = arrived.clone();
    let b = release.clone();
    let count = AtomicUsize::new(0);
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Topup(_, op) = &call {
            match op.action {
                Action::Quote(_) => {
                    if count.fetch_add(1, Ordering::SeqCst) == 0 {
                        a.wait();
                        b.wait();
                        return ok(json!({"success":true,"data":"10.00"}));
                    }
                    return ok(json!({"success":true,"data":"11.00"}));
                }
                Action::Order { .. } => panic!("expired review must not dispatch"),
                _ => {}
            }
        }
        Offline.send(route, call)
    });
    let service = session.topup().unwrap();
    let info = service.info().unwrap();
    let worker = service.clone();
    let pending = std::thread::spawn(move || worker.quote(&info, "alipay", 10));
    arrived.wait();
    let refreshed = service.refresh().unwrap();
    release.wait();
    assert!(matches!(
        pending.join().unwrap(),
        Err(Problem::Service(Failure::Stale))
    ));
    let shown = service.quote(&refreshed, "alipay", 10).unwrap();
    assert_eq!(shown.payable_cny(), 11.0);
    let choice = service.choose(&refreshed, "alipay", 10).unwrap();
    let review = service.review(choice, Some(&shown)).unwrap();
    assert_eq!(review.reason(), None);
    service.refresh().unwrap();
    assert_eq!(
        service.order(review, true).err(),
        Some(Problem::Service(Failure::Stale))
    );
    assert!(session.sign_out());
}

#[test]
fn fresh_payable_discount_method_and_minimum_each_change_the_review() {
    for case in ["payable", "gift", "minimum", "closed", "unreadable"] {
        let info_calls = AtomicUsize::new(0);
        let quote_calls = AtomicUsize::new(0);
        let session = scripted(Xingmang, move |route, call| {
            if let Call::Topup(_, op) = &call {
                match op.action {
                    Action::Info if info_calls.fetch_add(1, Ordering::SeqCst) > 0 => {
                        if case == "unreadable" {
                            return Err(Failure::Timeout);
                        }
                        return ok(json!({"success":true,"data":{
                            "enable_online_topup":case!="closed",
                            "min_topup":if case=="minimum"{100}else{1},
                            "discount":if case=="gift" {json!({})} else {json!({"50":0.9})},
                            "pay_methods":[{"name":"支付宝","type":"alipay"}]
                        }}));
                    }
                    Action::Quote(_)
                        if quote_calls.fetch_add(1, Ordering::SeqCst) > 0 && case == "payable" =>
                    {
                        return ok(json!({"message":"SUCCESS","data":"46.00"}));
                    }
                    Action::Order { .. } | Action::Redeem(_) => panic!("no order without approval"),
                    _ => {}
                }
            }
            Offline.send(route, call)
        });
        let service = session.topup().unwrap();
        let info = service.info().unwrap();
        let shown = service.quote(&info, "alipay", 50).unwrap();
        let choice = service.choose(&info, "alipay", 50).unwrap();
        let result = service.review(choice, Some(&shown));
        match case {
            "minimum" => assert!(matches!(result, Err(Problem::Amount(100)))),
            "closed" => assert!(matches!(result, Err(Problem::Method))),
            _ => {
                let review = result.unwrap();
                assert!(review.reason().is_some());
                if case == "payable" {
                    assert_eq!(review.quote().payable_cny(), 46.0);
                } else {
                    assert!(review.quote().offer().gift.is_none());
                    assert!(review.info().offer(50).gift.is_none());
                    assert!(review.info().incentive(10).is_none());
                }
                assert_eq!(
                    service.order(review, false).err(),
                    Some(Problem::Confirmation)
                );
            }
        }
        assert!(session.sign_out());
    }
}

#[test]
fn bad_or_credential_echoing_checkout_data_cannot_escape_as_tickets() {
    for realm in [Xingmang, Legacy] {
        let session = scripted(realm, move |route, call| {
            if let Call::Topup(auth, op) = &call
                && matches!(op.action, Action::Order { .. })
            {
                return ok(match realm {
                    Xingmang => {
                        json!({"message":"success","url":"https://pay.example.invalid/submit",
                        "data":{"out_trade_no":"USR_DEMO_01","private":auth.token.as_str()}})
                    }
                    Legacy => json!({"code":0,"data":{"out_trade_no":"T_TEST_01",
                        "pay_url":format!("https://pay.example.invalid/pay?v={}",auth.token.as_str())}}),
                });
            }
            Offline.send(route, call)
        });
        let service = session.topup().unwrap();
        let info = service.info().unwrap();
        let choice = service.choose(&info, "alipay", 50).unwrap();
        let review = service.review(choice, None).unwrap();
        assert_eq!(
            service.order(review, true).err(),
            Some(Problem::UnknownOrder)
        );
        assert!(session.sign_out());
    }
}

#[test]
fn either_gateway_is_single_flight_while_an_order_is_being_created() {
    let arrived = Arc::new(Barrier::new(2));
    let unlock = Arc::new(Barrier::new(2));
    let a = arrived.clone();
    let b = unlock.clone();
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Topup(_, op) = &call
            && matches!(op.action, Action::Order { .. })
        {
            a.wait();
            b.wait();
        }
        Offline.send(route, call)
    });
    let service = session.topup().unwrap();
    let second = session.topup().unwrap();
    let info = service.info().unwrap();
    let review = service
        .review(service.choose(&info, "alipay", 50).unwrap(), None)
        .unwrap();
    let pending = std::thread::spawn(move || service.order(review, true));
    arrived.wait();
    let duplicate = second.choose(&info, "alipay", 50);
    let redemption = second.redeem(&info, "SAMPLE-BALANCE");
    unlock.wait();
    assert!(matches!(duplicate, Err(Problem::Service(Failure::Busy))));
    assert_eq!(redemption, Err(Problem::Service(Failure::Busy)));
    assert!(pending.join().unwrap().is_ok());
    assert!(session.sign_out());
}

#[test]
fn a_changed_legacy_rate_or_fee_requires_a_new_confirmation_and_never_stacks_the_gift() {
    for (next_multiplier, fee, expected_paid) in [(1.0, 2, 51.0), (1.5, 3, 51.5)] {
        let calls = AtomicUsize::new(0);
        let session = scripted(Legacy, move |route, call| {
            if let Call::Topup(_, op) = &call {
                match op.action {
                    Action::Info if calls.fetch_add(1, Ordering::SeqCst) > 0 => {
                        return ok(json!({"code":0,"data":{
                            "payment_enabled":true,"methods":{"alipay":{"single_min":1}},
                            "balance_recharge_multiplier":next_multiplier,"recharge_fee_rate":fee
                        }}));
                    }
                    Action::Order { .. } => panic!("approval required"),
                    _ => {}
                }
            }
            Offline.send(route, call)
        });
        let service = session.topup().unwrap();
        let info = service.info().unwrap();
        let shown = service.quote(&info, "alipay", 50).unwrap();
        assert_eq!(shown.offer().credited_usd, 75.0);
        let choice = service.choose(&info, "alipay", 50).unwrap();
        let review = service.review(choice, Some(&shown)).unwrap();
        assert!(review.reason().is_some());
        assert_eq!(review.quote().offer().credited_usd, 50.0 * next_multiplier);
        assert_eq!(review.quote().offer().gift.is_some(), next_multiplier > 1.0);
        assert_eq!(review.quote().payable_cny(), expected_paid);
        assert_eq!(
            service.order(review, false).err(),
            Some(Problem::Confirmation)
        );
        assert!(session.sign_out());
    }
}

#[test]
fn preview_failures_are_not_replaced_by_the_tier_or_cached_as_zero() {
    let calls = AtomicUsize::new(0);
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Topup(_, op) = &call
            && matches!(op.action, Action::Quote(_))
            && calls.fetch_add(1, Ordering::SeqCst) == 0
        {
            return Err(Failure::Timeout);
        }
        Offline.send(route, call)
    });
    let service = session.topup().unwrap();
    let info = service.info().unwrap();
    assert!(matches!(
        service.quote(&info, "alipay", 50),
        Err(Problem::Service(Failure::Timeout))
    ));
    let review = service
        .review(service.choose(&info, "alipay", 50).unwrap(), None)
        .unwrap();
    assert!(review.reason().is_some());
    assert_eq!(review.quote().payable_cny(), 45.0);
    service.cancel();
    assert_eq!(
        service.order(review, true).err(),
        Some(Problem::Service(Failure::Stale))
    );
    assert!(session.sign_out());
}

#[test]
fn late_quote_must_not_order_after_amount_changes() {
    let arrived = Arc::new(Barrier::new(2));
    let unlock = Arc::new(Barrier::new(2));
    let a = arrived.clone();
    let b = unlock.clone();
    let session = scripted(Xingmang, move |route, call| {
        if let Call::Topup(_, op) = &call {
            match op.action {
                Action::Quote(50) => {
                    a.wait();
                    b.wait();
                }
                Action::Order { .. } => panic!("superseded order"),
                _ => {}
            }
        }
        Offline.send(route, call)
    });
    let service = session.topup().unwrap();
    let info = service.info().unwrap();
    let old = service.choose(&info, "alipay", 50).unwrap();
    let handle = service.clone();
    let pending = std::thread::spawn(move || handle.review(old, None));
    arrived.wait();
    let new = service.choose(&info, "wxpay", 100).unwrap();
    unlock.wait();
    assert!(matches!(
        pending.join().unwrap(),
        Err(Problem::Service(Failure::Stale))
    ));
    let fresh = service.review(new, None).unwrap();
    assert_eq!(fresh.quote().payable_cny(), 80.0);
    assert_eq!(fresh.quote().offer().amount, 100);
    assert!(session.sign_out());
}

#[test]
fn lost_order_or_redemption_reply_is_not_retried_or_reported_as_success() {
    for realm in [Xingmang, Legacy] {
        let sent = Arc::new(AtomicUsize::new(0));
        let writes = sent.clone();
        let session = scripted(realm, move |route, call| {
            if let Call::Topup(_, op) = &call
                && matches!(op.action, Action::Order { .. } | Action::Redeem(_))
            {
                writes.fetch_add(1, Ordering::SeqCst);
                return Err(Failure::Timeout);
            }
            Offline.send(route, call)
        });
        let service = session.topup().unwrap();
        let info = service.info().unwrap();
        let choice = service.choose(&info, "alipay", 50).unwrap();
        let review = service.review(choice, None).unwrap();
        assert_eq!(
            service.order(review, true).err(),
            Some(Problem::UnknownOrder)
        );
        assert_eq!(
            service.redeem(&info, "SAMPLE-BALANCE"),
            Err(Problem::UnknownRedemption)
        );
        assert_eq!(sent.load(Ordering::SeqCst), 2);
        assert!(session.sign_out());
    }
}
