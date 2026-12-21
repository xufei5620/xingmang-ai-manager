use super::*;
use xingmang_billing_core::calendar::Calendar;

fn owner(id: u64) -> AccountId {
    AccountId::new(Realm::Xingmang, id).unwrap()
}

fn sample(account: u64, status: &str) -> TaskPage {
    TaskPage {
        owner: owner(account),
        filters: Filters::default(),
        clock: Calendar::in_zone(1_800_000_000, "UTC").unwrap(),
        page: 1,
        page_size: 20,
        total: 41,
        tasks: vec![GenerationTask {
            id: 9,
            task_id: format!("sample-{account}"),
            platform: "image".to_owned(),
            group: String::new(),
            quota: 0,
            cost: None,
            action: "GENERATE".to_owned(),
            status: status.to_owned(),
            progress: String::new(),
            fail_reason: String::new(),
            result_url: if status == "SUCCESS" {
                "https://results.example.test/sample".to_owned()
            } else {
                String::new()
            },
            submit_at: None,
            start_at: None,
            finish_at: None,
            origin_model_name: String::new(),
            upstream_model_name: String::new(),
        }],
    }
}

fn show(state: &mut State, page: TaskPage) -> Option<&'static str> {
    let owner = page.owner;
    state.accept(state.query(owner), owner, Ok(page))
}

#[test]
fn only_observed_success_transitions_notify_and_login_scope_isolated() {
    let mut state = State::default();
    assert_eq!(show(&mut state, sample(71, "SUCCESS")), None);
    assert_eq!(show(&mut state, sample(71, "SUCCESS")), None);
    assert_eq!(show(&mut state, sample(72, "IN_PROGRESS")), None);
    state.exit();
    assert!(show(&mut state, sample(72, "SUCCESS")).is_some());
    assert_eq!(show(&mut state, sample(72, "SUCCESS")), None);
    assert_eq!(show(&mut state, sample(73, "IN_PROGRESS")), None);
    assert_eq!(show(&mut state, sample(74, "SUCCESS")), None);
}

#[test]
fn wrong_owner_page_size_and_filters_cannot_replace_or_advance_the_snapshot() {
    let mut state = State::default();
    let who = owner(71);
    show(&mut state, sample(71, "IN_PROGRESS"));
    let mut other_page = sample(71, "SUCCESS");
    other_page.page = 2;
    let mut other_size = sample(71, "SUCCESS");
    other_size.page_size = 10;
    let mut filtered = sample(71, "SUCCESS");
    filtered.filters.platform = "image".into();
    for page in [sample(72, "SUCCESS"), other_page, other_size, filtered] {
        assert_eq!(
            state.accept(state.query(who), who, Ok(page)),
            Some(Failure::Stale.message())
        );
        assert!(state.loaded(owner(72)).is_none());
        assert_eq!(state.loaded(who).unwrap().tasks[0].status, "IN_PROGRESS");
    }
    assert!(show(&mut state, sample(71, "SUCCESS")).is_some());
    assert!(state.failed.is_none());
}

#[test]
fn paging_retains_committed_filters_and_failure_keeps_the_actual_query_for_retry() {
    let mut state = State::default();
    let who = owner(71);
    let mut data = sample(71, "IN_PROGRESS");
    let mut query = state.query(who);
    query.filters.platform = "  image ".to_owned();
    data.filters.platform = "image".to_owned();
    assert_eq!(state.accept(query, who, Ok(data)), None);
    for action in [
        Action::Size(0),
        Action::Size(19),
        Action::Size(20),
        Action::Page(0),
        Action::Page(3),
    ] {
        assert!(state.page_action(who, action).is_none());
    }
    let next = state.page_action(who, Action::Page(2)).unwrap();
    assert_eq!(next.filters.platform, "image");
    assert_eq!(
        state.accept(next, who, Err(Failure::Timeout)),
        Some(Failure::Timeout.message())
    );
    assert_eq!(state.failed.as_ref().unwrap().0.page, 2);
    assert_eq!(state.loaded(who).unwrap().page, 1);
    let mut data = sample(71, "IN_PROGRESS");
    data.page = 2;
    data.filters.platform = "image".to_owned();
    let retry = state.failed.take().unwrap().0;
    assert_eq!(state.accept(retry, who, Ok(data)), None);
    let resized = state.page_action(who, Action::Size(50)).unwrap();
    assert_eq!((resized.page, resized.size), (1, 50));
    assert_eq!(resized.filters.platform, "image");
}

#[test]
fn copy_is_limited_to_the_selected_account_row_and_an_explicit_value() {
    let mut state = State::default();
    let who = owner(71);
    show(&mut state, sample(71, "CHECKING"));
    assert_eq!(state.loaded(who).unwrap().tasks[0].status_label(), "待确认");
    assert!(state.copy_value(who, Action::CopyId(9)).is_none());
    state.detail = Some(9);
    assert_eq!(state.copy_value(who, Action::CopyId(9)), Some("sample-71"));
    assert!(state.copy_value(who, Action::CopyResult(9)).is_none());
    show(&mut state, sample(71, "SUCCESS"));
    state.detail = Some(9);
    assert!(state.copy_value(owner(72), Action::CopyResult(9)).is_none());
    assert!(state.copy_value(who, Action::CopyResult(10)).is_none());
    assert_eq!(
        state.copy_value(who, Action::CopyResult(9)),
        Some("https://results.example.test/sample")
    );
    assert!(state.dismiss());
    assert!(state.copy_value(who, Action::CopyResult(9)).is_none());
    assert!(!state.dismiss());
}
