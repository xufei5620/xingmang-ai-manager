use super::*;
use crate::{
    Client, Login,
    transport::{Body, Exchange, Response, Route},
};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicUsize, Ordering};
use xingmang_route_policy::Line;

fn clock() -> Calendar {
    Calendar::in_zone(1_754_784_500, "UTC").unwrap()
}
fn owner() -> AccountId {
    AccountId::new(Realm::Xingmang, 71).unwrap()
}
fn query() -> Query {
    Query::new(owner(), Filters::default(), 1, 20, &clock()).unwrap()
}

fn login(secondary: bool) -> Session {
    let result = if secondary {
        Client::sample_alternate(Realm::Xingmang).login(
            "preview2@example.test",
            "sample-only",
            true,
        )
    } else {
        Client::sample(Realm::Xingmang).login("preview", "example", true)
    };
    let Login::Verified(session) = result.unwrap() else {
        panic!("expected a synthetic session")
    };
    session
}

fn read(session: &Session, filters: Filters, page: u64) -> Page {
    let (_handle, reader) = session.generation_tasks().unwrap();
    reader.list(filters, page, 20).unwrap()
}

#[test]
fn all_eight_query_parameters_are_bounded_and_never_set_the_route_or_owner() {
    let filters = Filters {
        start: "1970-01-01T00:00".into(),
        end: "1970-01-01T12:00".into(),
        platform: "  openai  ".into(),
        task_id: "task-7&user_id=99#".into(),
        status: "IN_PROGRESS".into(),
        action: "video".into(),
    };
    let query = Query::new(owner(), filters, 2, 20, &clock()).unwrap();
    assert_eq!(
        query.path(Realm::Xingmang, owner()).unwrap(),
        "/api/task/self"
    );
    assert!(query.path(Realm::Legacy, owner()).is_err());
    assert!(
        query
            .path(
                Realm::Xingmang,
                AccountId::new(Realm::Xingmang, 72).unwrap()
            )
            .is_err()
    );
    assert_eq!(
        query.pairs(),
        [
            ("p", "2".to_owned()),
            ("page_size", "20".into()),
            ("platform", "openai".into()),
            ("task_id", "task-7&user_id=99#".into()),
            ("status", "IN_PROGRESS".into()),
            ("action", "video".into()),
            ("start_timestamp", "0".into()),
            ("end_timestamp", "43200".into())
        ]
    );
    let empty = Query::new(owner(), Filters::default(), 1_000_000, 100, &clock()).unwrap();
    assert_eq!(empty.pairs().len(), 2);
}

#[test]
fn date_status_utf16_and_page_boundaries_are_validated_before_read() {
    let valid = |f: Filters| f.applied(&clock()).is_ok();
    for status in [
        "NOT_START",
        "SUBMITTED",
        "QUEUED",
        "IN_PROGRESS",
        "FAILURE",
        "SUCCESS",
        "UNKNOWN",
    ] {
        assert!(valid(Filters {
            status: status.into(),
            ..Default::default()
        }));
    }
    assert!(valid(Filters {
        platform: "文".repeat(64),
        task_id: "🤖".repeat(128),
        action: "x".repeat(64),
        ..Default::default()
    }));
    for bad in [
        Filters {
            platform: "x".repeat(65),
            ..Default::default()
        },
        Filters {
            task_id: "🤖".repeat(129),
            ..Default::default()
        },
        Filters {
            action: "a\nb".into(),
            ..Default::default()
        },
        Filters {
            action: "z".repeat(65),
            ..Default::default()
        },
        Filters {
            status: "DONE".into(),
            ..Default::default()
        },
        Filters {
            start: "2026-02-29".into(),
            ..Default::default()
        },
        Filters {
            start: "2026-03-03".into(),
            end: "2026-03-02".into(),
            ..Default::default()
        },
        Filters {
            end: "3000-01-01T00:01".into(),
            ..Default::default()
        },
        Filters {
            start: "1969-12-31".into(),
            ..Default::default()
        },
    ] {
        assert!(!valid(bad))
    }
    for (page, size) in [(0, 20), (1_000_001, 20), (1, 0), (1, 101)] {
        assert!(matches!(
            Query::new(owner(), Filters::default(), page, size, &clock()),
            Err(Failure::InvalidUsageFilter)
        ));
    }
    let dst = Calendar::in_zone(1_754_784_500, "America/New_York").unwrap();
    let range = Query::new(
        owner(),
        Filters {
            start: "2026-03-08".into(),
            end: "2026-03-08".into(),
            ..Default::default()
        },
        1,
        20,
        &dst,
    )
    .unwrap();
    assert_eq!(range.end.unwrap() - range.start.unwrap() + 1, 23 * 3600);
    assert!(
        Filters {
            start: "2026-03-08T02:30".into(),
            ..Default::default()
        }
        .applied(&dst)
        .is_err()
    );
}

