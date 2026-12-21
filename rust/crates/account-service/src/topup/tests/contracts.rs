use super::*;
use serde_json::{Value, json};

#[test]
fn requests_are_fixed_per_site_and_never_send_a_derived_amount() {
    let state = State::default();
    for realm in [Xingmang, Legacy] {
        let session = login(realm);
        let auth = session.auth.as_ref().unwrap();
        let account = auth.account;
        let legacy = realm == Legacy;
        let other = if legacy { Xingmang } else { Legacy };
        for (action, new, old, x_body, l_body) in [
            (
                Action::Info,
                "/api/user/topup/info",
                "/api/v1/payment/checkout-info",
                None,
                None,
            ),
            (
                Action::Quote(10),
                "/api/user/amount",
                "/api/v1/payment/checkout-info",
                Some(json!({"amount":10})),
                None,
            ),
            (
                Action::Order {
                    amount: 10,
                    method: "alipay",
                    payable: 10.2,
                },
                "/api/user/pay",
                "/api/v1/payment/orders",
                Some(json!({"amount":10,"payment_method":"alipay"})),
                Some(
                    json!({"amount":10,"payment_type":"alipay","order_type":"balance","is_mobile":false}),
                ),
            ),
            (
                Action::Redeem("SYNTHETIC"),
                "/api/user/topup",
                "/api/v1/redeem",
                Some(json!({"key":"SYNTHETIC"})),
                Some(json!({"code":"SYNTHETIC"})),
            ),
        ] {
            let op = Operation::new(account, action, &state).unwrap();
            assert_eq!(
                op.path(realm, account).unwrap(),
                if legacy { old } else { new }
            );
            assert!(op.path(other, account).is_err());
            assert!(
                op.path(realm, crate::AccountId::new(realm, 123).unwrap())
                    .is_err()
            );
            assert!(op.query().is_empty());
            let expected = if legacy { l_body } else { x_body };
            #[cfg(feature = "https")]
            assert_eq!(
                op.method(),
                if expected.is_some() {
                    reqwest::Method::POST
                } else {
                    reqwest::Method::GET
                }
            );
            let body = op
                .body()
                .map(|bytes| serde_json::from_slice::<Value>(&bytes).unwrap());
            assert_eq!(body, expected);
        }
        for bad in [
            Action::Quote(0),
            Action::Quote(MAX_SAFE + 1),
            Action::Redeem("a\nb"),
            Action::Redeem(""),
            Action::Order {
                amount: 1,
                method: "unsafe/value",
                payable: 1.0,
            },
            Action::Order {
                amount: 1,
                method: "alipay",
                payable: f64::NAN,
            },
        ] {
            assert!(Operation::new(account, bad, &state).is_err());
        }
        assert!(session.sign_out());
    }
}

#[test]
fn mixed_json_configuration_excludes_unbound_and_hidden_provider_fields() {
    let session = login(Xingmang);
    let auth = session.auth.as_ref().unwrap();
    let value = json!({"success":true,"data":{
        "enable_online_topup":true,"enable_stripe_topup":true,"enable_creem_topup":false,
        "enable_waffo_pancake_topup":true,"enable_redemption":true,"min_topup":"5",
        "amount_options":[10,"20",1.25,0,"bad",null],
        "discount":json!({"10":"0.9","20":0.8,"40":10.5,"bad":0.7}).to_string(),
        "pay_methods":json!([
            {"type":"alipay","name":"支付宝","min_topup":"10","icon":"https://example.invalid/private"},
            {"type":"wxpay","name":"微信","min_topup":"3.5"},
            {"type":"stripe","name":"Stripe"},
            {"type":"creem","name":"Creem"},
            {"type":"waffo","name":"Waffo"},
            {"type":"waffo_pancake","name":"Pancake"},
            {"type":"private","name":"local-example"},
            {"type":"sk-secret","name":"Hidden"},
            {"type":"bad/name","name":"Unknown"},
            {"type":"wxpay","name":"duplicate"}
        ]).to_string()
    }});
    let parsed = decode::settings(auth, &value.to_string()).unwrap();
    assert!(parsed.redeem);
    assert_eq!(parsed.presets, [10, 20]);
    assert_eq!(parsed.discounts.len(), 2);
    assert_eq!(
        parsed.methods,
        [
            Method {
                id: "alipay".into(),
                name: "支付宝".into(),
                minimum: 10
            },
            Method {
                id: "wxpay".into(),
                name: "微信".into(),
                minimum: 5
            },
        ]
    );
    assert_eq!(
        parsed.channels,
        [
            Channel::Epay("alipay".into()),
            Channel::Epay("wxpay".into()),
            Channel::Stripe,
            Channel::WaffoPancake,
        ]
    );
    let mut disabled = value;
    disabled["data"]["enable_online_topup"] = json!(false);
    let parsed = decode::settings(auth, &disabled.to_string()).unwrap();
    assert!(parsed.methods.is_empty());
    assert_eq!(parsed.channels, [Channel::Stripe, Channel::WaffoPancake]);
    assert!(session.sign_out());
}

