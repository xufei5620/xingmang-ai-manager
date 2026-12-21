use super::*;
use crate::ProfileWatch;
use serde_json::json;
use std::sync::Arc;
use xingmang_billing_core::calendar::Calendar;

mod boundaries;

fn sample_session(site: Realm) -> crate::Session {
    let name = match site {
        Realm::Legacy => "preview@example.test",
        Realm::Xingmang => "preview",
    };
    let crate::Login::Verified(session) = crate::Client::sample(site)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected an offline sample")
    };
    session
}

#[test]
fn sample_checkouts_remain_pending_through_real_order_readers_and_expire_unconfirmed() {
    for (site, method, expected) in [
        (Realm::Xingmang, "alipay", Kind::Form),
        (Realm::Legacy, "alipay", Kind::Url),
        (Realm::Legacy, "wxpay", Kind::QrCode),
    ] {
        let session = sample_session(site);
        let topup = session.topup().unwrap();
        assert!(topup.practice());
        let info = topup.info().unwrap();
        let quote = topup.quote(&info, method, 50).unwrap();
        let choice = topup.choose(&info, method, 50).unwrap();
        let review = topup.review(choice, Some(&quote)).unwrap();
        let ticket = topup.order(review, false).unwrap();
        assert_eq!(ticket.kind(), expected);
        let trade = ticket.trade_no().unwrap().to_owned();
        let orders = session.orders().unwrap();
        let profile = session.watch_profile().unwrap();
        let mut monitor = Monitor::default();
        let id = monitor.start(ticket, &profile, 0).unwrap();
        monitor.committed(id, 1);
        monitor.observe(id, "04:59\n支付成功", 10);
        let receipt = monitor.begin_poll(3001).unwrap().read(&orders);
        monitor.finish_poll(receipt, 3100);
        assert!(monitor.take_event().is_none());
        monitor.close(id, 4000);
        let closed = monitor.take_event().unwrap();
        assert_eq!(closed.trade_no.as_deref(), Some(trade.as_str()));
        assert_eq!(
            closed.status,
            Status::Closed {
                reason: CloseReason::User,
                confirming: true
            }
        );
        let receipt = monitor.begin_poll(9000).unwrap().read(&orders);
        monitor.finish_poll(receipt, 9100);
        assert!(monitor.take_event().is_none());
        assert_eq!(orders.status(&trade), Ok(OrderStatus::Pending));
        monitor.tick(904_000);
        let event = monitor.take_event().unwrap();
        assert_eq!(event.status, Status::Unconfirmed);
        assert_eq!(event.refresh(), None);
        assert!(session.sign_out());
    }
}

#[test]
fn an_identical_user_in_a_new_session_cannot_supply_an_old_windows_receipt() {
    let session = sample_session(Realm::Xingmang);
    let other = sample_session(Realm::Xingmang);
    let profile = session.watch_profile().unwrap();
    assert_eq!(profile.current(), other.watch_profile().unwrap().current());
    let ticket = parse_topup(profile.id, &profile.active, FORM, 10.0).unwrap();
    let mut monitor = Monitor::default();
    let id = monitor.start(ticket, &profile, 0).unwrap();
    monitor.committed(id, 1);
    let receipt = monitor
        .begin_poll(3001)
        .unwrap()
        .read(&other.orders().unwrap());
    monitor.finish_poll(receipt, 3100);
    assert!(!monitor.confirming());
    assert!(monitor.take_event().is_none());
    assert!(session.sign_out());
    assert!(other.sign_out());
}

const FORM: &str = r#"{"message":"success","url":"https://pay.example.invalid/submit?sign=private","data":{"out_trade_no":"USR_01","subject":"星芒 AI & +","price":5}}"#;
const LINK: &str =
    r#"{"success":true,"data":{"pay_link":"https://pay.example.invalid/pay#secret"}}"#;
const QR: &str = r#"{"code":0,"data":{"out_trade_no":"T_12","qr_code":"weixin://wxpay/bizpayurl?pr=private","pay_amount":10.2,"currency":"cny"}}"#;

