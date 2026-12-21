use super::*;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

fn for_url(raw: &str) -> WindowPolicy {
    let login = Arc::new(());
    let active = Arc::downgrade(&login);
    let ticket = parse_topup(
        user(Realm::Xingmang, 1),
        &active,
        &FORM.replace("https://pay.example.invalid/submit?sign=private", raw),
        1.0,
    )
    .unwrap();
    WindowPolicy::for_target(&ticket.target).unwrap()
}

#[test]
fn a_cashier_has_no_host_bridge_devices_downloads_popups_or_cross_origin_resources() {
    let policy = for_url("https://pay.example.invalid:8443/pay");
    for url in [
        "https://pay.example.invalid:8443/cashier",
        "https://xm.solov.cc/return",
        "https://api.solov.cc/return",
    ] {
        assert!(policy.allows(Request::MainFrame(url)));
        assert!(policy.allows(Request::Redirect(url)));
    }
    assert!(policy.allows(Request::Resource("https://pay.example.invalid:8443/qr.png")));
    assert!(!policy.allows(Request::Resource("https://api.solov.cc/x")));
    for denied in [
        Request::Device,
        Request::Permission,
        Request::Download,
        Request::HostBridge,
        Request::ExternalApplication,
        Request::Popup,
        Request::Subframe,
        Request::DeveloperTools,
        Request::PersistentStorage,
        Request::DragNavigation,
    ] {
        assert!(!policy.allows(denied));
    }
    for bad in [
        "https://pay.example.invalid/pay",
        "http://pay.example.invalid:8443/pay",
        "https://pay.example.invalid:8443@evil.invalid/pay",
        "https://@pay.example.invalid:8443/",
        "https://pay.example.invalid.evil.invalid:8443/",
        "https://pay.example.invalid.:8443/",
        "https://pay.example.invalid:8443\\@evil.invalid/",
        "https://api.solov.cc.attacker.invalid/",
        "https://api.solov.cc:8443/",
        "https://xm-direct.solov.cc/",
        "https://openapi.alipay.com/",
        "https://foo.alipay.com/",
        "weixin://wxpay/bizpayurl?pr=private",
        "alipay://go",
        "alipays://go",
        "file:///bogus",
        "data:text/html,hello",
        "javascript:void(0)",
        "blob:https://pay.example.invalid:8443/x",
    ] {
        assert!(!policy.allows(Request::MainFrame(bad)));
        assert!(!policy.allows(Request::Redirect(bad)));
        assert!(!policy.allows(Request::Resource(bad)));
    }
    assert_eq!(
        policy.title("https://pay.example.invalid:8443/pay?sign=private#secret"),
        "安全支付 - 星芒AI（当前网页：pay.example.invalid:8443）"
    );
    assert_eq!(
        policy.title("https://api.solov.cc/return"),
        "安全支付 - 星芒AI"
    );
    let idn = for_url("https://例子.测试/submit");
    assert_eq!(
        idn.title("https://例子.测试/pay"),
        "安全支付 - 星芒AI（当前网页：xn--fsqu00a.xn--0zwm56d）"
    );
}

#[test]
fn alipay_redirect_grant_is_derived_only_from_the_initial_official_origin() {
    let official = for_url("https://openapi.alipay.com/gateway.do");
    let other = for_url("https://openapi.alipay.com:8443/gateway.do");
    for url in [
        "https://unitradeprod.alipay.com/cashier",
        "https://excashier.alipay.com:443/",
        "https://pay.region.alipay.com/qr",
    ] {
        assert!(official.allows(Request::Redirect(url)));
        assert!(!other.allows(Request::Redirect(url)));
    }
    for url in [
        "https://alipay.com/",
        "https://foo.alipay.com:8443/",
        "https://evilalipay.com/",
        "https://pay.alipay.com.attacker.invalid/",
        "https://x:y@pay.alipay.com/",
        "http://pay.alipay.com/",
        "https://.alipay.com/",
    ] {
        assert!(!official.allows(Request::MainFrame(url)));
    }
    for i in 0..256 {
        let foreign = format!("https://cashier-{i}alipay.com/");
        assert!(!official.allows(Request::MainFrame(&foreign)));
    }
    let login = Arc::new(());
    let raw = LINK.replace("pay.example.invalid", "openapi.alipay.com");
    let ticket = parse_subscription(
        user(Realm::Xingmang, 1),
        &Arc::downgrade(&login),
        &raw,
        "stripe",
    )
    .unwrap();
    let get = WindowPolicy::for_target(&ticket.target).unwrap();
    assert!(get.allows(Request::Redirect("https://unitradeprod.alipay.com/pay")));
}

