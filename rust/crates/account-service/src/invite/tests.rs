use super::*;
use crate::{Balance, Client, Line, Login};
use xingmang_account_core::invite_code;
use xingmang_billing_core::usage::UsageRange;

mod decoding;
mod protocol;

fn login(realm: Realm) -> Session {
    let name = match realm {
        Realm::Xingmang => "preview",
        Realm::Legacy => "preview@example.test",
    };
    let Login::Verified(session) = Client::sample_on_line(realm, Line::Direct)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a sample login");
    };
    session
}

fn transfer(service: &Invites, page: &Page, input: &str) -> Page {
    let review = service.review(page, input).unwrap();
    assert_eq!(review.amount(), page.preview(input).unwrap());
    assert_eq!(review.amount(), page.title_amount(input));
    let Outcome::Transferred(Some(updated)) = service.confirm(review).unwrap() else {
        panic!("expected a refreshed transfer receipt");
    };
    updated
}

fn wallet(session: &Session) -> i64 {
    let (_handle, reader) = session.reports().unwrap();
    let overview = reader.overview(UsageRange::Days7).unwrap();
    let plans = session.plans().unwrap().load().unwrap();
    assert_eq!(overview.wallet_micro_usd, plans.balance_micro_usd);
    overview.wallet_micro_usd.unwrap()
}

#[test]
fn both_direct_line_samples_share_public_registration_links_and_distinct_referral_data() {
    for (realm, code, link) in [
        (
            Realm::Xingmang,
            "XM+71",
            "https://xm.solov.cc/register?aff=XM%2B71",
        ),
        (
            Realm::Legacy,
            "OLD+71",
            "https://api.solov.cc/register?aff=OLD%2B71",
        ),
    ] {
        let session = login(realm);
        let service = session.invites().unwrap();
        assert!(service.practice());
        let page = service.load().unwrap();
        assert_eq!(page.code.as_deref(), Some(code));
        assert_eq!(page.link.as_deref(), Some(link));
        assert_eq!(invite_code(link).unwrap().as_deref(), Some(code));
        assert_eq!(page.transfer_label(), "转入余额");
        assert!(page.can_transfer());
        if realm == Realm::Xingmang {
            assert_eq!(page.count, 4);
            assert_eq!(page.available, "8.75");
            assert_eq!(page.history, "12.5");
            assert!(page.rate_percent.is_none() && page.invitees.is_empty());
            assert!(!page.whole_only());
        } else {
            assert_eq!(page.count, 2);
            assert_eq!(page.available, "3.1256789");
            assert_eq!(page.history, "5.1256789");
            assert_eq!(page.rate_percent.as_deref(), Some("7.5"));
            assert_eq!(page.invitees.len(), 2);
            assert_eq!(
                page.invitees[0].email.as_deref(),
                Some("o***n@example.test")
            );
            assert_eq!(page.invitees[0].user_id, 81);
            assert_eq!(page.invitees[0].total_rebate, "3.1256789");
            assert_eq!(page.invitees[1].username.as_deref(), Some("海岛"));
            assert!(page.invitees[1].email.is_none());
            assert!(page.whole_only());
        }
    }
}

#[test]
fn primary_rounds_once_to_whole_units_and_reopens_with_the_real_remainder() {
    let mut session = login(Realm::Xingmang);
    let service = session.invites().unwrap();
    let page = service.load().unwrap();
    for (typed, shown) in [
        ("3.00", "3"),
        (".4", "0.4"),
        ("1.234567", "1.234568"),
        ("1.234566999999999999", "1.234566"),
        ("0.000001", "0.000002"),
    ] {
        assert_eq!(page.preview(typed).unwrap(), shown);
        assert_eq!(page.title_amount(typed), shown);
        assert_eq!(service.review(&page, typed).unwrap().amount(), shown);
    }
    for typed in [
        "",
        "0",
        "-1",
        ".",
        "1.",
        "0.000000999999999999",
        "NaN",
        "∞",
        "1.2.3",
        "1e1",
        "++2",
        "0.0000000000000000001",
        "18446744073709551616",
    ] {
        assert_eq!(page.preview(typed), Err(Problem::Amount));
        assert_eq!(page.title_amount(typed), "8.75");
    }
    assert_eq!(page.title_amount("10"), "10");
    for typed in ["8.750000000000000001", "10"] {
        assert!(matches!(service.review(&page, typed), Err(Problem::Over)));
    }
    drop(service.review(&page, "3").unwrap());
    assert_eq!(wallet(&session), 2_560_000);
    let after = transfer(&service, &page, "3");
    assert_eq!(after.available, "5.75");
    assert_eq!(after.history, "12.5");
    assert!(service.review(&page, "1").is_err());
    assert_eq!(wallet(&session), 5_560_000);
    for _ in 0..2 {
        session.refresh_profile().unwrap();
        assert!(matches!(
            session.profile().balance,
            Balance::Xingmang {
                remaining: Some(2_780_000),
                ..
            }
        ));
    }
    let reopened = service.load().unwrap();
    assert_eq!(reopened.available, "5.75");
    let empty = transfer(&service, &reopened, &reopened.available);
    assert!(!empty.can_transfer());
    assert_eq!(empty.transfer_label(), "已全部转入");
    assert_eq!(empty.history, "12.5");
    assert!(matches!(service.review(&empty, "1"), Err(Problem::Empty)));
    assert_eq!(wallet(&session), 11_310_000);
    let topup = session.topup().unwrap();
    let info = topup.info().unwrap();
    topup.redeem(&info, "SAMPLE-BALANCE").unwrap();
    assert_eq!(wallet(&session), 16_310_000);
}

