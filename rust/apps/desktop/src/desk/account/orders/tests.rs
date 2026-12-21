use super::*;
use xingmang_account_service::Login as LoginResult;

fn login(realm: Realm) -> Session {
    let name = if realm == Realm::Legacy {
        SAMPLE_EMAIL
    } else {
        "preview"
    };
    let LoginResult::Verified(session) = Client::sample(realm)
        .login(name, "sample-only", true)
        .unwrap()
    else {
        panic!("expected a practice session")
    };
    session
}

#[test]
fn trim_full_width_spaces_without_submitting_incomplete_or_overlong_numbers() {
    assert_eq!(SEARCH_DELAY, Duration::from_millis(300));
    assert_eq!(Query::first(" 　usr-A B　 ").keyword, "usr-A B");
    assert_eq!(Query::first(" 　　 ").keyword, "");
    assert!(search::valid_input(""));
    assert!(!search::can_search("　 "));
    assert!(search::valid_input(&format!("　{} ", "🪐".repeat(64))));
    assert!(!search::valid_input(&"🪐".repeat(65)));
    assert!(!search::valid_input("A\nB"));
    assert!(!search::can_search(&"a".repeat(255)));
}

#[cfg(feature = "ui-tests")]
#[gpui::test]
fn native_editor_restarts_the_full_debounce_and_immediately_clears(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let mut desk = None;
    let window = cx.open_window(size(px(760.), px(490.)), |w, c| {
        let view = c.new(|c| {
            let mut s = Desk::new(w, c);
            s.entry = Entry::Workspace;
            s.nav.visit(Page::Account);
            s.account
                .install_personal_session(login(s.account.realm), w, c)
                .unwrap();
            s.account.page = Screen::Wallet;
            s.account.wallet_tab = WalletTab::Orders;
            s
        });
        desk = Some(view.clone());
        gpui_kit::base::Root::new(view, w, c)
    });
    let mut view = VisualTestContext::from_window(window.into(), cx);
    let desk = desk.unwrap();
    let field = view.update(|w, c| {
        w.activate_window();
        desk.update(c, |s, c| s.orders_return(None, w, c));
        desk.read(c)
            .account
            .orders
            .search
            .as_ref()
            .unwrap()
            .field
            .clone()
    });
    let set = |view: &mut VisualTestContext, value: &'static str| {
        view.update(|w, c| {
            field.update(c, |input, c| {
                let end = input.value().encode_utf16().count();
                input.replace_text_in_range(Some(0..end), value, w, c);
            });
        });
        view.run_until_parked();
    };
    set(&mut view, "new");
    cx.executor().advance_clock(Duration::from_millis(200));
    set(&mut view, "　new-number  ");
    cx.executor().advance_clock(Duration::from_millis(299));
    view.run_until_parked();
    view.update(|_, c| {
        let state = &desk.read(c).account.orders;
        assert_eq!(state.reads, 1);
        assert!(state.delayed() && state.query.keyword.is_empty());
    });
    cx.executor().advance_clock(Duration::from_millis(2));
    view.run_until_parked();
    view.update(|_, c| {
        let state = &desk.read(c).account.orders;
        assert_eq!(state.reads, 2);
        assert_eq!(state.query.keyword, "new-number");
        assert_eq!(state.data.as_ref().unwrap().total, 0);
    });
    set(&mut view, "　 ");
    view.update(|_, c| {
        let state = &desk.read(c).account.orders;
        assert_eq!(state.reads, 3);
        assert!(state.query.keyword.is_empty() && !state.delayed());
        assert_eq!(state.data.as_ref().unwrap().page, 1);
    });
    set(&mut view, "abandoned");
    view.update(|w, c| {
        desk.update(c, |s, c| s.orders_return(Some(&"A".repeat(255)), w, c));
    });
    cx.executor().advance_clock(Duration::from_millis(350));
    view.run_until_parked();
    view.update(|_, c| {
        let a = &desk.read(c).account;
        assert!(a.notice.is_some_and(|s| s.contains("订单号过长")));
        assert!(a.orders.query.keyword.is_empty() && !a.orders.delayed());
        assert_eq!(a.orders.reads, 4);
    });
}

#[test]
fn next_page_retains_keyword_and_cannot_skip_or_wrap() {
    let query = Query::first("   USR  ");
    for n in [0, 1, 3, u64::MAX] {
        assert!(query.turn(n, 100).is_none());
    }
    assert!(query.turn(2, 20).is_none());
    let next = query.turn(2, 21).unwrap();
    assert_eq!(next.keyword, "USR");
    assert_eq!(next.page, 2);
    assert_eq!(next.turn(1, 0).unwrap().page, 1);
    assert!(
        Query {
            page: LAST_PAGE,
            ..next
        }
        .turn(LAST_PAGE + 1, u64::MAX)
        .is_none()
    );
}

