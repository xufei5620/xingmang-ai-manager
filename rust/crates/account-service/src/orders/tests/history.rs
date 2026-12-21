use super::*;

#[test]
fn query_bounds_whitespace_and_site_pagination_are_enforced_before_dispatch() {
    for site in [Legacy, Xingmang] {
        let session = scripted(site, move |op| {
            let Operation::List {
                account, keyword, ..
            } = op
            else {
                panic!("invalid verification must not be sent")
            };
            let (page_key, path, other) = match site {
                Legacy => ("page", "/api/v1/payment/orders/my", Xingmang),
                Xingmang => ("p", "/api/user/topup/self", Legacy),
            };
            assert_eq!(op.path(site, account)?.as_ref(), path);
            assert_eq!(op.path(other, account), Err(Failure::WrongRealm));
            let mut params = vec![(page_key, "2".to_owned()), ("page_size", "25".to_owned())];
            if !keyword.is_empty() {
                assert_eq!(keyword, "trade 7");
                params.push(("keyword", "trade 7".to_owned()));
            }
            assert_eq!(op.query(), params);
            #[cfg(feature = "https")]
            {
                assert_eq!(op.method(), reqwest::Method::GET);
                assert!(op.body().is_none());
            }
            let data = json!({"items":[],"page":"2","page_size":"25","total":"0"});
            ok(if site == Legacy {
                json!({"code":0,"data":data})
            } else {
                json!({"success":true,"data":data})
            })
        });
        let reader = session.orders().unwrap();
        assert_eq!(
            reader.list("\u{3000} trade 7 ", 2, 25).unwrap().keyword,
            "trade 7"
        );
        assert_eq!(reader.list(" \u{3000} ", 2, 25).unwrap().keyword, "");
        for (page, size) in [(0, 25), (1_000_001, 25), (2, 0), (2, 101)] {
            assert_eq!(
                reader.list("", page, size).err(),
                Some(Failure::InvalidIdentifier)
            );
        }
        for keyword in [
            "x".repeat(129),
            "🌟".repeat(65),
            " ".repeat(129),
            "a\nb".to_owned(),
        ] {
            assert_eq!(
                reader.list(&keyword, 2, 25).err(),
                Some(Failure::InvalidIdentifier)
            );
        }
        for trade in ["", " x", "x ", "x?next=ok", "x/y", "x+1", "x.y"] {
            if trade == "x.y" && site == Xingmang {
                continue;
            }
            assert_eq!(reader.status(trade), Err(Failure::InvalidIdentifier));
        }
        let too_long = if site == Xingmang { 129 } else { 65 };
        assert_eq!(
            reader.status(&"x".repeat(too_long)),
            Err(Failure::InvalidIdentifier)
        );
    }
}