fn response(items: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"success":true,"data":{"page":1,"page_size":20,"total":items.as_array().unwrap().len(),"items":items}})).unwrap()
}

#[test]
fn records_expose_only_allowed_properties_and_malformed_siblings_drop_independently() {
    let bytes = response(json!([
        null, {"id":0},{"id":9007199254740992_u64},[9,71],
        {"id":7,"task_id":"task-7","user_id":71,"channel_id":9,"username":"INTERNAL","data":{"raw":"INTERNAL"},
         "platform":"openai","group":"video","quota":"50","action":"video","status":"IN_PROGRESS",
         "progress":"70%","submit_time":"1754784000","finish_time":0,"result_url":"https://example.test/result/7",
         "properties":{"origin_model_name":"sora-2","upstream_model_name":"sora-2-pro","prompt":"INTERNAL"}},
        {"id":8,"task_id":"x".repeat(500),"platform":"X".repeat(70),"status":"UNSEEN","quota":-1,"fail_reason":"等待超时",
        "properties":json!({"origin_model_name":"synthetic","secret":"INTERNAL"}).to_string()}
    ]));
    let (total, rows) = decode::page(&bytes, &query(), "mock-login").unwrap();
    assert_eq!((total, rows.len()), (6, 2));
    let task = &rows[0];
    assert_eq!(task.task_id, "task-7");
    assert_eq!(task.origin_model_name, "sora-2");
    assert_eq!(task.upstream_model_name, "sora-2-pro");
    assert_eq!(task.submit_at, Some(1_754_784_000));
    assert_eq!(task.finish_at, None);
    assert_eq!(task.status_label(), "处理中");
    assert_eq!(task.result_url, "https://example.test/result/7");
    assert_eq!(task.quota, 50);
    assert_eq!(rows[1].task_id.len(), 256);
    assert_eq!(rows[1].platform.len(), 64);
    assert_eq!(rows[1].quota, 0);
    assert_eq!(rows[1].status_label(), "待确认");
    assert_eq!(rows[1].fail_reason, "等待超时");
    assert_eq!(rows[1].origin_model_name, "synthetic");
}

#[test]
fn no_account_material_unsafe_result_link_or_wrong_page_crosses_the_boundary() {
    for url in [
        "file:///tmp/demo",
        "javascript:alert(1)",
        "https://user:pass@example.test/result",
        "https://example.test/a\nb",
        "https://example.test/?access_token=synthetic",
        "https://example.test/mock-login",
        "https://bad..host/link",
        "https://example.test/?token=synthetic",
    ] {
        let bytes = response(
            json!([{"id":1,"task_id":"sk-synthetic","fail_reason":"Bearer mock-login","result_url":url,
            "properties":{"origin_model_name":"mock-login","upstream_model_name":"https://private.example.test"}}]),
        );
        let (_, tasks) = decode::page(&bytes, &query(), "mock-login").unwrap();
        let row = &tasks[0];
        assert!(row.task_id.is_empty() && row.fail_reason.is_empty() && row.result_url.is_empty());
        assert!(row.origin_model_name.is_empty() && row.upstream_model_name.is_empty());
    }
    let foreign = response(json!([{"id":1,"user_id":72}]));
    assert!(matches!(
        decode::page(&foreign, &query(), "mock-login"),
        Err(Failure::Stale)
    ));
    let foreign_page = serde_json::to_vec(&json!({
        "success":true,"data":{"user_id":72,"page":1,"page_size":20,"total":0,"items":[]}
    }))
    .unwrap();
    assert!(matches!(
        decode::page(&foreign_page, &query(), "mock-login"),
        Err(Failure::Stale)
    ));
    let duplicates = response(json!([{"id":1},{"id":1}]));
    assert!(decode::page(&duplicates, &query(), "mock-login").is_err());
    let mut wrong = query();
    wrong.page = 2;
    assert!(matches!(
        decode::page(&response(json!([])), &wrong, "mock-login"),
        Err(Failure::Stale)
    ));
}

