use super::*;

fn sample(realm: Realm, alternate: bool) -> (Session, AccountId, State) {
    let (client, name) = if alternate {
        (Client::sample_alternate(realm), "preview2@example.test")
    } else if realm == Realm::Xingmang {
        (Client::sample(realm), "preview")
    } else {
        (Client::sample(realm), SAMPLE_EMAIL)
    };
    let Login::Verified(session) = client.login(name, "sample-only", true).unwrap() else {
        panic!("expected a practice session")
    };
    let service = session.invites().unwrap();
    let owner = service.account();
    let data = service.load().unwrap_or_else(|e| panic!("{}", e.message()));
    let mut state = State {
        service: Some(service),
        ..Default::default()
    };
    state.replace(owner, data);
    (session, owner, state)
}

#[test]
fn share_actions_are_distinct_and_scoped_to_the_visible_snapshot() {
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
        let (_session, owner, mut state) = sample(realm, false);
        let stamp = state.stamp(2);
        let copy = Action::CopyCode(stamp);
        assert_eq!(state.copy_value(owner, 2, copy), Some(code));
        assert_eq!(
            state.copy_value(owner, 2, Action::CopyLink(stamp)),
            Some(link)
        );
        assert!(state.copy_value(owner, 3, copy).is_none());
        let other = AccountId::new(realm, 72).unwrap();
        assert!(state.copy_value(other, 2, copy).is_none());
        state.advance();
        assert!(state.copy_value(owner, 2, copy).is_none());
        assert!(copy.keep_scroll() && !Action::Back.keep_scroll());
    }
}

#[test]
fn a_new_account_does_not_report_an_exhausted_rebate_or_provide_a_link() {
    for realm in [Realm::Xingmang, Realm::Legacy] {
        let (_session, owner, state) = sample(realm, true);
        let page = state.page(owner).unwrap();
        assert_eq!(page.transfer_label(), "暂无返利");
        assert!(!page.can_transfer() && page.invitees.is_empty());
        let stamp = state.stamp(9);
        assert!(
            state
                .copy_value(owner, 9, Action::CopyCode(stamp))
                .is_none()
        );
        assert!(
            state
                .copy_value(owner, 9, Action::CopyLink(stamp))
                .is_none()
        );
    }
}

#[test]
fn cancellation_and_replay_do_not_move_a_legacy_rebate_twice() {
    let (_session, owner, mut state) = sample(Realm::Legacy, false);
    let available = state.page(owner).unwrap().available.clone();
    assert_eq!(available, "3.1256789");
    state.draft = Some(Draft::Whole);
    let before = state.stamp(5);
    assert!(state.dismiss());
    assert_ne!(before, state.stamp(5));
    assert!(!state.submit(owner, false, &available).unwrap());
    state.draft = Some(Draft::Whole);
    assert!(!state.submit(owner, true, &available).unwrap());
    assert_eq!(state.page(owner).unwrap().available, available);
    assert!(state.submit(owner, false, &available).unwrap());
    assert!(!state.nested());
    assert_eq!(state.page(owner).unwrap().transfer_label(), "已全部转入");
    assert!(matches!(&state.message, Some((true, s)) if s.contains("$3.1256789")));
    assert!(!state.submit(owner, false, &available).unwrap());
}

#[test]
fn leaving_discards_pending_reads_and_share_data_even_for_the_same_owner() {
    let (_session, owner, mut state) = sample(Realm::Xingmang, false);
    let ticket = Arc::new(());
    state.pending = Some(ticket.clone());
    assert!(state.awaiting(&ticket));
    assert!(!state.awaiting(&Arc::new(())));
    assert!(state.page(owner).is_none());
    state.exit();
    assert!(!state.awaiting(&ticket));
    assert!(state.data.is_none() && state.service.is_none() && state.message.is_none());
}

#[test]
fn display_preserves_precision_and_never_invents_a_percentage() {
    assert_eq!(view::money("3"), "$3.00");
    assert_eq!(view::money("5.1"), "$5.10");
    assert_eq!(view::money("3.1256789"), "$3.1256789");
    for rate in [
        None,
        Some(""),
        Some("0"),
        Some("-1"),
        Some("NaN"),
        Some("inf"),
    ] {
        assert!(!view::rule_text(rate).contains('%'));
    }
    assert!(view::rule_text(Some("7.5")).contains("7.5%"));
}

#[test]
fn chinese_decimal_input_is_previewed_without_joining_distinct_numbers() {
    let (_session, owner, state) = sample(Realm::Xingmang, false);
    let page = state.page(owner).unwrap();
    for input in ["　３．２５ ", "３。２５", "3.25"] {
        let amount = normalize_amount(input);
        assert_eq!(amount, "3.25");
        assert_eq!(page.title_amount(&amount), page.preview(&amount).unwrap());
    }
    for input in ["１ ２", "１。２。３", "－１", "９", "０", ""] {
        assert!(page.preview(&normalize_amount(input)).is_err());
    }
}
