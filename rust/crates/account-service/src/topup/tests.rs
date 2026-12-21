use super::*;
mod contracts;
mod workflow;
use crate::{Client, Login, checkout::Kind};
use xingmang_account_core::Realm::{Legacy, Xingmang};

fn login(realm: Realm) -> Session {
    let name = if realm == Legacy {
        "preview@example.test"
    } else {
        "preview"
    };
    let Login::Verified(session) = Client::sample(realm)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a sample login")
    };
    session
}

#[test]
fn sample_tiers_use_distinct_site_units_and_only_epay_channels() {
    for realm in [Xingmang, Legacy] {
        let session = login(realm);
        let service = session.topup().unwrap();
        assert!(service.practice());
        let info = service.info().unwrap();
        assert_eq!(
            info.methods()
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            ["alipay", "wxpay"]
        );
        assert_eq!(info.presets(), [10, 20, 50, 100, 200, 500]);
        assert_eq!(info.minimum("alipay"), Ok(5));
        assert_eq!(info.minimum("wxpay"), Ok(20));
        assert_eq!(info.amount("alipay", Some(50), "10"), Ok(10));
        assert_eq!(info.amount("alipay", Some(50), ""), Ok(50));
        assert_eq!(
            info.amount("wxpay", Some(50), "10"),
            Err(Problem::Amount(20))
        );
        assert_eq!(info.amount("wxpay", None, ""), Err(Problem::MissingAmount));
        for invalid in ["-1", "0", "1.5", "1e3", "  ", "9007199254740992"] {
            assert!(info.amount("alipay", Some(50), invalid).is_err());
        }
        let quote = service.quote(&info, "alipay", 50).unwrap();
        if realm == Xingmang {
            assert_eq!(quote.payable_cny(), 45.0);
            assert_eq!(quote.offer().credited_usd, 50.0);
            assert_eq!(
                quote.offer().gift,
                Some(Gift {
                    usd: 5.0,
                    percent: 11
                })
            );
            assert_eq!(info.incentive(50).unwrap().gap_usd, 35.0);
            assert_eq!(info.incentive(50).unwrap().text(), "再充 $35 可享多送 25%");
        } else {
            assert_eq!(quote.payable_cny(), 51.0);
            assert_eq!(quote.offer().credited_usd, 75.0);
            assert_eq!(
                quote.offer().gift,
                Some(Gift {
                    usd: 25.0,
                    percent: 50
                })
            );
            assert!(info.incentive(50).is_none());
        }
        let choice = service.choose(&info, "alipay", 50).unwrap();
        let review = service.review(choice, Some(&quote)).unwrap();
        assert!(review.reason().is_none());
        let ticket = service.order(review, false).unwrap();
        assert_eq!(ticket.account(), session.profile().account);
        assert_eq!(
            ticket.kind(),
            if realm == Xingmang {
                Kind::Form
            } else {
                Kind::Url
            }
        );
        let number = ticket.trade_no().unwrap();
        let page = session.orders().unwrap().list(number, 1, 10).unwrap();
        assert_eq!(page.orders.len(), 1);
        let order = &page.orders[0];
        assert!(order.current(&session));
        assert_eq!(order.trade_no, number);
        assert_eq!(order.status, crate::orders::Status::Pending);
        assert_eq!(order.kind, crate::orders::Kind::Topup);
        assert_eq!(order.payment_method, "alipay");
        assert_eq!(order.money, quote.payable_cny());
        assert_eq!(order.amount, 50.0);
        assert_eq!(service.state().credited_micro_usd(), 0);
        assert!(!service.state().activated_plan());
        assert!(session.sign_out());
        assert!(!service.current());
    }
}

#[test]
fn synthetic_redemption_is_typed_and_single_use_with_no_credential_echo() {
    for realm in [Xingmang, Legacy] {
        let session = login(realm);
        let service = session.topup().unwrap();
        let info = service.info().unwrap();
        let unit = service.quota_per_unit();
        let balance = service.redeem(&info, "  SAMPLE-BALANCE  ").unwrap();
        assert_eq!(service.state().credited_micro_usd(), 5_000_000);
        assert_eq!(balance.message(unit), "兑换成功，$5.00 已到账");
        assert_eq!(balance.message(None), "兑换成功，余额已更新");
        assert_eq!(
            service.redeem(&info, "SAMPLE-BALANCE"),
            Err(Problem::InvalidCode)
        );
        assert_eq!(
            service.redeem(&info, "private-code"),
            Err(Problem::InvalidCode)
        );
        assert_eq!(service.state().credited_micro_usd(), 5_000_000);
        assert!(!service.state().activated_plan());
        if realm == Legacy {
            assert!(
                service
                    .redeem(&info, "SAMPLE-PLAN")
                    .unwrap()
                    .is_subscription()
            );
            assert_eq!(
                service
                    .redeem(&info, "SAMPLE-CONCURRENCY")
                    .unwrap()
                    .message(unit),
                "并发额度兑换成功"
            );
        } else {
            assert_eq!(
                service.redeem(&info, "SAMPLE-PLAN"),
                Err(Problem::InvalidCode)
            );
        }
        assert_eq!(service.state().activated_plan(), realm == Legacy);
        let another = login(realm);
        let fresh = another.topup().unwrap();
        assert_eq!(fresh.state().credited_micro_usd(), 0);
        assert!(!fresh.state().activated_plan());
        assert!(another.sign_out());
        assert!(session.sign_out());
    }
}