#[test]
fn typed_history_preserves_wire_amounts_dates_channels_and_subscription_prefixes() {
    let session = scripted(Xingmang, |_| {
        ok(json!({"success":true,"data":{
            "page":"2","page_size":"20","total":"27",
            "items":[
                {"id":7,"amount":"100","money":"88.5","trade_no":"trade-7","payment_method":"alipay","payment_provider":"epay","create_time":1700000000,"complete_time":1700000100,"status":"success","raw_gateway_response":"secret"},
                {"id":"8","amount":0,"money":10,"trade_no":"sub_ref_abc","payment_method":"stripe","payment_provider":"stripe","status":"success"},
                {"id":9,"amount":0,"trade_no":"WAFFO_PANCAKE_SUB-7-abc","status":"success"},
                {"id":10,"amount":0,"trade_no":"SUBUSR7NOabc","status":"success"},
                {"id":11,"amount":1.25,"trade_no":"WAFFO_PANCAKE-7-abc","status":"failed","payment_method":"wechat-pay"},
                {"id":12,"amount":1,"trade_no":"ref_abc","status":"expired"},
                {"id":13,"trade_no":"USR7NOabc","status":"COMPLETED","payment_method":"local-example","payment_provider":"sk-forbidden"},
                {"id":14,"trade_no":"local-example","status":"success"},
                {"id":15,"trade_no":"sk-private","status":"success"},
                {"id":0,"trade_no":"bad","status":"success"}
            ]
        }}))
    });
    let page = session.orders().unwrap().list("", 2, 20).unwrap();
    assert_eq!((page.total, page.orders.len()), (27, 7));
    let first = &page.orders[0];
    assert_eq!((first.id, first.amount, first.money), (7, 100.0, 88.5));
    assert_eq!(
        (first.created_at, first.completed_at),
        (Some(1_700_000_000), Some(1_700_000_100))
    );
    assert_eq!(first.title(), "充值 $100");
    assert_eq!(first.method_label(), "支付宝");
    assert_eq!(first.paid_text().as_deref(), Some("¥88.50"));
    assert_eq!(first.status_label(), "已到账");
    assert_eq!(first.tail(None), "");
    for row in &page.orders[1..4] {
        assert_eq!(row.kind, Kind::Subscription);
        assert_eq!(row.title(), "开通订阅");
    }
    assert_eq!(page.orders[1].paid_text().as_deref(), Some("10.00"));
    assert_eq!(page.orders[1].method_label(), "Stripe");
    assert_eq!(page.orders[4].title(), "充值 $1.25");
    assert_eq!(page.orders[4].method_label(), "微信支付");
    assert_eq!(page.orders[4].tail(None), "，支付未完成，未扣款");
    assert_eq!(page.orders[5].tail(None), "，支付失败，未扣款");
    assert_eq!(page.orders[6].status, Status::Unknown);
    assert_eq!(page.orders[6].status_label(), "待确认");
    assert!(page.orders[6].payment_method.is_empty() && page.orders[6].payment_provider.is_empty());
}

#[test]
fn legacy_rows_do_not_infer_a_subscription_from_a_primary_prefix_or_apply_today_s_multiplier() {
    let session = scripted(Legacy, |_| {
        ok(json!({"code":0,"data":{"items":[
            {"id":3, "amount":10, "pay_amount":70, "out_trade_no":"SUBUSR-3", "payment_type":"alipay","status":"COMPLETED", "created_at":"2026-09-08T00:00:00Z","completed_at":"2026-09-08T08:00:15+08:00"},
            {"id":4, "amount":30, "order_type":"subscription", "out_trade_no":"sub2_trade-4","status":"PAID"}
        ]}}))
    });
    let page = session.orders().unwrap().list("", 1, 20).unwrap();
    assert_eq!(page.orders[0].title(), "充值 ¥10");
    assert_eq!(page.orders[0].paid_text().as_deref(), Some("¥70.00"));
    assert_eq!(
        page.orders[0].completed_at.unwrap() - page.orders[0].created_at.unwrap(),
        15
    );
    assert_eq!(page.orders[1].title(), "开通订阅");
    assert_eq!(page.orders[1].status, Status::Pending);
}

#[test]
fn sample_pages_exact_details_and_empty_states_are_isolated_between_logins() {
    for site in [Legacy, Xingmang] {
        let session = login(site);
        let reader = session.orders().unwrap();
        let page = reader.list("", 1, 20).unwrap();
        assert_eq!(
            (page.page, page.page_size, page.total, page.orders.len()),
            (1, 20, 25, 20)
        );
        let pending = &page.orders[0];
        assert_eq!(pending.tail(Some(&pending.trade_no)), "，支付窗口已打开");
        assert_eq!(pending.tail(Some("other")), "，未付款不会产生扣费");
        assert!(pending.paid_text().is_none());
        assert_eq!(reader.status(&pending.trade_no), Ok(Status::Pending));
        assert_eq!(page.orders[1].kind, Kind::Subscription);
        assert_eq!(page.orders[2].status, Status::Success);
        assert_eq!(reader.status(&page.orders[1].trade_no), Ok(Status::Success));
        assert_eq!(reader.list("", 2, 20).unwrap().orders.len(), 5);
        let exact = reader.detail(&pending.trade_no).unwrap().unwrap();
        assert_eq!(exact.id, pending.id);
        assert!(
            reader
                .detail(&pending.trade_no[..pending.trade_no.len() - 1])
                .unwrap()
                .is_none()
        );
        let empty = reader.list(" SUBUSR-not-found ", 1, 20).unwrap();
        assert!(empty.orders.is_empty());
        assert_eq!(
            empty.empty_text().0,
            if site == Xingmang {
                "该订阅尚未开通"
            } else {
                "未找到该订单"
            }
        );
        let Login::Verified(other) = Client::sample_alternate(site)
            .login("preview2@example.test", "sample-only", true)
            .unwrap()
        else {
            panic!("expected alternate sample session")
        };
        let second = other.orders().unwrap();
        assert!(!exact.current(&other));
        assert!(second.detail(&pending.trade_no).unwrap().is_none());
        let other_pending = second.list("", 1, 20).unwrap().orders.remove(0);
        assert!(reader.detail(&other_pending.trade_no).unwrap().is_none());
    }
}

