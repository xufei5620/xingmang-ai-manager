use super::*;
mod replacement;
mod writes;
use crate::{
    sample::Offline,
    transport::{Call, Exchange, Response, Route},
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use xingmang_cli_config::{
    managed::ManagedQuota,
    post_install::{Request, Scope},
};
use xingmang_install_core::Tool;

type Reply = std::result::Result<Response, Failure>;
struct Script<F>(F);
impl<F: Fn(Route, Call<'_>) -> Reply + Sync + Send> Exchange for Script<F> {
    fn practice_keys(&self) -> bool {
        true
    }
    fn send(&self, route: Route, call: Call<'_>) -> Reply {
        (self.0)(route, call)
    }
}
fn scripted(site: Realm, f: impl Fn(Route, Call<'_>) -> Reply + Sync + Send + 'static) -> Session {
    let mut s = login(site);
    s.owner.wire = Arc::new(Script(f));
    s
}

fn ok(body: Value) -> Reply {
    Ok(Response {
        status: 200,
        body: Body::new(body.to_string().into_bytes()),
    })
}

fn example(id: u64) -> Value {
    json!({"id":id, "user_id":71, "name":format!("任务{id}"),"key":"sk-private-never-display",
        "group":"GPT","expired_time":-1,"status":1,"unlimited_quota":false,
        "remain_quota":1250000, "used_quota":350000,"created_time":1710000000,
        "accessed_time":1734000000,"model_limits_enabled":true,"model_limits":"model-1,model-2",
        "allow_ips":"192.0.2.10","cross_group_retry":true})
}

fn rename(name: &str) -> Changes {
    Changes {
        name: Some(name.into()),
        ..Default::default()
    }
}

#[test]
fn search_counts_real_rows_before_slicing_without_sending_or_exposing_credentials() {
    let counter = Arc::new(AtomicUsize::new(0));
    let n = counter.clone();
    let session = scripted(Xingmang, move |r, call| {
        if let Call::Keys(_, op) = &call {
            let Action::List(page, size) = op.action else {
                panic!("no reveal or write")
            };
            assert_eq!(size, 100);
            assert_eq!(
                op.query(),
                [("p", page.to_string()), ("page_size", "100".to_owned())]
            );
            n.fetch_add(1, Ordering::Relaxed);
            let entries = (1 + (page - 1) * 3..=(page * 3).min(8))
                .map(|id| {
                    let mut row = example(id as u64);
                    if id >= 6 {
                        row["group"] = json!("Special");
                    }
                    row
                })
                .collect::<Vec<_>>();
            return ok(
                json!({"success":true,"data":{"items":entries,"page":page,"page_size":3,"total":8}}),
            );
        }
        Offline.send(r, call)
    });
    let manager = session.keys().unwrap();
    let query = Query {
        page_size: 2,
        ..Default::default()
    }
    .page(5)
    .search(" SpECiAL ");
    assert_eq!(query.page, 1);
    let out = manager.list(&query.page(2)).unwrap();
    assert_eq!((out.total, out.keys.len(), out.page), (3, 1, 2));
    let row = &out.keys[0];
    assert_eq!(row.id(), 8);
    assert_eq!(row.masked, "••••••••");
    assert_eq!(
        row.remaining.unwrap().checked_exact_microusd(),
        Some(2_500_000)
    );
    assert_eq!(row.used.unwrap().checked_exact_microusd(), Some(700_000));
    assert_eq!(row.created_at, Some(1710000000));
    assert_eq!(row.accessed_at, Some(1734000000));
    assert_eq!(counter.load(Ordering::Relaxed), 3);
}

#[test]
fn repeated_changing_or_abbreviated_pages_never_count_as_a_complete_search() {
    for scenario in 0..6 {
        let s = scripted(Xingmang, move |route, call| {
            if let Call::Keys(_, op) = &call {
                let Action::List(page, _) = op.action else {
                    panic!()
                };
                let mut row = example(page as u64);
                let mut total = 2;
                if scenario == 4 {
                    total = 10001;
                }
                if page == 2 {
                    match scenario {
                        0 => row["id"] = json!(1),
                        1 => total = 3,
                        3 => row["user_id"] = json!(999),
                        5 => row["name"] = json!("sk-private-secret"),
                        _ => (),
                    }
                }
                let items = if page == 2 && scenario == 2 {
                    vec![]
                } else {
                    vec![row]
                };
                return ok(
                    json!({"success":true,"data":{"items":items,"page":page,"total":total}}),
                );
            }
            Offline.send(route, call)
        });
        assert!(
            s.keys()
                .unwrap()
                .list(&Query::default().search("不存在"))
                .is_err()
        );
    }
}

#[test]
fn group_failure_is_retryable_and_a_missing_choice_stops_previously_open_editor() {
    let n = Arc::new(AtomicUsize::new(0));
    let count = n.clone();
    let session = scripted(Xingmang, move |r, c| {
        if let Call::Keys(_, op) = &c {
            assert!(matches!(op.action, Action::Common(Op::Groups)));
            return match count.fetch_add(1, Ordering::Relaxed) {
                0 => ok(json!({"success":true,"data":{"GPT":{}}})),
                1 => Err(Failure::Timeout),
                _ => ok(json!({"success":true,"data":{"other":{}}})),
            };
        }
        Offline.send(r, c)
    });
    let m = session.keys().unwrap();
    assert_eq!(m.groups().unwrap(), ["GPT"]);
    assert_eq!(m.groups().unwrap(), ["GPT"]);
    assert_eq!(n.load(Ordering::Relaxed), 1);
    assert_eq!(m.refresh_groups(), Err(Problem::Service(Failure::Timeout)));
    assert_eq!(m.groups().unwrap(), ["other"]);
    assert_eq!(
        m.create(&NewKey {
            name: "演示".into(),
            group: "GPT".into(),
            ..Default::default()
        }),
        Err(Problem::Group)
    );
}

#[test]
fn create_edit_and_reopen_on_both_sites_with_default_and_explicit_limits() {
    for site in [Xingmang, Legacy] {
        let s = login(site);
        let m = s.keys().unwrap();
        let groups = m.groups().unwrap();
        let end = now() / 1000 + 39111;
        m.create(&NewKey {
            name: "练习一".into(),
            group: groups[0].clone(),
            expiry: Expiry::At(end),
            ..Default::default()
        })
        .unwrap();
        let old = m
            .list(&Query::default().search("练习一"))
            .unwrap()
            .keys
            .remove(0);
        assert_eq!(
            old.remaining.unwrap().checked_exact_microusd(),
            Some(10_000_000)
        );
        assert_eq!(old.expires_at, Some(end));
        m.edit(
            &old,
            &Changes {
                group: Some(groups[1].clone()),
                limit: Some(Limit::Dollars("3.45678".into())),
                ..Default::default()
            },
        )
        .unwrap();
        m.edit(&old, &rename("练习二")).unwrap();
        let changed = m
            .list(&Query::default().search("练习二"))
            .unwrap()
            .keys
            .remove(0);
        assert_eq!(
            changed.remaining.unwrap().checked_exact_microusd(),
            Some(3_456_780)
        );
        assert_eq!(changed.group, groups[1]);
        assert_eq!(changed.expires_at, Some(end));
        m.edit(
            &old,
            &Changes {
                limit: Some(Limit::Unlimited),
                expiry: Some(Expiry::Never),
                ..Default::default()
            },
        )
        .unwrap();
        let updated = m
            .list(&Query::default().search("练习二"))
            .unwrap()
            .keys
            .remove(0);
        assert!(updated.unlimited && updated.remaining.is_none());
        assert_eq!(updated.expires_at, None);
        assert_eq!(updated.group, groups[1]);
        let separate = login(site);
        assert!(
            separate
                .keys()
                .unwrap()
                .list(&Query::default().search("练习二"))
                .unwrap()
                .keys
                .is_empty()
        );
    }
}

#[test]
fn only_valid_completed_amounts_are_accepted_without_rounding_a_legacy_limit_up() {
    for invalid in [
        "",
        "0",
        "  ",
        "-2",
        "-",
        "1e",
        "1.",
        "1e-1",
        "NaN",
        "inf",
        "1..1",
        "0.0000001",
        ".",
        "9007199254740992",
    ] {
        for realm in [Xingmang, Legacy] {
            assert_eq!(
                Limit::Dollars(invalid.into()).quota(realm, 500000),
                Err(Problem::Amount)
            );
        }
    }
    for (amount, scale, expected) in [
        ("0.000001", 500000, 1),
        ("5.25", 170000, 892500),
        (".50", 5, 3),
        ("1.050", 10, 11),
    ] {
        assert_eq!(
            Limit::Dollars(amount.into()).quota(Xingmang, scale),
            Ok(ManagedQuota::Remaining(expected))
        );
    }
    assert_eq!(
        Limit::Dollars("5.25".into()).quota(Legacy, 1000000),
        Ok(ManagedQuota::Remaining(5250000))
    );
    assert_eq!(
        Limit::Unlimited.quota(Legacy, 1000000),
        Ok(ManagedQuota::Unlimited)
    );
}

#[test]
fn name_edits_preserve_utf8_boundaries_and_the_suffix_after_a_paste() {
    let before = "开头后文";
    let edit = limit_name_edit(Xingmang, before, &format!("开头{}后文", "💬".repeat(20))).unwrap();
    assert_eq!(edit.value, format!("开头{}后文", "💬".repeat(9)));
    assert_eq!(&edit.value[edit.caret..], "后文");
    assert!(limit_name_edit(Xingmang, "", &"汉".repeat(16)).is_none());
    assert_eq!(
        editor::name(Xingmang, &"汉".repeat(17)),
        Err(Problem::NameTooLong)
    );
    assert!(editor::name(Legacy, &"汉".repeat(100)).is_ok());
    assert!(editor::name(Legacy, &"💬".repeat(51)).is_err());
    for inserted in 0..70 {
        let next = format!("a{}💬z", "星".repeat(inserted));
        if let Some(edit) = limit_name_edit(Xingmang, "a💬z", &next) {
            assert!(edit.value.len() <= 50 && edit.value.is_char_boundary(edit.caret));
            assert_eq!(&edit.value[edit.caret..], "💬z");
        }
    }
}

#[test]
fn dates_are_seconds_not_local_midnight_guesses() {
    assert_eq!(Expiry::Never.resolve(100), Ok(None));
    assert_eq!(Expiry::Days30.resolve(100), Ok(Some(100 + 30 * 86400)));
    assert_eq!(Expiry::Days90.resolve(100), Ok(Some(100 + 90 * 86400)));
    assert_eq!(Expiry::At(101).resolve(100), Ok(Some(101)));
    for bad in [0, 99, 100, MAX_TIME + 1] {
        assert_eq!(Expiry::At(bad).resolve(100), Err(Problem::Date));
    }
    assert_eq!(Expiry::Days30.resolve(u64::MAX), Err(Problem::Date));
}