#[test]
fn mixed_pages_filter_locally_and_the_user_can_inspect_a_completed_record() {
    let a = login(false);
    let first = read(&a, Filters::default(), 1);
    assert_eq!(
        (first.page, first.page_size, first.total, first.tasks.len()),
        (1, 20, 24, 20)
    );
    assert_eq!(first.tasks[0].task_id, "demo-71-001");
    assert!(
        first.tasks[0]
            .result_url
            .starts_with("https://results.example.test/")
    );
    assert_eq!(
        first.tasks[0].cost.and_then(UsageCost::checked_microusd),
        Some(2000)
    );
    assert_eq!(first.tasks[4].status_label(), "待确认");
    let second = read(&a, Filters::default(), 2);
    assert_eq!(second.tasks.len(), 4);
    assert_eq!(second.tasks[0].task_id, "demo-71-021");
    let filtered = read(
        &a,
        Filters {
            start: "2000-01-01".into(),
            end: "2100-01-01".into(),
            platform: "image".into(),
            task_id: "demo-71-009".into(),
            status: "UNKNOWN".into(),
            action: "EDIT".into(),
        },
        1,
    );
    assert_eq!(filtered.total, 1);
    assert_eq!(filtered.tasks[0].status_label(), "待确认");
    assert!(a.sign_out());
}

#[test]
fn initial_success_is_quiet_and_a_completion_only_fires_once_per_account() {
    let mut notifications = Notifications::default();
    let a = login(false);
    let b = login(true);
    let first = read(&a, Filters::default(), 1);
    assert!(notifications.observe(&first).is_empty());
    assert_eq!(first.tasks[1].status, "IN_PROGRESS");
    let mut done = read(&a, Filters::default(), 1);
    assert_eq!(done.tasks[1].status, "SUCCESS");
    let start_b = read(&b, Filters::default(), 1);
    assert_eq!(start_b.tasks[1].status, "IN_PROGRESS");
    assert!(notifications.observe(&start_b).is_empty());
    assert_eq!(
        notifications.observe(&done),
        [format!(
            "xm-account:71:2:{}",
            done.tasks[1].finish_at.unwrap() * 1000
        )]
    );
    assert!(notifications.observe(&first).is_empty());
    done.tasks[1].finish_at = None;
    assert!(notifications.observe(&done).is_empty());
    let mut done_b = read(&b, Filters::default(), 1);
    done_b.tasks[1].finish_at = None;
    assert_eq!(notifications.observe(&done_b), ["xm-account:72:2:0"]);
    assert!(notifications.observe(&done_b).is_empty());
    assert!(a.sign_out());
    assert!(b.sign_out());
}