fn user(realm: Realm, id: u64) -> AccountId {
    AccountId::new(realm, id).unwrap()
}

fn watch(account: AccountId, login: &Arc<()>) -> ProfileWatch {
    ProfileWatch {
        id: account,
        active: Arc::downgrade(login),
        until: None,
    }
}

#[test]
fn forms_encode_only_checked_fields_and_do_not_expose_the_payload() {
    let login = Arc::new(());
    let profile = watch(user(Realm::Xingmang, 1), &login);
    let ticket = parse_topup(profile.id, &profile.active, FORM, 1.0).unwrap();
    assert_eq!(ticket.trade_no(), Some("USR_01"));
    assert_eq!(ticket.kind(), Kind::Form);
    assert_eq!(ticket.purpose(), Purpose::Topup);
    let Target::Form { body, .. } = &ticket.target else {
        panic!()
    };
    assert_eq!(
        body.as_str(),
        "out_trade_no=USR_01&subject=%E6%98%9F%E8%8A%92+AI+%26+%2B&price=5"
    );
    assert!(!format!("{ticket:?}").contains("private"));
    assert!(!format!("{ticket:?}").contains("USR_01"));
}

#[test]
fn only_authenticated_envelopes_matching_the_requested_route_mint_tickets() {
    let login = Arc::new(());
    let active = Arc::downgrade(&login);
    let account = user(Realm::Xingmang, 1);
    for bad in [
        FORM.replace("success", "failed"),
        FORM.replace("\"message\"", "\"success\":false,\"message\""),
        FORM.replace("\"message\"", "\"kind\":\"script\",\"message\""),
        FORM.replace("\"message\"", "\"method\":\"GET\",\"message\""),
        FORM.replace("\"message\"", "\"user_id\":2,\"message\""),
        FORM.replace("USR_01", "trade\n<script>"),
        FORM.replace("USR_01", &"x".repeat(256)),
        FORM.replace("USR_01", "sk-secret"),
        FORM.replace("\"message\"", "\"user_id\":null,\"message\""),
        FORM.replace("\"price\":5", "\"out_trade_no\":\"other\""),
        FORM.replace("\"price\":5", "\"price\":{}"),
        FORM.replace("subject", "bad field"),
        FORM.replace("subject", &"x".repeat(81)),
        FORM.replace("星芒 AI & +", &"x".repeat(4097)),
        FORM.replace("https:", "http:"),
        FORM.replace("pay.example", "user:password@pay.example"),
        FORM.replace("?sign", "#sign"),
        FORM.replace("pay.example.invalid", "127.0.0.1"),
        FORM.replace("pay.example.invalid", "localhost"),
        FORM.replace("pay.example.invalid", "[::1]"),
        FORM.replace("pay.example.invalid", "pay.example.invalid:0"),
        FORM.replace("pay.example.invalid", "pay.example.invalid\\other"),
        FORM.replace("pay.example.invalid", "pay.example.invalid\n"),
        FORM.replace("pay.example.invalid", "pay.example.invalid@evil.example"),
        LINK.to_owned(),
        QR.to_owned(),
    ] {
        assert!(parse_topup(account, &active, &bad, 10.0).is_err());
    }
    for bad in [
        LINK.replace("pay_link", "checkout_url"),
        LINK.replace("pay_link", "pay_url"),
        LINK.replace("\"pay_link\"", "\"order_id\":123,\"pay_link\""),
        LINK.replace(
            "\"pay_link\"",
            "\"expires_at\":\"2026-02-30T12:30:00Z\",\"pay_link\"",
        ),
        LINK.replace("\"pay_link\"", "\"expires_at\":123,\"pay_link\""),
        LINK.replace("\"pay_link\"", "\"kind\":\"popup\",\"pay_link\""),
        LINK.replace("https:", "javascript:"),
    ] {
        assert!(parse_subscription(account, &active, &bad, "stripe").is_err());
    }
    let ticket = parse_subscription(account, &active, LINK, "stripe").unwrap();
    assert_eq!(ticket.kind(), Kind::Url);
    assert_eq!(ticket.trade_no(), None);
    for provider in ["creem", "waffo-pancake"] {
        let raw = LINK.replace("pay_link", "checkout_url");
        assert!(parse_subscription(account, &active, &raw, provider).is_ok());
    }
    assert!(parse_subscription(account, &active, FORM, "epay").is_ok());
    assert!(parse_subscription(account, &active, LINK, "other").is_err());
    drop(login);
    assert_eq!(
        parse_topup(account, &active, FORM, 1.0).unwrap_err(),
        Failure::Stale
    );
}

