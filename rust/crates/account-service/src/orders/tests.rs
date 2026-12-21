use super::*;
mod history;
use crate::{
    Client, Login,
    sample::Offline,
    transport::{Body, Exchange, Response, Route},
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use xingmang_account_core::Realm::{Legacy, Xingmang};

fn login(site: Realm) -> Session {
    let name = if site == Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(site)
        .login(name, "preview-test", true)
        .unwrap()
    else {
        panic!("expected a sample session")
    };
    session
}

type Reply = Result<Response, Failure>;

struct Script<F>(F);
impl<F: Fn(Operation<'_>) -> Reply + Sync + Send> Exchange for Script<F> {
    fn send(&self, route: Route, call: Call<'_>) -> Reply {
        match call {
            Call::Orders(_, op) => (self.0)(op),
            Call::Logout(_) => Offline.send(route, call),
            _ => panic!("unexpected account operation"),
        }
    }
}

fn scripted(site: Realm, f: impl Fn(Operation<'_>) -> Reply + Sync + Send + 'static) -> Session {
    let mut session = login(site);
    session.owner.wire = Arc::new(Script(f));
    session
}

fn ok(value: Value) -> Reply {
    Ok(Response {
        status: 200,
        body: Body::new(value.to_string().into_bytes()),
    })
}

#[test]
fn exact_search_matches_the_entire_number_and_never_confirms_a_similar_order() {
    let session = scripted(Xingmang, |op| {
        let Operation::List { keyword, .. } = op else {
            panic!("expected a read")
        };
        assert_eq!(op.query().last(), Some(&("keyword", keyword.to_owned())));
        ok(json!({"success":true,"data":{"items":[
            {"id":1, "trade_no":"XM-123-extra", "status":"success"},
            {"id":2, "trade_no":"XM-123", "status":"pending"},
            {"id":3, "trade_no":"SUBUSR12NOabc1231760000000", "amount":0, "money":29.9, "status":"success"}
        ]}}))
    });
    let reader = session.orders().unwrap();
    assert_eq!(reader.status("XM-123"), Ok(Status::Pending));
    assert_eq!(reader.status("XM-12"), Ok(Status::Unknown));
    assert_eq!(
        reader.status("SUBUSR12NOabc1231760000000"),
        Ok(Status::Success)
    );
    assert_eq!(reader.status("sub_ref_absent"), Ok(Status::Unknown));
}

#[test]
fn legacy_reconciles_only_the_authenticated_order_and_never_falls_back_to_a_list() {
    for (state, expected) in [
        ("PENDING", Status::Pending),
        ("PAID", Status::Pending),
        ("RECHARGING", Status::Pending),
        ("COMPLETED", Status::Success),
        ("CANCELLED", Status::Failed),
        ("FAILED", Status::Failed),
        ("EXPIRED", Status::Expired),
        ("REFUNDED", Status::Unknown),
        ("REFUND_REQUESTED", Status::Unknown),
        ("REFUNDING", Status::Unknown),
        ("PARTIALLY_REFUNDED", Status::Unknown),
        ("SUCCESS", Status::Unknown),
    ] {
        let session = scripted(Legacy, move |op| {
            let Operation::Verify {
                account, trade_no, ..
            } = op
            else {
                panic!("legacy verification must not inspect a list")
            };
            assert_eq!(trade_no, "sub2_trade-31");
            assert_eq!(
                op.path(Legacy, account)?.as_ref(),
                "/api/v1/payment/orders/verify"
            );
            assert!(op.query().is_empty());
            #[cfg(feature = "https")]
            {
                assert_eq!(op.method(), reqwest::Method::POST);
                assert_eq!(
                    serde_json::from_slice::<Value>(&op.body().unwrap()).unwrap(),
                    json!({"out_trade_no":"sub2_trade-31"})
                );
            }
            ok(
                json!({"code":0,"data":{"id":31,"user_id":71,"out_trade_no":trade_no,"status":state}}),
            )
        });
        assert_eq!(
            session.orders().unwrap().status("sub2_trade-31"),
            Ok(expected)
        );
    }
}

#[test]
fn rejects_foreign_incomplete_conflicting_or_wrong_number_receipts() {
    for row in [
        json!({"id":1, "user_id":72, "out_trade_no":"X", "status":"COMPLETED"}),
        json!({"id":1, "out_trade_no":"X", "status":"COMPLETED"}),
        json!({"id":1, "user_id":71, "out_trade_no":"X-extra", "status":"COMPLETED"}),
        json!({"id":1, "user_id":71, "out_trade_no":"X ", "status":"COMPLETED"}),
        json!({"id":0, "user_id":71, "out_trade_no":"X", "status":"COMPLETED"}),
        json!({"id":1, "user_id":71, "out_trade_no":"X", "status":""}),
    ] {
        let session = scripted(Legacy, move |_| ok(json!({"code":0,"data":row})));
        assert!(session.orders().unwrap().status("X").is_err());
    }
    for data in [
        json!({"user_id":72, "items":[{"id":1,"trade_no":"X","status":"success"}]}),
        json!({"items":[{"user_id":72,"id":1,"trade_no":"X","status":"success"}]}),
        json!({"items":[{"user_id":null,"id":1,"trade_no":"X","status":"success"}]}),
        json!({"items":[{"id":1,"trade_no":"X","status":"success"},{"id":2,"trade_no":"X","status":"pending"}]}),
        json!({"items":[{"id":1,"trade_no":"X","status":"success"},{"id":1,"trade_no":"Y","status":"pending"}]}),
    ] {
        let session = scripted(Xingmang, move |_| ok(json!({"success":true,"data":data})));
        assert!(session.orders().unwrap().status("X").is_err());
    }
}

#[test]
fn revocation_during_success_or_error_and_relogin_invalidate_old_readers_and_pages() {
    for site in [Legacy, Xingmang] {
        let mut session = login(site);
        let reader = session.orders().unwrap();
        let page = reader.list("", 1, 20).unwrap();
        assert!(page.current(&session) && page.orders[0].current(&session));
        let next = login(site);
        assert!(!page.current(&next) && !page.orders[0].current(&next));
        assert!(!reader.matches(
            next.profile.account,
            &Arc::downgrade(next.active.as_ref().unwrap())
        ));
        session.renew_sample_watch().unwrap();
        assert!(!page.current(&session) && !page.orders[0].current(&session));
        assert_eq!(reader.status("X"), Err(Failure::Stale));
    }
    for fail in [false, true] {
        let mut session = login(Legacy);
        let holder = std::sync::Mutex::new(session.active.take());
        let active = holder.lock().unwrap().as_ref().unwrap().clone();
        session.active = Some(active);
        session.owner.wire = Arc::new(Script(move |_: Operation<'_>| {
            holder.lock().unwrap().take();
            if fail {
                Err(Failure::Offline)
            } else {
                ok(
                    json!({"code":0,"data":{"id":1,"user_id":71,"out_trade_no":"X","status":"COMPLETED"}}),
                )
            }
        }));
        let reader = session.orders().unwrap();
        session.active = None;
        assert_eq!(reader.status("X"), Err(Failure::Stale));
    }
}

#[test]
fn verification_retries_transient_failures_independently_of_history_errors() {
    let calls = AtomicUsize::new(0);
    let session = scripted(Legacy, move |op| {
        if matches!(op, Operation::List { .. }) {
            return Err(Failure::Offline);
        }
        if calls.fetch_add(1, Ordering::Relaxed) == 0 {
            return Err(Failure::Timeout);
        }
        ok(json!({"code":0,"data":{"id":1,"user_id":71,"out_trade_no":"X","status":"COMPLETED"}}))
    });
    let reader = session.orders().unwrap();
    assert_eq!(reader.list("", 1, 20).err(), Some(Failure::Offline));
    assert_eq!(reader.status("X"), Err(Failure::Timeout));
    assert_eq!(reader.status("X"), Ok(Status::Success));
}