#[test]
fn observation_window_is_bounded_and_revisited_completed_rows_start_quiet() {
    let session = login(false);
    let mut page = read(&session, Filters::default(), 1);
    page.tasks.truncate(1);
    page.tasks[0].status = "QUEUED".into();
    let mut notifications = Notifications::default();
    for id in 1..=201 {
        page.tasks[0].id = id;
        assert!(notifications.observe(&page).is_empty());
    }
    assert_eq!(notifications.seen.len(), 200);
    page.tasks[0].status = "SUCCESS".into();
    page.tasks[0].id = 1;
    assert!(notifications.observe(&page).is_empty());
    page.tasks[0].id = 201;
    assert_eq!(notifications.observe(&page).len(), 1);
    assert!(notifications.observe(&page).is_empty());
    assert!(session.sign_out());
}

#[test]
fn dropping_the_handle_switching_logins_and_unsupported_sites_stop_queries() {
    let mut session = login(false);
    let (hold, read) = session.generation_tasks().unwrap();
    drop(hold);
    assert!(matches!(
        read.list(Filters::default(), 1, 20),
        Err(Failure::Stale)
    ));
    let (_hold, read) = session.generation_tasks().unwrap();
    session.renew_sample_watch().unwrap();
    assert!(matches!(
        read.list(Filters::default(), 1, 20),
        Err(Failure::Stale)
    ));
    assert!(session.sign_out());
    let Login::Verified(legacy) = Client::sample(Realm::Legacy)
        .login("preview@example.test", "example", true)
        .unwrap()
    else {
        panic!()
    };
    assert!(matches!(
        legacy.generation_tasks(),
        Err(Failure::WrongRealm)
    ));
    assert!(legacy.sign_out());
}

struct Script {
    calls: AtomicUsize,
    status: u16,
    cancel: std::sync::Mutex<Option<ReadHandle>>,
}

impl Exchange for Script {
    fn send(&self, route: Route, call: Call<'_>) -> Result<Response, Failure> {
        assert_eq!(route.realm, Realm::Xingmang);
        assert_eq!(route.line, Line::preferred(route.realm));
        match call {
            Call::Generation(auth, query) => {
                assert_eq!(
                    query.path(route.realm, auth.account).unwrap(),
                    "/api/task/self"
                );
                assert_eq!(query.owner, owner());
                self.calls.fetch_add(1, Ordering::Relaxed);
                self.cancel.lock().unwrap().take();
                Ok(Response {
                    status: self.status,
                    body: Body::new(response(json!([{"id":7,"quota":1}]))),
                })
            }
            Call::Status => Err(Failure::Offline),
            Call::Logout(_) => crate::sample::Offline.send(route, call),
            _ => panic!("only explicit task reads are allowed"),
        }
    }
}

#[test]
fn server_failures_are_closed_variants_and_never_retried_automatically() {
    for (status, error) in [
        (401, Failure::SessionLost),
        (403, Failure::Restricted),
        (408, Failure::Timeout),
        (429, Failure::RateLimited),
        (500, Failure::Network),
        (302, Failure::Network),
    ] {
        let mut session = login(false);
        let script = Arc::new(Script {
            calls: AtomicUsize::default(),
            status,
            cancel: Default::default(),
        });
        session.owner.wire = script.clone();
        let (_hold, reader) = session.generation_tasks().unwrap();
        assert!(matches!(reader.list(Filters::default(),1,20),Err(reason) if reason==error));
        assert_eq!(script.calls.load(Ordering::Relaxed), 1);
        assert!(session.sign_out());
    }
}

#[test]
fn a_response_losing_its_screen_is_discarded_and_missing_unit_is_not_free() {
    let mut session = login(false);
    let script = Arc::new(Script {
        calls: AtomicUsize::default(),
        status: 200,
        cancel: Default::default(),
    });
    session.owner.wire = script.clone();
    let (hold, reader) = session.generation_tasks().unwrap();
    *script.cancel.lock().unwrap() = Some(hold);
    assert!(matches!(
        reader.list(Filters::default(), 1, 20),
        Err(Failure::Stale)
    ));
    let page = read(&session, Filters::default(), 1);
    assert_eq!(page.tasks[0].quota, 1);
    assert!(page.tasks[0].cost.is_none());
    assert_eq!(script.calls.load(Ordering::Relaxed), 2);
    assert!(session.sign_out());
}