#[test]
fn qr_is_only_an_image_and_deadlines_are_formatted_in_the_hosts_calendar() {
    let login = Arc::new(());
    let profile = watch(user(Realm::Legacy, 1), &login);
    let instant = OffsetDateTime::parse("2026-11-09T06:05:00Z", &Rfc3339)
        .unwrap()
        .unix_timestamp();
    let calendar = Calendar::in_zone(instant, "Asia/Shanghai").unwrap();
    for (stamp, label) in [
        ("2026-11-09T06:35:59Z", "今天 14:35"),
        ("2026-11-09T16:00:00Z", "11月10日 00:00"),
        ("2026-11-10T00:20:00+08:00", "11月10日 00:20"),
        ("2026-12-31T16:20:00.123Z", "2027年1月1日 00:20"),
    ] {
        let raw = QR.replace(
            "\"qr_code\"",
            &format!("\"expires_at\":\"{stamp}\",\"qr_code\""),
        );
        let ticket = parse_subscription(profile.id, &profile.active, &raw, "epay").unwrap();
        assert_eq!(
            ticket.qr_summary(&calendar).unwrap().deadline.as_deref(),
            Some(label)
        );
        assert_eq!(ticket.expires_at(), Some(stamp));
        let deadline = ticket.deadline_ms().unwrap();
        let mut monitor = Monitor::default();
        let id = monitor.start(ticket, &profile, deadline - 15_000).unwrap();
        let policy = monitor.policy(id).unwrap();
        for url in [
            "weixin://wxpay/bizpayurl",
            "https://api.solov.cc",
            "https://pay.example.invalid/qr",
        ] {
            assert!(!policy.allows(Request::MainFrame(url)));
            assert!(!policy.allows(Request::Resource(url)));
        }
        monitor.committed(id, deadline - 10_000);
        assert_eq!(monitor.deadline_ms(), Some(deadline));
        monitor.observe(id, "00:00\n二维码已过期", deadline - 100);
        assert_eq!(monitor.window_id(), Some(id));
        monitor.tick(deadline);
        assert_eq!(
            monitor.take_event().unwrap().status,
            Status::Closed {
                reason: CloseReason::TimeLimit,
                confirming: true,
            }
        );
        assert_eq!(monitor.deadline_ms(), Some(deadline + 900_000));
        let expired = parse_subscription(profile.id, &profile.active, &raw, "epay").unwrap();
        assert_eq!(
            monitor.start(expired, &profile, deadline),
            Err(Failure::Timeout)
        );
        assert!(monitor.after_close());
    }
}

#[test]
fn a_bearer_echo_cannot_become_a_label_link_or_signed_field() {
    let login = Arc::new(());
    let active = Arc::downgrade(&login);
    let xm = user(Realm::Xingmang, 1);
    let historical = user(Realm::Legacy, 1);
    for raw in [
        FORM.replace("private", "session-token"),
        FORM.replace("USR_01", "session-token"),
        FORM.replace("星芒 AI", "session-token"),
        FORM.replace("private", "session%2Dtoken"),
    ] {
        assert!(
            parse_topup(xm, &active, &raw, 1.0)
                .unwrap()
                .reject_echo("session-token")
                .is_err()
        );
    }
    let qr = QR.replace("private", "session-token");
    assert!(
        parse_topup(historical, &active, &qr, 1.0)
            .unwrap()
            .reject_echo("session-token")
            .is_err()
    );
    let link = LINK.replace("secret", "session-token");
    assert!(
        parse_subscription(xm, &active, &link, "stripe")
            .unwrap()
            .reject_echo("session-token")
            .is_err()
    );
    assert!(
        parse_topup(xm, &active, FORM, 1.0)
            .unwrap()
            .reject_echo("session-token")
            .is_ok()
    );
}
