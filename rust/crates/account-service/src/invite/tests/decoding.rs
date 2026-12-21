use super::*;
use serde_json::{json, value::RawValue};

#[test]
fn only_usable_codes_produce_links_and_only_the_legacy_server_can_supply_records() {
    let session = login(Realm::Xingmang);
    let auth = session.auth.as_deref().unwrap();
    let decode = |code: &str| {
        let raw = json!({
            "success":true, "data": {
                "id":71, "aff_code":code, "aff_count":1, "aff_quota":1, "aff_history_quota":3,
                "effective_rebate_rate_percent":1.75,
                "invitees":[{"user_id":42,"email":"somebody@example.test"}]
            }
        });
        decode::details(auth, &raw.to_string(), 100).unwrap()
    };
    let value = decode("  友+ A&b=#/  ");
    assert_eq!(value.code.as_deref(), Some("友+ A&b=#/"));
    assert_eq!(
        value.link.as_deref(),
        Some("https://xm.solov.cc/register?aff=%E5%8F%8B%2B+A%26b%3D%23%2F")
    );
    assert_eq!(
        invite_code(value.link.as_deref().unwrap()).unwrap(),
        value.code
    );
    assert_eq!(value.available, "0.01");
    assert_eq!(value.history, "0.03");
    assert_eq!(value.rate_percent.as_deref(), Some("1.75"));
    assert!(value.invitees.is_empty());
    for code in [
        "",
        "\u{feff} ",
        "内部\n控制",
        "ab\u{202e}c",
        "sk-sample",
        auth.token.as_str(),
        &"a".repeat(33),
    ] {
        let data = decode(code);
        assert!(data.code.is_none() && data.link.is_none());
    }
}

#[test]
fn historical_records_are_bounded_masked_and_never_use_an_invalid_rate() {
    let session = login(Realm::Legacy);
    let auth = session.auth.as_deref().unwrap();
    let mut rows = (1..=103)
        .map(|id| {
            json!({"user_id":id, "email":"masked@example.test",
            "created_at":"2026-09-18T10:09:08Z", "total_rebate":3.0025})
        })
        .collect::<Vec<_>>();
    rows[0] = json!({"user_id":1, "email":"a@example.test","username":"other@example.test",
        "created_at":"invalid", "total_rebate":1});
    rows[1] = json!({"user_id":2, "email":auth.token.as_str(),"username":"sk-fake"});
    let raw = json!({"code":0, "data":{"user_id":71, "aff_count":103,"invitees":rows}});
    let data = decode::details(auth, &raw.to_string(), 1).unwrap();
    assert_eq!(data.invitees.len(), 100);
    assert_eq!(data.count, 103);
    assert_eq!(data.invitees[0].email.as_deref(), Some("***"));
    assert_eq!(
        data.invitees[0].username.as_deref(),
        Some("o***r@example.test")
    );
    assert!(data.invitees[0].created_at.is_none());
    assert!(data.invitees[1].email.is_none() && data.invitees[1].username.is_none());
    assert_eq!(
        data.invitees[2].email.as_deref(),
        Some("m***d@example.test")
    );
    assert_eq!(data.invitees[2].total_rebate, "3.0025");
    assert_eq!(data.invitees[99].user_id, 100);
    for value in [
        json!(null),
        json!(0),
        json!(-1),
        json!("7"),
        json!(true),
        json!([2]),
    ] {
        let raw = json!({"code":0,"data":{"effective_rebate_rate_percent":value}});
        let data = decode::details(auth, &raw.to_string(), 1).unwrap();
        assert!(data.rate_percent.is_none());
    }
}

#[test]
fn decode_requires_the_correct_envelope_account_and_integer_quota() {
    let primary = login(Realm::Xingmang);
    let auth = primary.auth.as_deref().unwrap();
    for raw in [
        r#"{"success":true,"data":{"id":71,"aff_quota":0.1}}"#,
        r#"{"success":true,"data":{"id":71,"aff_quota":-1}}"#,
        r#"{"success":true,"data":{"id":71,"aff_quota":9007199254740992}}"#,
        r#"{"success":true,"data":{"id":71,"aff_quota":1,"aff_quota":2}}"#,
        r#"{"success":true,"data":{"id":71,"aff_history_quota":"1"}}"#,
        r#"{"success":true,"data":{"id":72}}"#,
        r#"{"success":true,"data":{"id":71,"user_id":72}}"#,
        r#"{"success":true,"user_id":72,"data":{"id":71}}"#,
        r#"{"success":true,"data":{}}"#,
        r#"{"success":true,"data":[]}"#,
        r#"{"code":0,"data":{"id":71}}"#,
        r#"{"success":true,"code":0,"data":{"id":71}}"#,
        r#"{"success":true,"code":null,"data":{"id":71}}"#,
    ] {
        assert!(decode::details(auth, raw, 500_000).is_err(), "{raw}");
    }
    assert!(decode::details(auth, r#"{"success":true,"data":{"id":71}}"#, 0).is_err());
    let legacy = login(Realm::Legacy);
    let auth = legacy.auth.as_deref().unwrap();
    for raw in [
        r#"{"code":0,"data":{"user_id":72}}"#,
        r#"{"code":0,"data":{"aff_quota":-2}}"#,
        r#"{"code":0,"data":{"aff_quota":"2.25"}}"#,
        r#"{"code":0,"data":null}"#,
        r#"{"code":0,"data":{"aff_quota":true}}"#,
        r#"{"code":0,"data":{"aff_quota":1e100000}}"#,
        r#"{"success":true,"data":{"id":71}}"#,
    ] {
        assert!(decode::details(auth, raw, 1).is_err(), "{raw}");
    }
}

#[test]
fn legacy_decimal_literals_keep_all_digits_without_binary_conversion() {
    for (wire, display) in [
        ("0", "0"),
        ("0.0000", "0"),
        ("3.50", "3.5"),
        ("3456e-3", "3.456"),
        ("1.23E+4", "12300"),
        ("0.001E2", "0.1"),
        ("9.1000000010000000002e-8", "0.000000091000000010000000002"),
        (
            "0.123456789123456789123456789",
            "0.123456789123456789123456789",
        ),
    ] {
        let raw = serde_json::from_str::<&RawValue>(wire).unwrap();
        assert_eq!(amount::decimal(raw).as_deref(), Some(display), "{wire}");
    }
}