#[test]
fn historical_transfers_the_original_whole_value_including_sub_micro_precision() {
    let mut session = login(Realm::Legacy);
    let service = session.invites().unwrap();
    let page = service.load().unwrap();
    for typed in ["1", "", "999", "3.125679"] {
        assert_eq!(page.preview(typed).unwrap(), "3.1256789");
        assert_eq!(page.title_amount(typed), "3.1256789");
    }
    let after = transfer(&service, &page, "1");
    assert_eq!(after.transfer_label(), "已全部转入");
    assert_eq!(after.available, "0");
    assert_eq!(after.history, "5.1256789");
    assert_eq!(after.invitees.len(), 2);
    assert!(matches!(
        service.review(&after, "3.1256789"),
        Err(Problem::Empty)
    ));
    for _ in 0..2 {
        session.refresh_profile().unwrap();
        let Balance::Legacy { amount } = session.profile().balance else {
            panic!()
        };
        assert!((amount - 15.6256789).abs() < 1e-12);
    }
    assert_eq!(wallet(&session), 15_625_679);
    assert_eq!(wallet(&login(Realm::Legacy)), 12_500_000);
}

#[test]
fn zero_history_samples_never_offer_a_code_or_transfer_and_cannot_use_the_first_login() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let first = login(realm);
        let old = first.invites().unwrap();
        let page = old.load().unwrap();
        let review = old.review(&page, "1").unwrap();
        let Login::Verified(second) = Client::sample_alternate(realm)
            .login("preview2@example.test", "sample-only", true)
            .unwrap()
        else {
            panic!()
        };
        let service = second.invites().unwrap();
        assert!(!service.owns(&page));
        assert!(service.confirm(review).is_err());
        let empty = service.load().unwrap();
        assert!(empty.code.is_none() && empty.link.is_none());
        assert!(empty.invitees.is_empty() && empty.rate_percent.is_none());
        assert_eq!(empty.count, 0);
        assert_eq!(empty.transfer_label(), "暂无返利");
        assert_eq!(empty.preview("2"), Err(Problem::Empty));
    }
}

#[test]
fn dropping_refreshing_superseding_or_switching_invalidates_one_shot_reviews() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let mut session = login(realm);
        let first = session.invites().unwrap();
        let other_handle = session.invites().unwrap();
        let same_user = login(realm);
        let other = same_user.invites().unwrap();
        let page = first.load().unwrap();
        assert!(!other.owns(&page));
        assert!(other.review(&page, "1").is_err());
        let review = first.review(&page, "1").unwrap();
        assert!(other.confirm(review).is_err());
        let old = first.review(&page, "1").unwrap();
        let new = other_handle.review(&page, "2").unwrap();
        assert!(first.confirm(old).is_err());
        let page = first.load().unwrap();
        assert!(other_handle.confirm(new).is_err());
        let review = first.review(&page, "1").unwrap();
        session.renew_sample_watch().unwrap();
        assert!(!first.current());
        assert!(!first.owns(&page));
        let current = session.invites().unwrap();
        assert!(!current.owns(&page));
        assert!(current.confirm(review).is_err());
        let fresh = current.load().unwrap();
        assert_eq!(fresh.available, page.available);
        let review = current.review(&fresh, "1").unwrap();
        drop(session);
        assert!(current.confirm(review).is_err());
    }
}

#[test]
fn all_supported_conversion_factors_round_trip_the_full_quota_without_overshooting() {
    for per_dollar in [1, 3, 10, 99, 250_001, 500_000, amount::SAFE_MAX] {
        for units in [1, 2, 123, 42_502, 2_000_000, amount::SAFE_MAX] {
            let balance = Available::Quota { units, per_dollar };
            let selected = balance.select(&balance.dollars()).unwrap();
            assert!(!selected.exceeds);
            assert!(matches!(selected.transfer, Transfer::Quota(n) if n == units));
        }
    }
}