#[test]
fn encoded_size_and_field_limits_are_checked_independently() {
    let login = Arc::new(());
    let active = Arc::downgrade(&login);
    let account = user(Realm::Xingmang, 1);
    for (count, text) in [
        (65, "q".to_owned()),
        (17, "q".repeat(4096)),
        (4, "星".repeat(2000)),
    ] {
        let fields: serde_json::Map<String, serde_json::Value> = (0..count)
            .map(|n| (format!("item{n}"), json!(text)))
            .collect();
        let raw = json!({"success":true, "url":"https://pay.example.invalid/form", "data":fields});
        assert!(parse_topup(account, &active, &raw.to_string(), 1.0).is_err());
    }
}

#[test]
fn qr_requires_a_bounded_positive_amount_currency_and_a_non_executable_code() {
    let login = Arc::new(());
    let active = Arc::downgrade(&login);
    let account = user(Realm::Legacy, 1);
    for bad in [
        QR.replace("10.2", "0"),
        QR.replace("10.2", "-1"),
        QR.replace("10.2", "1000000.01"),
        QR.replace("10.2", "\"1.00\""),
        QR.replace("cny", "CNY<>"),
        QR.replace("cny", "ABCDEFGHI"),
        QR.replace("weixin:", "file:"),
        QR.replace("weixin:", "http:"),
        QR.replace("weixin:", "alipays:"),
        QR.replace("wxpay", "a:b@wxpay"),
        QR.replace("private", &"x".repeat(4097)),
        QR.replace("T_12", &"q".repeat(65)),
        QR.replace("T_12", "sk-secret"),
        QR.replace("T_12", "a.b"),
        QR.replace("\"qr_code\"", "\"expires_at\":\"not a date\",\"qr_code\""),
        QR.replace("\"qr_code\"", "\"user_id\":10,\"qr_code\""),
        QR.replace("\"qr_code\"", "\"order_type\":\"subscription\",\"qr_code\""),
        QR.replace("\"code\":0", "\"code\":1"),
        QR.replace("\"code\":0", "\"success\":true"),
    ] {
        assert!(parse_topup(account, &active, &bad, 42.0).is_err());
    }
    let calendar = Calendar::in_zone(1_800_000_000, "Asia/Shanghai").unwrap();
    let ticket = parse_topup(account, &active, QR, 42.0).unwrap();
    assert_eq!(ticket.kind(), Kind::QrCode);
    let summary = ticket.qr_summary(&calendar).unwrap();
    assert_eq!(summary.amount, "10.20 元");
    assert_eq!(summary.deadline, None);
    let raw = QR.replace("\"pay_amount\":10.2,", "").replace("cny", "usd");
    let fallback = parse_topup(account, &active, &raw, 42.0).unwrap();
    assert_eq!(fallback.qr_summary(&calendar).unwrap().amount, "42.00 USD");
    assert!(parse_subscription(account, &active, &raw, "epay").is_err());
    let raw = QR.replace(
        "\"qr_code\"",
        "\"pay_url\":\"https://pay.example.invalid/this\",\"qr_code\"",
    );
    let url = parse_topup(account, &active, &raw, 42.0).unwrap();
    assert_eq!(url.kind(), Kind::Url);
    assert!(!format!("{url:?}").contains("example"));
}