#[test]
fn local_status_and_category_filters_intersect_without_changing_page_totals() {
    for realm in [Realm::Legacy, Realm::Xingmang] {
        let session = login(realm);
        let page = session.orders().unwrap().list("", 1, PAGE_SIZE).unwrap();
        let mut filters = filter::Filters::default();
        let count =
            |filters: &filter::Filters| page.orders.iter().filter(|o| filters.includes(o)).count();
        assert_eq!(count(&filters), 20);
        assert!(filters.select(2) && filters.select(5));
        assert_eq!(count(&filters), 1);
        assert!(filters.select(4));
        assert_eq!(count(&filters), 0);
        assert!(filters.select(0));
        assert_eq!(count(&filters), 1);
        assert!(!filters.select(usize::MAX));
        assert_eq!(page.total, 25);
    }
}

#[test]
fn stale_session_or_query_never_supplies_rows_or_selected_order() {
    for realm in [Realm::Legacy, Realm::Xingmang] {
        let first = login(realm);
        let second = login(realm);
        let page = first.orders().unwrap().list("", 1, PAGE_SIZE).unwrap();
        let trade = page.orders[0].trade_no.clone();
        let mut state = State {
            data: Some(Box::new(page)),
            detail: Some(trade.clone()),
            ..Default::default()
        };
        assert_eq!(state.selected(&first).unwrap().trade_no, trade);
        assert!(state.selected(&second).is_none());
        assert!(state.page(&second).is_none());
        state.query.keyword = trade;
        assert!(state.page(&first).is_none());
        state.query = Query::default();
        state.query.page = 2;
        assert!(state.page(&first).is_none());
        state.query.page = 1;
        state.data.as_deref_mut().unwrap().page_size = 10;
        assert!(state.page(&first).is_none());
    }
}

#[test]
fn detail_rejects_similar_order_number_and_keeps_the_list_on_close() {
    let session = login(Realm::Xingmang);
    let page = session.orders().unwrap().list("", 1, PAGE_SIZE).unwrap();
    let row = page.orders[0].clone();
    let mut state = State {
        data: Some(Box::new(page)),
        detail: Some(row.trade_no.clone()),
        pending: Some(Pending {
            ticket: Arc::new(()),
            detail: true,
        }),
        ..Default::default()
    };
    let mut wrong = row.clone();
    wrong.trade_no.push_str("-extra");
    assert_eq!(
        state.accept(controller::Reply::Detail(Some(Box::new(wrong))), &session),
        Err(Failure::Stale)
    );
    let mut wrong = row.clone();
    wrong.id = wrong.id.wrapping_add(1);
    assert_eq!(
        state.accept(controller::Reply::Detail(Some(Box::new(wrong))), &session),
        Err(Failure::Stale)
    );
    assert_eq!(
        state.accept(controller::Reply::Detail(None), &session),
        Err(Failure::Stale)
    );
    assert_eq!(state.selected(&session).unwrap().trade_no, row.trade_no);
    assert!(state.dismiss());
    assert!(!state.dismiss());
    assert!(state.pending.is_none() && !state.nested() && state.page(&session).is_some());

    state.detail = Some(row.trade_no);
    state.pending = Some(Pending {
        ticket: Arc::new(()),
        detail: false,
    });
    assert!(state.dismiss());
    assert!(state.pending.is_some());
}

#[test]
fn open_window_hint_survives_a_tab_change_but_never_a_login_change() {
    let marker = Arc::new(());
    let who = Login {
        owner: AccountId::new(Realm::Legacy, 71).unwrap(),
        marker: Arc::downgrade(&marker),
    };
    let mut state = State {
        open: Some((who.clone(), "sample".into())),
        detail: Some("sample".into()),
        failed: Some(Failure::Timeout),
        pending: Some(Pending {
            ticket: Arc::new(()),
            detail: false,
        }),
        query: Query::first("sample"),
        ..Default::default()
    };
    state.exit();
    assert!(!state.active() && !state.nested() && state.pending.is_none());
    assert!(state.failed.is_none() && state.query.keyword.is_empty());
    assert_eq!(state.open_trade(&who), Some("sample"));
    assert!(
        state
            .open_trade(&Login {
                marker: std::sync::Weak::new(),
                ..who
            })
            .is_none()
    );
    assert!(
        state
            .open_trade(&Login {
                owner: AccountId::new(Realm::Xingmang, 71).unwrap(),
                ..who
            })
            .is_none()
    );
}