#[test]
fn sample_order_creation_is_visible_to_the_same_login_only_and_never_auto_settles() {
    for site in [Legacy, Xingmang] {
        let session = login(site);
        let reader = session.orders().unwrap();
        let permit = session.installation().unwrap();
        let topup = if site == Legacy {
            "T_SAMPLE_71_1"
        } else {
            "USR_SAMPLE_71_1"
        };
        let subscription = if site == Legacy {
            "sub2_trade-plan-X"
        } else {
            "SUBUSR_sample_X"
        };
        sample_topup(&permit, topup, 20, 19.8, "alipay");
        sample_topup(&permit, topup, 20, 19.8, "alipay");
        sample_subscription(&permit, subscription, 1, "wxpay", 29_900_000, "CNY");
        let page = session.orders().unwrap().list("", 1, 20).unwrap();
        assert_eq!(page.total, 27);
        assert_eq!(page.orders[0].trade_no, subscription);
        assert_eq!(page.orders[0].kind, Kind::Subscription);
        assert_eq!(page.orders[1].trade_no, topup);
        assert_eq!(page.orders[1].money, 19.8);
        let next = login(site);
        for trade in [topup, subscription] {
            assert_eq!(reader.status(trade), Ok(Status::Pending));
            assert_eq!(reader.status(trade), Ok(Status::Pending));
            assert!(next.orders().unwrap().detail(trade).unwrap().is_none());
        }
    }
}

#[test]
fn both_sample_checkout_services_share_pending_history_with_the_original_login() {
    use crate::plans::{Method, Outcome};
    for site in [Legacy, Xingmang] {
        let session = login(site);
        let reader = session.orders().unwrap();
        let topup = session.topup().unwrap();
        let info = topup.info().unwrap();
        let quote = topup.quote(&info, "alipay", 50).unwrap();
        let choice = topup.choose(&info, "alipay", 50).unwrap();
        let review = topup.review(choice, Some(&quote)).unwrap();
        let recharge = topup.order(review, false).unwrap();
        let plans = session.plans().unwrap();
        let catalogue = plans.load().unwrap();
        let review = plans
            .review(
                &catalogue,
                7,
                site == Xingmang,
                Method::Epay("alipay".into()),
            )
            .unwrap();
        let Outcome::Checkout(subscription) = plans.confirm(review).unwrap() else {
            panic!("expected an unpaid sample subscription")
        };
        let history = reader.list("", 1, 20).unwrap();
        assert_eq!(history.total, 27);
        assert_eq!(
            history.orders[0].paid_text().as_deref(),
            Some(if site == Xingmang { "$2.00" } else { "¥88.00" })
        );
        assert_eq!(
            history.orders[1].paid_text().as_deref(),
            Some(if site == Xingmang {
                "¥45.00"
            } else {
                "¥51.00"
            })
        );
        for ticket in [subscription, recharge] {
            let trade = ticket.trade_no().unwrap();
            let row = reader.detail(trade).unwrap().unwrap();
            assert_eq!(row.kind, ticket.purpose());
            assert_eq!(row.status, Status::Pending);
            assert_eq!(reader.status(trade), Ok(Status::Pending));
            assert!(row.current(&session));
        }
    }
}