#[test]
fn principal_gap_rounds_both_tiers_and_never_adds_the_gift_twice() {
    let mut settings = Settings::default();
    settings.discounts.extend([
        (110, 100.0 / 110.0),
        (120, 100.0 / 110.0),
        (240, 200.0 / 240.0),
    ]);
    let info = Info {
        active: Weak::new(),
        settings: Arc::new(settings),
        methods: Vec::new(),
    };
    let next = info.incentive(110).unwrap();
    assert_eq!(
        next,
        Incentive {
            target: 240,
            gap_usd: 100.0,
            percent: 20
        }
    );
    assert_eq!(
        info.incentive(209).unwrap().text(),
        "选择 $240 档可享多送 20%"
    );
    assert_eq!(info.offer(240).credited_usd, 240.0);
    assert_eq!(info.offer(240).gift.unwrap().usd, 40.0);
    assert!(info.incentive(240).is_none());
    assert!(info.incentive(0).is_none());
}

#[test]
fn malformed_or_foreign_quotes_are_never_inferred_free_and_receipts_are_typed() {
    let session = login(Xingmang);
    let auth = session.auth.as_ref().unwrap();
    for raw in [
        r#"{"success":true,"data":0}"#,
        r#"{"success":false,"message":"success","data":10}"#,
        r#"{"code":0,"data":10}"#,
        r#"{"message":"error","data":"sensitive detail"}"#,
        r#"{"success":true,"data":"NaN"}"#,
        r#"{"success":true,"data":"0.009"}"#,
        r#"{"success":true,"user_id":72,"data":"10"}"#,
        r#"{"success":true,"user_id":null,"data":"10"}"#,
    ] {
        assert!(decode::payable(auth, raw, 10).is_err());
    }
    assert_eq!(
        decode::payable(auth, r#"{"message":"success","data":"9.50"}"#, 10),
        Ok(9.5)
    );
    assert_eq!(
        decode::redeemed(auth, r#"{"success":true,"data":1.5}"#),
        Err(Problem::UnknownRedemption)
    );
    assert_eq!(
        decode::redeemed(auth, r#"{"success":true,"data":"500000"}"#),
        Ok(Redemption::Balance(500000.0))
    );
    assert!(session.sign_out());

    let session = login(Legacy);
    let auth = session.auth.as_ref().unwrap();
    for raw in [
        r#"{"code":0,"data":{"type":"new","value":1}}"#,
        r#"{"code":0,"data":{"type":"balance","value":"1"}}"#,
        r#"{"code":0,"data":{"type":"subscription"}}"#,
        r#"{"success":true,"data":1}"#,
    ] {
        assert!(decode::redeemed(auth, raw).is_err());
    }
    let balance =
        decode::redeemed(auth, r#"{"code":0,"data":{"type":"balance","value":-7.5}}"#).unwrap();
    for unit in [Some(1.0), Some(f64::NAN), Some(0.0), None] {
        assert_eq!(balance.message(unit), "兑换成功，余额已更新");
    }
    assert_eq!(
        decode::payable(auth, r#"{"code":0,"data":{"recharge_fee_rate":2.1}}"#, 11),
        Ok(11.24)
    );
    assert!(decode::payable(auth, r#"{"code":0,"data":{"recharge_fee_rate":"bad"}}"#, 11).is_err());
    assert!(session.sign_out());
}

#[test]
fn alternate_legacy_multiplier_one_has_no_gift_and_qr_stays_a_ticket() {
    let Login::Verified(session) = Client::sample_alternate(Legacy)
        .login("preview2@example.test", "sample-only", true)
        .unwrap()
    else {
        panic!("synthetic login")
    };
    let service = session.topup().unwrap();
    let info = service.info().unwrap();
    let quote = service.quote(&info, "wxpay", 20).unwrap();
    assert_eq!(quote.offer().credited_usd, 20.0);
    assert_eq!(quote.offer().gift, None);
    let review = service
        .review(service.choose(&info, "wxpay", 20).unwrap(), Some(&quote))
        .unwrap();
    let ticket = service.order(review, false).unwrap();
    assert_eq!(ticket.kind(), Kind::QrCode);
    assert!(ticket.trade_no().unwrap().starts_with("T_SAMPLE_72_"));
    assert!(!format!("{ticket:?}").contains("weixin://"));
    assert!(session.sign_out());
}
